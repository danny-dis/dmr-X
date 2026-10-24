import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCredentialPoolFailure } from '@dmr-x/core';
import type { StreamChunk, UnifiedRequest } from '@dmr-x/core';

vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-A', registerKeys: () => {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse: () => {}, learnLimitFromError: () => {} }),
  parseLimitFromError: () => undefined,
}));
import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';

// Real adapter / reader / credential evidence. Only offline fetch and quota IO are replaced.
const chat: UnifiedRequest = {
  modality: 'llm', model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
const frame = (data: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
const text = frame({ type: 'content-delta', delta: { message: { content: { text: 'first' } } } });
const toolStart = (args: string) => frame({ type: 'tool-call-start', index: 0,
  delta: { message: { tool_calls: { id: 'fixture-call', function: { name: 'read_file', arguments: args } } } },
});
const toolDelta = frame({ type: 'tool-call-delta', index: 0,
  delta: { message: { tool_calls: { function: { arguments: '{"path":' } } } },
});
const terminal = frame({ type: 'message-end', delta: {
  finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 7, output_tokens: 2 } },
} }, 'message-end');
const truncatedTerminal = 'event: message-end\ndata: {"type":"message-end","delta":';
const truncatedError = 'event: error\ndata: {"message":"fixture-private-payload';
function sourceBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({
    start(c) { controller = c; }, cancel: cancelled,
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  return { response, controller, cancelled,
    send(value: string) { if (value) controller.enqueue(new TextEncoder().encode(value)); } };
}
function observe<T>(pending: Promise<T>) {
  const result: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  const completion = pending.then(value => { result.settled = true; result.value = value; },
    error => { result.settled = true; result.error = error; });
  return { result, completion };
}
async function adapter() {
  const result = new CohereAdapter();
  await result.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: 'fixture-A' });
  result.setKeys(['fixture-A', 'fixture-B']);
  return result;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected offline HTTP'); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Cohere native V2 requires an explicit complete message-end', () => {
  const incomplete = [
    { name: 'empty body', wire: '', tokens: 0 },
    { name: 'text then EOF', wire: text, tokens: 1 },
    { name: 'tool identity with empty args', wire: toolStart(''), tokens: 0 },
    { name: 'tool argument prefix', wire: toolStart('') + toolDelta, tokens: 0 },
    { name: 'text then truncated terminal JSON', wire: text + truncatedTerminal, tokens: 1 },
    { name: 'valid terminal JSON without event delimiter', wire: text + terminal.slice(0, -2), tokens: 1 },
    { name: 'text then truncated error frame', wire: text + truncatedError, tokens: 1 },
  ];
  it.each(incomplete)('$name: rejects EOF, never flushes buffered tools/done or replays credentials', async fixture => {
    const real = await adapter();
    const body = sourceBody();
    let dispatched: Request | undefined;
    const transport = vi.fn(async (request: Request) => { dispatched = request; return body.response; });
    vi.stubGlobal('fetch', transport);
    const caller = new AbortController();
    const chunks: StreamChunk[] = [];
    const collected = observe((async () => {
      for await (const chunk of real.executeStream({ ...chat, stream: true }, { timeoutMs: 1000, signal: caller.signal })) chunks.push(chunk);
    })());
    try {
      await vi.advanceTimersByTimeAsync(0);
      body.send(fixture.wire);
      body.controller.close();
      await collected.completion;
      expect(collected.result.error).toMatchObject({ providerId: 'cohere', statusCode: 502 });
      expect(getCredentialPoolFailure(collected.result.error)).toEqual({
        poolSize: 2, attemptedKeys: 1, statuses: [502], allKeysAttempted: false,
      });
      expect(chunks.map(chunk => chunk.type)).toEqual(Array(fixture.tokens).fill('token'));
      expect(chunks.some(chunk => chunk.data !== null && typeof chunk.data === 'object' && 'tool_calls' in chunk.data)).toBe(false);
      expect(String(collected.result.error)).not.toContain('fixture-private-payload');
      expect(transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(body.response.body?.locked).toBe(false);
      expect(dispatched?.signal.aborted).toBe(true);
      // EOF already closed the source: cleanup must not invent another source cancellation.
      expect(body.cancelled).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { caller.abort(); await collected.completion; await real.dispose(); }
  });

  for (const ending of ['EOF', 'open-body'] as const) {
    it.each(['empty', 'text', 'complete-buffered-tool'] as const)(`%s + native end + ${ending}: succeeds exactly once with usage and valid tools`, async kind => {
      const real = await adapter();
      const caller = new AbortController();
      const body = sourceBody();
      const transport = vi.fn(async (_request: Request) => body.response);
      vi.stubGlobal('fetch', transport);
      const chunks: StreamChunk[] = [];
      const collected = observe((async () => {
        for await (const chunk of real.executeStream({ ...chat, stream: true }, { timeoutMs: 1000, signal: caller.signal })) chunks.push(chunk);
      })());
      try {
        await vi.advanceTimersByTimeAsync(0);
        body.send((kind === 'text' ? text : kind === 'complete-buffered-tool' ? toolStart('{"path":"demo"}') : '')
          + terminal + text + frame({ type: 'error', message: 'ignored after native end' }));
        if (ending === 'EOF') body.controller.close();
        const clock = Date.now();
        await vi.advanceTimersByTimeAsync(0);
        // No waiting for the deadline/EOF is allowed on the open-body control.
        expect(collected.result.settled).toBe(true);
        expect(collected.result.error).toBeUndefined();
        expect(Date.now()).toBe(clock);
        expect(chunks.map(chunk => chunk.type)).toEqual(kind === 'empty' ? ['done'] : ['token', 'done']);
        if (kind === 'text') expect(chunks[0]).toMatchObject({ data: { content: 'first' } });
        if (kind === 'complete-buffered-tool') expect(chunks[0]).toMatchObject({ data: { tool_calls: [{
          id: 'fixture-call', function: { name: 'read_file', arguments: '{"path":"demo"}' },
        }] } });
        expect(chunks.at(-1)).toMatchObject({ data: {
          finishReason: 'stop', usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        } });
        expect(transport).toHaveBeenCalledTimes(1);
        await collected.completion;
        expect(body.response.body?.locked).toBe(false);
        if (ending === 'open-body') expect(body.cancelled).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally { caller.abort(); await collected.completion; await real.dispose(); }
    });
  }
  it('does not duplicate a valid tool already emitted by tool-call-end before message-end', async () => {
    const real = await adapter();
    const body = sourceBody();
    const transport = vi.fn(async () => body.response);
    vi.stubGlobal('fetch', transport);
    const collected = observe((async () => {
      const chunks: StreamChunk[] = [];
      for await (const chunk of real.executeStream({ ...chat, stream: true }, { timeoutMs: 1000 })) chunks.push(chunk);
      return chunks;
    })());
    await vi.advanceTimersByTimeAsync(0);
    body.send(toolStart('{"path":"demo"}') + frame({ type: 'tool-call-end', index: 0 }) + terminal);
    body.controller.close();
    await collected.completion;
    expect(collected.result.error).toBeUndefined();
    expect(collected.result.value?.map(chunk => chunk.type)).toEqual(['token', 'done']);
    expect(transport).toHaveBeenCalledTimes(1);
    await real.dispose();
  });
});
