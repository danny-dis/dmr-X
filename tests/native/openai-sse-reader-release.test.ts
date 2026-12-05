import { expect, test } from 'bun:test';
import { setImmediate } from 'node:timers';
import type { StreamChunk } from '@dmr-x/core';
import { EventStream } from '@dmr-x/utils';
import { createOpenAISSEIterator } from '../../services/adapters/src/stream-normalizer.ts';

// Fresh, non-concurrent Bun process only. No module/source mocks, real network,
// DB/credential access, environment access, signal rewrites, or fake EventStream.
// Native reader-release contract: https://streams.spec.whatwg.org/#rs-default-reader-release
const end = 'data: [DONE]\n\n';
const frame = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`;
const tool = { tool_calls: [{ index: 0, id: 'owned-r3-tool', type: 'function', function: { name: 'echo', arguments: '{}' } }] };
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_yes, no) => {
      timer = setTimeout(() => no(new Error(`R3 fixture barrier failed: ${label}`)), 1000);
    })]);
  } finally { clearTimeout(timer); }
}
// WHATWG requires pending reads/closed to reject with TypeError on
// releaseLock(), but Bun 1.3 rejects with an AbortError DOMException
// ("Stream reader cancelled via releaseLock()"). Both are the same native
// release rejection; accept either spelling, nothing else.
const isReleaseLockRejection = (error: unknown): boolean =>
  error instanceof TypeError ||
  (error instanceof Error && error.name === 'AbortError' && /releaseLock/.test(error.message));
const isChunk = (value: unknown): value is StreamChunk =>
  value !== null && typeof value === 'object' && 'type' in value &&
  (value.type === 'token' || value.type === 'done');

// Observe existing native methods, returning their exact native results/promises.
// No replacement pull/parse/enqueue algorithm; no constructor, signal or source hook.
function observe() {
  const streamProto = ReadableStream.prototype;
  const readerProto = ReadableStreamDefaultReader.prototype;
  const controllerProto = ReadableStreamDefaultController.prototype;
  const getDescriptor = Object.getOwnPropertyDescriptor(streamProto, 'getReader')!;
  const readDescriptor = Object.getOwnPropertyDescriptor(readerProto, 'read')!;
  const enqueueDescriptor = Object.getOwnPropertyDescriptor(controllerProto, 'enqueue')!;
  const entered = gate<void>();
  const queued = gate<{ chunk: StreamChunk; locked: boolean; before: number | null; after: number | null }>();
  let output: EventStream<StreamChunk> | undefined;
  let parsedReader: ReadableStreamDefaultReader<unknown> | undefined;
  let parsedAcquisitions = 0;
  let parsedReads = 0;
  let parsedSettled = false;
  let firstValue: unknown;
  const controllers = new Map<'inner' | 'outer', ReadableStreamDefaultController<unknown>>();
  Object.defineProperty(streamProto, 'getReader', { ...getDescriptor,
    value: function(this: ReadableStream<unknown>, ...args: unknown[]) {
      const reader = Reflect.apply(getDescriptor.value, this, args) as ReadableStreamDefaultReader<unknown>;
      // Actual parser EventStream.getReader() occurs synchronously inside the
      // factory, before its returned output EventStream is bound below.
      if (!output && this instanceof EventStream) { parsedReader = reader; parsedAcquisitions++; }
      return reader;
    },
  });
  Object.defineProperty(readerProto, 'read', { ...readDescriptor,
    value: function(this: ReadableStreamDefaultReader<unknown>) {
      const promise = Reflect.apply(readDescriptor.value, this, []) as ReturnType<ReadableStreamDefaultReader<unknown>['read']>;
      if (this === parsedReader && ++parsedReads === 1) {
        // Register observation before the real outer pull awaits the same
        // native promise. No upstream frame is supplied until entered is awaited.
        void promise.then(next => { firstValue = next.value; parsedSettled = true; }, () => { parsedSettled = true; });
        entered.resolve();
      }
      return promise;
    },
  });
  Object.defineProperty(controllerProto, 'enqueue', { ...enqueueDescriptor,
    value: function(this: ReadableStreamDefaultController<unknown>, chunk: unknown) {
      const before = this.desiredSize;
      const result = Reflect.apply(enqueueDescriptor.value, this, [chunk]);
      if (isChunk(chunk)) {
        // The first semantic enqueue belongs to the real parser (HWM=1).
        // The outer enqueue forwards the identical parsed.read result on a
        // distinct native controller. Byte/guarded-body enqueues cannot match.
        if (!controllers.has('inner')) controllers.set('inner', this);
        else if (output && this !== controllers.get('inner') && chunk === firstValue) {
          controllers.set('outer', this);
          queued.resolve({ chunk, locked: output.locked, before, after: this.desiredSize });
        }
      }
      return result;
    },
  });
  return {
    entered, queued,
    bind(stream: EventStream<StreamChunk>) { output = stream; },
    status: () => ({ parsedAcquisitions, parsedReads, parsedSettled }),
    queuedSize: () => controllers.get('outer')?.desiredSize,
    restore() {
      Object.defineProperty(controllerProto, 'enqueue', enqueueDescriptor);
      Object.defineProperty(readerProto, 'read', readDescriptor);
      Object.defineProperty(streamProto, 'getReader', getDescriptor);
    },
  };
}

let active = false;
async function fixture(name: string, run: (f: {
  output: EventStream<StreamChunk>;
  abort: AbortController;
  publish: (wire: string) => void;
  acquire: (borrowNative?: boolean) => ReadableStreamDefaultReader<StreamChunk>;
  release: (reader: ReadableStreamDefaultReader<StreamChunk>) => void;
  abandon: (wire: string) => Promise<StreamChunk>;
  queuedSize: () => number | null | undefined;
  cancelledRead: (reader: ReadableStreamDefaultReader<StreamChunk>) => Promise<void>;
  cancellations: () => number;
}) => Promise<void>) {
  expect(active).toBe(false); active = true;
  const unhandled: unknown[] = [];
  const unexpectedClosed: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  const onUncaught = (error: unknown) => { unhandled.push(error); };
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtExceptionMonitor', onUncaught);
  const observation = observe();
  const abort = new AbortController();
  const released = new Set<ReadableStreamDefaultReader<StreamChunk>>();
  const readers = new Set<ReadableStreamDefaultReader<StreamChunk>>();
  let cancelCalls = 0;
  let sourceController!: ReadableStreamDefaultController<Uint8Array>;
  const source = new ReadableStream<Uint8Array>({
    start(controller) { sourceController = controller; },
    cancel() { cancelCalls++; },
  }, { highWaterMark: 0 });
  let output: EventStream<StreamChunk> | undefined;
  let expectedAbortError: unknown;
  let primaryError: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    const returned = createOpenAISSEIterator(new Response(source), { signal: abort.signal });
    expect(returned instanceof EventStream).toBe(true);
    if (!(returned instanceof EventStream)) throw new Error('Actual returned EventStream API removed');
    const stream: EventStream<StreamChunk> = returned;
    output = stream; observation.bind(stream);
    const acquire = (borrowNative = false) => {
      const reader = borrowNative ? ReadableStream.prototype.getReader.call(stream) as ReadableStreamDefaultReader<StreamChunk> : stream.getReader();
      readers.add(reader);
      // releaseLock also rejects closed. Handle only intentional release errors;
      // any other closed rejection is retained and asserted, never accepted as EOF.
      void reader.closed.catch(error => {
        if (!released.has(reader) || !isReleaseLockRejection(error)) unexpectedClosed.push(error);
      });
      return reader;
    };
    const release = (reader: ReadableStreamDefaultReader<StreamChunk>) => {
      released.add(reader); reader.releaseLock();
    };
    const publish = (wire: string) => sourceController.enqueue(new TextEncoder().encode(wire));
    await run({
      output: stream, abort, acquire, release, publish,
      cancellations: () => cancelCalls, queuedSize: observation.queuedSize,
      async cancelledRead(reader) {
        const outcome = await reader.read().then(value => ({ value }), error => ({ error }));
        expect('error' in outcome).toBe(true);
        if (!('error' in outcome)) throw new Error('Cancelled native queue still delivered output');
        expect(outcome.error).toBeInstanceOf(DOMException);
        expect(outcome.error.name).toBe('AbortError');
        expect(outcome.error.cause).toBe(abort.signal.reason);
        expectedAbortError = outcome.error;
        await expect(reader.closed).rejects.toBe(outcome.error);
      },
      async abandon(wire) {
        const reader = acquire();
        // Attach rejection handling immediately, BEFORE release, not after delivery.
        const abandoned = reader.read().then(
          value => ({ kind: 'value' as const, value }),
          error => ({ kind: 'error' as const, error }),
        );
        await bounded(observation.entered.promise, 'actual outer parsed.read entry');
        expect(observation.status()).toEqual({ parsedAcquisitions: 1, parsedReads: 1, parsedSettled: false });
        // Run-to-completion guarantees the real pull is now awaiting that native
        // pending parsed.read. Inner byte prefetch alone is NOT this barrier.
        release(reader);
        expect(stream.locked).toBe(false);
        const rejected = await bounded(abandoned, 'abandoned output read rejection');
        expect(rejected.kind).toBe('error');
        if (rejected.kind !== 'error') throw new Error('Abandoned pending read unexpectedly resolved');
        expect(isReleaseLockRejection(rejected.error)).toBe(true);
        publish(wire); // Only now, with NO output reader.
        const queued = await bounded(observation.queued.promise, 'actual ownerless OUTER native enqueue');
        expect(queued.locked).toBe(false);
        expect(queued.before).toBe(0);
        expect(queued.after).toBe(-1); // A real outer queue despite HWM=0.
        console.log('R3_OUTER_QUEUE_OBSERVED', JSON.stringify({ name, ...queued }));
        return queued.chunk;
      },
    });
  } catch (error) { primaryError = error; }
  finally {
    abort.abort('owned-r3-cleanup');
    for (const reader of readers) {
      if (released.has(reader)) continue;
      try { await bounded(reader.cancel('owned-r3-cleanup'), 'owned output cleanup'); }
      catch (error) { if (expectedAbortError === undefined || error !== expectedAbortError) cleanupErrors.push(error); }
      finally {
        try { released.add(reader); reader.releaseLock(); } catch (error) { cleanupErrors.push(error); }
      }
    }
    if (output && !output.locked) {
      try { await bounded(output.cancel('owned-r3-cleanup'), 'unlocked output cleanup'); }
      catch (error) { if (expectedAbortError === undefined || error !== expectedAbortError) cleanupErrors.push(error); }
    }
    try { expect(source.locked).toBe(false); } catch (error) { cleanupErrors.push(error); }
    try { await bounded(source.cancel('owned-r3-cleanup'), 'owned byte source cleanup'); }
    catch (error) { cleanupErrors.push(error); }
    // Only an event-loop checkpoint for completed-local-chain diagnostics.
    try { await new Promise<void>(resolve => setImmediate(resolve)); } catch (error) { cleanupErrors.push(error); }
    try {
      expect(cancelCalls).toBe(1);
      expect(unexpectedClosed).toEqual(expectedAbortError === undefined ? [] : [expectedAbortError]);
      expect(unhandled).toEqual([]);
    } catch (error) { cleanupErrors.push(error); }
    try { observation.restore(); } catch (error) { cleanupErrors.push(error); }
    process.off('unhandledRejection', onUnhandled);
    process.off('uncaughtExceptionMonitor', onUncaught);
    active = false;
  }
  if (cleanupErrors.length) throw new AggregateError([...(primaryError === undefined ? [] : [primaryError]), ...cleanupErrors], 'R3 primary/cleanup failure');
  console.info('R3_CASE_CLEANUP_OK', JSON.stringify({ name, primaryFailed: primaryError !== undefined }));
  if (primaryError !== undefined) throw primaryError;
  console.log('R3_CASE_COMPLETED', name);
}

// Owner-approved successor: unread native queues reject with typed AbortError.
// Nonqueued cancellation and already-consumed successful terminal stay compatible.
test('R3 text queued ownerless, then abort before reacquisition: AbortError', async () => {
  await fixture('text-ownerless-abort', async f => {
    expect(await f.abandon(frame({ content: 'owned-r3-text' }))).toMatchObject({ type: 'token', data: { content: 'owned-r3-text' } });
    f.abort.abort('owned-r3-abort');
    await bounded(f.cancelledRead(f.acquire()), 'post-abort text read');
    expect(f.cancellations()).toBe(1);
  });
});

test('R3 tool queued ownerless, reacquire WITHOUT reading, then abort: AbortError', async () => {
  await fixture('tool-locked-unowned-abort', async f => {
    expect(await f.abandon(frame(tool))).toMatchObject({ type: 'token', data: tool });
    const reader = f.acquire(true); // Borrow native getReader, re-lock without consuming the queued tool.
    expect(f.output.locked).toBe(true);
    expect(f.queuedSize()).toBe(-1);
    f.abort.abort('owned-r3-abort');
    await bounded(f.cancelledRead(reader), 'post-abort locked/unowned tool read');
    expect(f.cancellations()).toBe(1);
  });
});

test('R3 DONE queued ownerless is NOT observed success after abort', async () => {
  await fixture('unobserved-terminal-abort', async f => {
    expect(await f.abandon(end)).toMatchObject({ type: 'done' });
    expect(f.cancellations()).toBe(1); // Native DONE already stopped original source.
    f.abort.abort('owned-r3-abort');
    await bounded(f.cancelledRead(f.acquire()), 'post-abort unobserved terminal read');
    expect(f.cancellations()).toBe(1);
  });
});

test('R3 positive: ordinary release/reacquire WITHOUT abort preserves exact data and terminal', async () => {
  await fixture('normal-release-reacquire', async f => {
    const queued = await f.abandon(frame({ content: 'owned-r3-positive' }));
    const reader = f.acquire();
    const next = await bounded(reader.read(), 'healthy reacquired text');
    expect(next.done).toBe(false);
    expect(next.value).toBe(queued);
    expect(next.value).toMatchObject({ type: 'token', data: { content: 'owned-r3-positive' } });
    f.publish(end);
    expect((await bounded(reader.read(), 'healthy terminal')).value?.type).toBe('done');
    expect(await bounded(reader.read(), 'healthy EOF')).toEqual({ done: true, value: undefined });
    expect(f.abort.signal.aborted).toBe(false);
    expect(f.cancellations()).toBe(1);
  });
});

test('R3 positive: already CONSUMED terminal remains complete after release and later abort', async () => {
  await fixture('consumed-terminal-stays-complete', async f => {
    const reader = f.acquire();
    const read = reader.read();
    f.publish(end);
    const terminal = await bounded(read, 'client-consumed terminal');
    expect(terminal.done).toBe(false);
    expect(terminal.value?.type).toBe('done');
    f.release(reader);
    f.abort.abort('owned-r3-late-abort');
    expect(await bounded(f.acquire().read(), 'EOF after consumed terminal')).toEqual({ done: true, value: undefined });
    expect(f.cancellations()).toBe(1);
  });
});

// A queued DONE must retain native close semantics, not require a second read
// to close or redefine getReader/read/reader.closed to notice consumption.
test('R3 positive: queued terminal consumption settles native closed before later abort', async () => {
  await fixture('queued-terminal-consumed-stays-closed', async f => {
    const queued = await f.abandon(end);
    const reader = f.acquire(true);
    const next = await bounded(reader.read(), 'queued terminal consumption');
    expect(next.done).toBe(false);
    expect(next.value).toBe(queued);
    expect(next.value?.type).toBe('done');
    await bounded(reader.closed, 'native closed after queued terminal consumption');
    f.abort.abort('owned-r3-late-abort');
    expect(await bounded(reader.read(), 'EOF after queued terminal later abort')).toEqual({ done: true, value: undefined });
    expect(f.cancellations()).toBe(1);
  });
});
