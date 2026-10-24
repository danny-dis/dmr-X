import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getCredentialPoolFailure, ProviderError } from '@dmr-x/core';
import type { StreamChunk, UnifiedRequest } from '@dmr-x/core';

vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-A', registerKeys: () => {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse: () => {}, learnLimitFromError: () => {} }),
  parseLimitFromError: () => undefined,
}));
import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';

// R2 positive-output/negative-terminal control: expected already GREEN on the
// currently applied native EOF fix. This is not a newly reproduced defect.
const chat: UnifiedRequest = {
  modality: 'llm', stream: false, model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const toolStart = (index: number, id: string, name: string, args: string) => frame({
  type: 'tool-call-start', index,
  delta: { message: { tool_calls: { id, function: { name, arguments: args } } } },
});
function observe<T>(pending: Promise<T>) {
  const result: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  const completion = pending.then(value => { result.settled = true; result.value = value; },
    error => { result.settled = true; result.error = error; });
  return { result, completion };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected offline HTTP'); }));
});
afterEach(() => {
  const test = expect.getState().currentTestName;
  const cleanupErrors: unknown[] = [];
  let remainingTimers: number | undefined;
  try {
    remainingTimers = vi.getTimerCount();
    if (remainingTimers !== 0) throw new Error(`Owned fake timers remain: ${remainingTimers}`);
    if (typeof test !== 'string' || test.length === 0) throw new Error('Missing case identity');
  } catch (error) { cleanupErrors.push(error); }
  try { vi.useRealTimers(); } catch (error) { cleanupErrors.push(error); }
  try { vi.unstubAllGlobals(); } catch (error) { cleanupErrors.push(error); }
  try { vi.restoreAllMocks(); } catch (error) { cleanupErrors.push(error); }
  if (cleanupErrors.length) {
    console.error('HTTP_MESSAGE_CLEANUP_FAILED', JSON.stringify({ test, remainingTimers }));
    throw new AggregateError(cleanupErrors, 'HTTP message fixture cleanup failed');
  }
  console.info('HTTP_MESSAGE_CLEANUP_OK', JSON.stringify({ test, remainingTimers }));
});

it('S01 retains consumer-observed valid tool, then EOF rejects without buffered flush/done/replay', async () => {
  const adapter = new CohereAdapter();
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: 'fixture-A' });
  adapter.setKeys(['fixture-A', 'fixture-B']);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({
    start(c) { controller = c; }, cancel: cancelled,
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  let dispatched: Request | undefined;
  const transport = vi.fn(async (request: Request) => { dispatched = request; return response; });
  vi.stubGlobal('fetch', transport);
  const caller = new AbortController();
  const chunks: StreamChunk[] = [];
  let resolveObserved!: () => void;
  const observed = new Promise<void>(resolve => { resolveObserved = resolve; });
  const observation = observe(observed);
  const collected = observe((async () => {
    for await (const chunk of adapter.executeStream({ ...chat, stream: true }, { timeoutMs: 1000, signal: caller.signal })) {
      chunks.push(chunk);
      if (chunks.length === 1) resolveObserved();
    }
  })());
  let closed = false;
  let primaryFailed = false;
  let primaryError: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    await vi.advanceTimersByTimeAsync(0);
    controller.enqueue(new TextEncoder().encode(
      toolStart(0, 'fixture-call-first', 'read_file', '{"path":"demo"}')
      + frame({ type: 'tool-call-end', index: 0 }),
    ));
    await vi.advanceTimersByTimeAsync(0);
    // Assert before awaiting the latch so broken output does not hang the test.
    expect(observation.result.settled).toBe(true);
    await observation.completion;
    expect(collected.result.settled).toBe(false);
    expect(chunks).toEqual([{ type: 'token', index: 0, data: { tool_calls: [{
      index: 0, id: 'fixture-call-first', type: 'function',
      function: { name: 'read_file', arguments: '{"path":"demo"}' },
    }] } }]);
    // Only after consumer-observed output: buffer another unfinished call, then
    // end transport without the native terminal. It must not flush on EOF.
    controller.enqueue(new TextEncoder().encode(toolStart(1, 'fixture-call-buffered', 'write_file', '{"path":')));
    controller.close(); closed = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(collected.result.settled).toBe(true);
    await collected.completion;
    expect(collected.result.error).toBeInstanceOf(ProviderError);
    expect(collected.result.error).toMatchObject({ providerId: 'cohere', statusCode: 502 });
    expect(getCredentialPoolFailure(collected.result.error)).toEqual({
      poolSize: 2, attemptedKeys: 1, statuses: [502], allKeysAttempted: false,
    });
    expect(chunks).toEqual([{ type: 'token', index: 0, data: { tool_calls: [{
      index: 0, id: 'fixture-call-first', type: 'function',
      function: { name: 'read_file', arguments: '{"path":"demo"}' },
    }] } }]);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expect(dispatched?.signal.aborted).toBe(true);
    expect(cancelled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } catch (error) {
    primaryFailed = true; primaryError = error;
  } finally {
    try {
      if (!closed && cancelled.mock.calls.length === 0) { controller.close(); closed = true; }
    } catch (error) { cleanupErrors.push(error); }
    try { caller.abort(); } catch (error) { cleanupErrors.push(error); }
    try { await collected.completion; } catch (error) { cleanupErrors.push(error); }
    try { await adapter.dispose(); } catch (error) { cleanupErrors.push(error); }
  }
  if (cleanupErrors.length) throw new AggregateError(primaryFailed ? [primaryError, ...cleanupErrors] : cleanupErrors, 'S01 primary/cleanup failure');
  console.info('HTTP_NESTED_COHERE_CLEANUP_OK', JSON.stringify({ case: 'S01', primaryFailed }));
  if (primaryFailed) throw primaryError;
});
