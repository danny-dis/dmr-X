import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCredentialPoolFailure } from '@dmr-x/core';
import type { StreamChunk, UnifiedRequest } from '@dmr-x/core';

vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-A', registerKeys: () => {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse: () => {}, learnLimitFromError: () => {} }),
  parseLimitFromError: () => undefined,
}));
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';
import { probeAdapterHealth } from '../../apps/gateway/src/utils/provider-health-probe.js';

// Actual production adapter, retry, HTTP error, response ownership and pool paths.
// Only HTTP and quota bookkeeping are replaced; every credential is synthetic.
const chat: UnifiedRequest = {
  modality: 'llm', model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
const frame = (data: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
const token = frame({ type: 'content-delta', delta: { message: { content: { text: 'first' } } } });
const terminal = frame({ type: 'message-end', delta: {
  finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 7, output_tokens: 2 } },
} }, 'message-end');
async function generic(pool = ['fixture-A']) {
  const adapter = new GenericOpenAIAdapter('fixture-audit');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-A' });
  adapter.setKeys(pool);
  return adapter;
}
async function cohere() {
  const adapter = new CohereAdapter();
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: 'fixture-A' });
  adapter.setKeys(['fixture-A', 'fixture-B']);
  return adapter;
}
function openBody() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { source = controller; }, cancel: cancelled,
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  return { response, source, cancelled,
    send(text: string) { source.enqueue(new TextEncoder().encode(text)); } };
}
function observe<T>(pending: Promise<T>) {
  const result: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  // Attach both handlers immediately, including for intentionally pending RED paths.
  const completion = pending.then(value => { result.settled = true; result.value = value; },
    error => { result.settled = true; result.error = error; });
  return { result, completion };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected offline HTTP'); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('generation probe through real typed HTTP failures', () => {
  for (const status of [401, 403]) {
    it(`rejects intercepted HTTP ${status} as unhealthy for a single credential`, async () => {
      const adapter = await generic();
      const transport = vi.fn(async (_request: Request) => new Response('fixture denied', { status }));
      vi.stubGlobal('fetch', transport);
      await expect(adapter.checkGenerationCapability()).resolves.toBe(false);
      await expect(probeAdapterHealth(adapter, 1)).resolves.toBe(false);
      expect(transport).toHaveBeenCalledTimes(2);
      const request = transport.mock.calls[0]?.[0] as Request | undefined;
      expect(request?.url).toBe('https://offline.invalid/v1/chat/completions');
    });
    it(`keeps a multi-account HTTP ${status} probe inconclusive instead of condemning siblings`, async () => {
      const adapter = await generic(['fixture-A', 'fixture-B']);
      const transport = vi.fn(async (_request: Request) => new Response('fixture denied', { status }));
      vi.stubGlobal('fetch', transport);
      await expect(probeAdapterHealth(adapter, 2)).rejects.toThrow('inconclusive');
      // A health probe is still one credential, not a generation pool traversal.
      expect(transport).toHaveBeenCalledTimes(1);
    });
  }
  it.each([404, 429])('does not mark inconclusive HTTP %s as definitive auth failure', async status => {
    const adapter = await generic();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('fixture inconclusive', { status })));
    await expect(adapter.checkGenerationCapability()).resolves.toBe(true);
  });
  it('retains UNKNOWN policy for a non-HTTP transport exception', async () => {
    const adapter = await generic();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fixture transport failure'); }));
    await expect(adapter.checkGenerationCapability()).resolves.toBe(true);
  });
});

describe('fresh beforeRequest cancellation composition before headers', () => {
  for (const trigger of ['caller', 'deadline', 'hook'] as const) {
    it(`keeps ${trigger} cancellation on the dispatched replacement Request`, async () => {
      const adapter = await generic(['fixture-A', 'fixture-B']);
      const caller = new AbortController();
      const hook = new AbortController();
      let sent: Request | undefined;
      let stopFixture!: () => void;
      adapter.onBeforeRequest(async (_context, request) => new Request(`${request.url}?hook=1`, {
        method: 'POST', headers: { ...Object.fromEntries(request.headers), 'X-Fixture-Hook': 'kept' },
        body: 'hook-owned body', signal: hook.signal,
      }));
      const transport = vi.fn((request: Request) => {
        sent = request;
        return new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException('fixture transport aborted', 'AbortError'));
          stopFixture = () => { request.signal.removeEventListener('abort', abort); abort(); };
          if (request.signal.aborted) abort();
          else request.signal.addEventListener('abort', abort, { once: true });
        });
      });
      vi.stubGlobal('fetch', transport);
      const pending = observe(adapter.execute(chat, { timeoutMs: 100, signal: caller.signal }));
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(sent).toBeDefined();
        expect(sent!.url).toBe('https://offline.invalid/v1/chat/completions?hook=1');
        expect(sent!.method).toBe('POST');
        expect(sent!.headers.get('X-Fixture-Hook')).toBe('kept');
        expect(await sent!.clone().text()).toBe('hook-owned body');
        expect(sent!.signal.aborted).toBe(false);
        if (trigger === 'caller') caller.abort();
        else if (trigger === 'hook') hook.abort();
        if (trigger === 'deadline') await vi.advanceTimersByTimeAsync(101);
        // This assertion detects a leaked fetch even when the public pool already rejects.
        expect(sent!.signal.aborted).toBe(true);
        if (trigger === 'hook') await vi.advanceTimersByTimeAsync(101);
        await pending.completion;
        expect(pending.result.error).toMatchObject({ statusCode: 504 });
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        caller.abort(); hook.abort(); stopFixture?.();
        await pending.completion;
        await vi.advanceTimersByTimeAsync(0);
      }
    });
  }
});

describe('Cohere native completion is independent of transport EOF', () => {
  it.each(['text', 'buffered-tool'] as const)('finishes %s at message-end and cancels the still-open source', async kind => {
    const adapter = await cohere();
    const caller = new AbortController();
    const body = openBody();
    let sent: Request | undefined;
    const transport = vi.fn(async (request: Request) => { sent = request; return body.response; });
    vi.stubGlobal('fetch', transport);
    const iterator = adapter.executeStream({ ...chat, stream: true }, { timeoutMs: 1000, signal: caller.signal })[Symbol.asyncIterator]();
    const chunks: StreamChunk[] = [];
    const collected = observe((async () => { for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) chunks.push(chunk); })());
    try {
      await vi.advanceTimersByTimeAsync(0);
      body.send(kind === 'text' ? token : frame({ type: 'tool-call-start', index: 0,
        delta: { message: { tool_calls: { id: 'fixture-call', function: { name: 'read_file', arguments: '{"path":"demo"}' } } } },
      }));
      // No source.close(): EOF must not be required. Later frames must be ignored.
      body.send(terminal + frame({ type: 'content-delta', delta: { message: { content: { text: 'after-terminal' } } } }));
      const clock = Date.now();
      await vi.advanceTimersByTimeAsync(0);
      expect(collected.result.settled).toBe(true);
      expect(collected.result.error).toBeUndefined();
      expect(Date.now()).toBe(clock);
      expect(chunks.map(chunk => chunk.type)).toEqual(['token', 'done']);
      if (kind === 'text') expect(chunks[0]).toMatchObject({ data: { content: 'first' } });
      else expect(chunks[0]).toMatchObject({ data: { tool_calls: [{ id: 'fixture-call', function: {
        name: 'read_file', arguments: '{"path":"demo"}',
      } }] } });
      expect(chunks[1]).toMatchObject({ data: {
        finishReason: 'stop', usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      } });
      expect(body.cancelled).toHaveBeenCalledTimes(1);
      expect(sent?.signal.aborted).toBe(true);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      caller.abort(); await collected.completion; await iterator.return?.();
    }
  });
});

describe('Cohere application SSE errors are failures, never successful terminals or credential replay', () => {
  const errors = [
    ['named-json', frame({ message: 'fixture upstream failure' }, 'error')],
    ['native-type', frame({ type: 'error', message: 'fixture upstream failure' })],
    ['envelope', frame({ error: { message: 'fixture upstream failure' } })],
    ['named-non-json', 'event: error\ndata: fixture upstream failure\n\n'],
  ] as const;
  for (const [name, errorFrame] of errors) {
    for (const afterOutput of [false, true]) {
      it(`${name}, afterOutput=${afterOutput}: rejects through real pool evidence without emitting done`, async () => {
        const adapter = await cohere();
        const body = openBody();
        const transport = vi.fn(async () => body.response);
        vi.stubGlobal('fetch', transport);
        const iterator = adapter.executeStream({ ...chat, stream: true }, { timeoutMs: 1000 })[Symbol.asyncIterator]();
        const chunks: StreamChunk[] = [];
        const collected = observe((async () => { for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) chunks.push(chunk); })());
        await vi.advanceTimersByTimeAsync(0);
        body.send((afterOutput ? token : '') + errorFrame + terminal);
        body.source.close();
        await collected.completion;
        expect(collected.result.error).toMatchObject({ providerId: 'cohere', statusCode: 502 });
        expect(getCredentialPoolFailure(collected.result.error)).toEqual({
          poolSize: 2, attemptedKeys: 1, statuses: [502], allKeysAttempted: false,
        });
        expect(chunks.map(chunk => chunk.type)).toEqual(afterOutput ? ['token'] : []);
        expect(transport).toHaveBeenCalledTimes(1);
      });
    }
  }
  it('rejects a named error on an open body immediately, without waiting for a deadline', async () => {
    const adapter = await cohere();
    const caller = new AbortController();
    const body = openBody();
    const transport = vi.fn(async () => body.response);
    vi.stubGlobal('fetch', transport);
    const chunks: StreamChunk[] = [];
    const collected = observe((async () => {
      for await (const chunk of adapter.executeStream({ ...chat, stream: true }, { timeoutMs: 1000, signal: caller.signal })) chunks.push(chunk);
    })());
    try {
      await vi.advanceTimersByTimeAsync(0);
      body.send(token + frame({ type: 'error', message: 'fixture failure' }, 'error'));
      await vi.advanceTimersByTimeAsync(0);
      expect(collected.result.settled).toBe(true);
      expect(collected.result.error).toMatchObject({ statusCode: 502 });
      expect(chunks.map(chunk => chunk.type)).toEqual(['token']);
      expect(body.cancelled).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally { caller.abort(); await collected.completion; }
  });
});
