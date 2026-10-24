import { expect, test } from 'bun:test';
import type { StreamChunk } from '@dmr-x/core';
import { createOpenAISSEIterator } from '../../services/adapters/src/stream-normalizer.ts';

const frame = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`;
const end = 'data: [DONE]\n\n';
const bytes = new TextEncoder();
async function bounded<T>(value: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([value, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Owned fixture failed to terminate')), 1000);
    })]);
  } finally { clearTimeout(timer); }
}
async function drain(iterator: AsyncIterator<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = [];
  while (true) { const item = await iterator.next(); if (item.done) return result; result.push(item.value); }
}
function fixture(wire: string, cancel: () => void | Promise<void> = () => {}) {
  let calls = 0;
  const source = new ReadableStream<Uint8Array>({
    start(controller) { if (wire) controller.enqueue(bytes.encode(wire)); },
    cancel() { calls++; return cancel(); },
  });
  return { source, calls: () => calls };
}

for (const token of [{ content: 'buffered' }, { tool_calls: [{ index: 0, id: 'buffered-tool', type: 'function', function: { name: 'echo', arguments: '{}' } }] }]) {
  test(`abort suppresses queued/buffered frames and terminal after ${JSON.stringify(token)}`, async () => {
    const controller = new AbortController();
    const f = fixture(frame({ content: 'first' }) + frame(token) + frame({ content: 'third' }) + end);
    const iterator = createOpenAISSEIterator(new Response(f.source), { signal: controller.signal })[Symbol.asyncIterator]();
    expect((await bounded(iterator.next())).value?.type).toBe('token');
    controller.abort();
    expect(await bounded(drain(iterator))).toEqual([]);
    expect(f.calls()).toBe(1);
  });
}

test('pre-aborted consumer receives no buffered data or successful terminal', async () => {
  const controller = new AbortController(); controller.abort();
  const f = fixture(frame({ content: 'never-deliver' }) + end);
  const iterator = createOpenAISSEIterator(new Response(f.source), { signal: controller.signal })[Symbol.asyncIterator]();
  expect(await bounded(drain(iterator))).toEqual([]);
  expect(f.calls()).toBe(1);
});

test('consumer return discards buffered output and cancels the original source once', async () => {
  const f = fixture(frame({ content: 'first' }) + frame({ content: 'never-deliver' }) + end);
  const iterator = createOpenAISSEIterator(new Response(f.source))[Symbol.asyncIterator]();
  await bounded(iterator.next());
  expect((await bounded(iterator.return!())).done).toBe(true);
  expect((await bounded(iterator.next())).done).toBe(true);
  expect(f.calls()).toBe(1);
});

test('terminal already observed stays completed after a later abort', async () => {
  const controller = new AbortController(); const f = fixture(end);
  const iterator = createOpenAISSEIterator(new Response(f.source), { signal: controller.signal })[Symbol.asyncIterator]();
  expect((await bounded(iterator.next())).value?.type).toBe('done');
  controller.abort();
  expect(await bounded(drain(iterator))).toEqual([]);
  expect(f.calls()).toBe(1);
});

test('ReadableStream reader suppresses buffered terminal after abort', async () => {
  const controller = new AbortController(); const f = fixture(frame({ content: 'first' }) + end);
  const stream = createOpenAISSEIterator(new Response(f.source), { signal: controller.signal });
  expect(stream instanceof ReadableStream).toBe(true);
  if (!(stream instanceof ReadableStream)) throw new Error('Returned stream API was removed');
  const reader = stream.getReader();
  try {
    expect((await bounded(reader.read())).value?.type).toBe('token');
    await Promise.resolve(); await Promise.resolve();
    controller.abort();
    expect((await bounded(reader.read())).done).toBe(true);
    expect(f.calls()).toBe(1);
  } finally { reader.releaseLock(); }
});

test('abort during a pending read closes cleanly and cancels once', async () => {
  const controller = new AbortController(); const f = fixture('');
  const iterator = createOpenAISSEIterator(new Response(f.source), { signal: controller.signal })[Symbol.asyncIterator]();
  const read = iterator.next(); controller.abort();
  expect((await bounded(read)).done).toBe(true);
  expect(f.calls()).toBe(1);
});

for (const hook of ['rejects', 'never-settles'] as const) {
  const cancel = () => hook === 'rejects' ? Promise.reject(new Error('owned cancellation hook failed')) : new Promise<void>(() => {});
  test(`consumer return stays bounded when source cancellation ${hook}`, async () => {
    const f = fixture(frame({ content: 'first' }), cancel);
    const iterator = createOpenAISSEIterator(new Response(f.source))[Symbol.asyncIterator]();
    await bounded(iterator.next());
    expect((await bounded(iterator.return!())).done).toBe(true);
    expect(f.calls()).toBe(1);
  });
  test(`DONE stays finite with trailing data when source cancellation ${hook}`, async () => {
    const f = fixture(end + frame({ content: 'trailing' }), cancel);
    const iterator = createOpenAISSEIterator(new Response(f.source))[Symbol.asyncIterator]();
    const values = await bounded(drain(iterator));
    expect(values.map(value => value.type)).toEqual(['done']);
    expect(f.calls()).toBe(1);
  });
  test(`parse error keeps ownership when source cancellation ${hook}`, async () => {
    const f = fixture('data: {malformed\n\n', cancel);
    const iterator = createOpenAISSEIterator(new Response(f.source))[Symbol.asyncIterator]();
    await expect(bounded(drain(iterator))).rejects.toMatchObject({ code: 'upstream_sse_invalid_json' });
    expect(f.calls()).toBe(1);
  });
}
