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

const request: UnifiedRequest = {
  modality: 'llm', model: 'fixture-model', stream: false,
  messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
async function setup(cohere: boolean) {
  const adapter = cohere ? new CohereAdapter() : new GenericOpenAIAdapter('fixture-hooks');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-key' });
  adapter.setKeys(['fixture-key']);
  return adapter;
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

for (const cohere of [false, true]) {
  for (const hookKind of ['success', 'error'] as const) {
    for (const ending of ['abort', 'timeout', 'later-hook-throws'] as const) {
      it(`${cohere ? 'Cohere' : 'Generic'} owns every ${hookKind} hook replacement on ${ending}`, async () => {
        const adapter = await setup(cohere);
        const caller = new AbortController();
        const firstCancelled = vi.fn();
        const secondCancelled = vi.fn();
        const originalCancelled = vi.fn();
        const first = new Response(new ReadableStream<Uint8Array>({ cancel: firstCancelled }));
        const second = new Response(new ReadableStream<Uint8Array>({ cancel: secondCancelled }));
        const failure = new Error('fixture later hook failure');
        const hooks = adapter.getHooks();
        if (hookKind === 'success') {
          adapter.onAfterSuccess(async () => first);
          hooks.registerAfterSuccess(async () => second);
          if (ending === 'later-hook-throws') hooks.registerAfterSuccess(async () => { throw failure; });
        } else {
          adapter.onAfterError(async (_context, _response, error) => ({ response: first, error }));
          hooks.registerAfterError(async (_context, _response, error) => ({ response: second, error }));
          if (ending === 'later-hook-throws') hooks.registerAfterError(async () => { throw failure; });
        }
        let transport: AbortSignal | undefined;
        const fetch = vi.fn(async (req: Request) => {
          transport = req.signal;
          // Error-body parsing must complete so both error hooks actually run.
          return hookKind === 'error' ? new Response('denied', { status: 401 })
            : new Response(new ReadableStream<Uint8Array>({ cancel: originalCancelled }));
        });
        vi.stubGlobal('fetch', fetch);
        const pending = adapter.execute(request, { timeoutMs: 100, signal: caller.signal }).catch(error => error);
        await vi.advanceTimersByTimeAsync(0);
        if (ending === 'abort') caller.abort();
        else if (ending === 'timeout') await vi.advanceTimersByTimeAsync(101);
        const error = await pending;
        if (ending === 'later-hook-throws') expect(error).toBe(failure);
        else expect(error).toMatchObject({ statusCode: 504 });
        expect(firstCancelled).toHaveBeenCalledTimes(1);
        expect(secondCancelled).toHaveBeenCalledTimes(1);
        if (hookKind === 'success') expect(originalCancelled).toHaveBeenCalledTimes(1);
        expect(transport?.aborted).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
        // countTimers includes queued nextTicks; do not advance or drain actual timers.
        vi.runAllTicks();
        expect(vi.getTimerCount()).toBe(0);
      });
    }
  }
}

for (const cohere of [false, true]) {
  for (const mode of ['replace', 'derive', 'removed-hook'] as const) {
    it(`${cohere ? 'Cohere' : 'Generic'} completes ${mode} response hooks without leaked bodies or timers`, async () => {
      const adapter = await setup(cohere);
      const cancelled = vi.fn();
      const payload = cohere
        ? { message: { content: [{ type: 'text', text: 'fixture reply' }] } }
        : { choices: [{ message: { role: 'assistant', content: 'fixture reply' } }] };
      const hooks = adapter.getHooks();
      const removed = vi.fn(async (_context: unknown, response: Response) => response);
      hooks.registerAfterSuccess(removed);
      hooks.removeAfterSuccess(removed);
      if (mode === 'replace') {
        adapter.onAfterSuccess(async () => new Response(new ReadableStream<Uint8Array>({ cancel: cancelled })));
        hooks.registerAfterSuccess(async () => Response.json(payload));
      } else if (mode === 'derive') {
        hooks.registerAfterSuccess(async (_context, response) => Response.json(await response.json()));
      }
      vi.stubGlobal('fetch', vi.fn(async () => mode === 'replace'
        ? new Response(new ReadableStream<Uint8Array>({ cancel: cancelled }))
        : Response.json(payload)));
      expect(JSON.stringify(await adapter.execute(request, { timeoutMs: 100 }))).toContain('fixture reply');
      expect(removed).not.toHaveBeenCalled();
      if (mode === 'replace') expect(cancelled).toHaveBeenCalledTimes(2);
      vi.runAllTicks();
      expect(vi.getTimerCount()).toBe(0);
    });
  }
}

