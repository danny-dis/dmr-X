import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UnifiedRequest } from '@dmr-x/core';

vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-key', registerKeys: () => {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse: () => {}, learnLimitFromError: () => {} }),
  parseLimitFromError: () => undefined,
}));
import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';

const request = (modality: 'llm' | 'embedding' | 'reranking'): UnifiedRequest => ({
  modality, model: 'fixture-model', stream: false, messages: [{ role: 'user', content: 'hello' }],
  input: 'hello', query: 'hello', documents: ['hello'], metadata: {},
});
async function setup(cohere: boolean) {
  const adapter = cohere ? new CohereAdapter() : new GenericOpenAIAdapter('fixture-generic');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-key' });
  adapter.setKeys(['fixture-key']);
  return adapter;
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

for (const cohere of [false, true]) {
  for (const modality of cohere ? ['llm', 'embedding', 'reranking'] as const : ['llm', 'embedding'] as const) {
    for (const reason of ['abort', 'timeout'] as const) {
      it(`${cohere ? 'Cohere' : 'Generic'} ${modality} ${reason} cancels the pending body and transport`, async () => {
        const adapter = await setup(cohere);
        const caller = new AbortController();
        const cancelled = vi.fn();
        let transport: AbortSignal | undefined;
        const fetch = vi.fn(async (req: Request) => {
          transport = req.signal;
          return new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }));
        });
        vi.stubGlobal('fetch', fetch);
        const pending = adapter.execute(request(modality), { timeoutMs: 100, signal: caller.signal }).catch(error => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(cancelled).not.toHaveBeenCalled();
        if (reason === 'abort') caller.abort();
        else await vi.advanceTimersByTimeAsync(101);
        const error = await pending;
        expect(error).toMatchObject({ statusCode: 504 });
        expect(cancelled).toHaveBeenCalledTimes(1);
        expect(transport?.aborted).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      });
    }
  }
  for (const reason of ['abort', 'timeout'] as const) {
    it(`${cohere ? 'Cohere' : 'Generic'} ${reason} immediately clears a one-hour Retry-After timer`, async () => {
      const adapter = await setup(cohere);
      const caller = new AbortController();
      const fetch = vi.fn(async () => new Response('temporary', { status: 503, headers: { 'Retry-After': '3600' } }));
      vi.stubGlobal('fetch', fetch);
      const pending = adapter.execute(request('llm'), { timeoutMs: 100, signal: caller.signal }).catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(1);
      if (reason === 'abort') caller.abort();
      else await vi.advanceTimersByTimeAsync(101);
      expect(await pending).toMatchObject({ statusCode: 504 });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  }
  it(`${cohere ? 'Cohere' : 'Generic'} cancels an unconsumed body when a response hook fails`, async () => {
    const adapter = await setup(cohere);
    const cancelled = vi.fn();
    let transport: AbortSignal | undefined;
    const failure = new Error('fixture response-hook failure');
    adapter.onAfterSuccess(async () => { throw failure; });
    vi.stubGlobal('fetch', vi.fn(async (req: Request) => {
      transport = req.signal;
      return new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }));
    }));
    expect(await adapter.execute(request('llm'), { timeoutMs: 100 }).catch(error => error)).toBe(failure);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(transport?.aborted).toBe(true);
    // countTimers includes queued nextTicks; flush jobs without advancing retry timers.
    vi.runAllTicks();
    expect(vi.getTimerCount()).toBe(0);
  });
}
