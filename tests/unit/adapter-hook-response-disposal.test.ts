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

class GenericOwnershipProbe extends GenericOpenAIAdapter {
  response(signal?: AbortSignal) {
    return this.fetchWithTimeout('https://offline.invalid/v1', { timeoutMs: 100, signal });
  }
}
class CohereOwnershipProbe extends CohereAdapter {
  response(signal?: AbortSignal) {
    return this.fetchWithTimeout('https://offline.invalid/v1', { timeoutMs: 100, signal });
  }
}
const request: UnifiedRequest = {
  modality: 'llm', model: 'fixture-model', stream: false,
  messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
async function setup(cohere: boolean) {
  const adapter = cohere ? new CohereOwnershipProbe() : new GenericOwnershipProbe('fixture-disposal');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-key' });
  adapter.setKeys(['fixture-key', 'fixture-sibling']);
  return adapter;
}
function payload(cohere: boolean) {
  return cohere ? { message: { content: [{ type: 'text', text: 'fixture reply' }] } }
    : { choices: [{ message: { role: 'assistant', content: 'fixture reply' } }] };
}
function openResponse() {
  const cancelled = vi.fn();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { source = controller; }, cancel: cancelled,
  }));
  return { response, cancelled, source };
}
function mockFetch(response: Response) {
  let transport: AbortSignal | undefined;
  const fetch = vi.fn(async (req: Request) => { transport = req.signal; return response; });
  vi.stubGlobal('fetch', fetch);
  return { fetch, transport: () => transport };
}
function addHook(
  adapter: GenericOwnershipProbe | CohereOwnershipProbe, kind: 'success' | 'error',
  hook: (response: Response) => Promise<Response>,
) {
  if (kind === 'success') adapter.onAfterSuccess(async (_context, response) => hook(response));
  else adapter.onAfterError(async (_context, response, error) => {
    if (!response) throw new Error('Expected an owned error response');
    return { response: await hook(response), error };
  });
}
function expectClean(fixture: ReturnType<typeof mockFetch>) {
  expect(fixture.transport()?.aborted).toBe(true);
  expect(fixture.fetch).toHaveBeenCalledTimes(1);
  // Flush nextTicks, not deadline/retry timers, before counting timers.
  vi.runAllTicks();
  expect(vi.getTimerCount()).toBe(0);
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

for (const cohere of [false, true]) {
  const name = cohere ? 'Cohere' : 'Generic';
  it(`${name} can dispose the open original before returning healthy JSON`, async () => {
    const adapter = await setup(cohere);
    const original = openResponse();
    const fixture = mockFetch(original.response);
    adapter.onAfterSuccess(async (_context, response) => {
      await response.body!.cancel('obsolete original');
      expect(original.cancelled).toHaveBeenCalledTimes(1);
      expect(fixture.transport()?.aborted).toBe(false);
      return Response.json(payload(cohere));
    });
    expect(JSON.stringify(await adapter.execute(request, { timeoutMs: 100 }))).toContain('fixture reply');
    expect(original.cancelled).toHaveBeenCalledTimes(1);
    expectClean(fixture);
  });

  for (const kind of ['success', 'error'] as const) {
    for (const ending of ['healthy-successor', 'later-hook-throws'] as const) {
      it(`${name} disposes an intermediate ${kind} response before ${ending}`, async () => {
        const adapter = await setup(cohere);
        const original = openResponse();
        const first = openResponse();
        const second = openResponse();
        const fixture = mockFetch(kind === 'error' ? new Response('denied', { status: 401 }) : original.response);
        const failure = new Error('fixture later hook failure after disposal');
        addHook(adapter, kind, async () => first.response);
        addHook(adapter, kind, async response => {
          await response.body!.cancel('obsolete replacement');
          expect(first.cancelled).toHaveBeenCalledTimes(1);
          expect(fixture.transport()?.aborted).toBe(false);
          return ending === 'healthy-successor' ? Response.json(payload(cohere)) : second.response;
        });
        if (ending === 'later-hook-throws') addHook(adapter, kind, async () => { throw failure; });
        const pending = adapter.execute(request, { timeoutMs: 100 });
        if (ending === 'later-hook-throws') await expect(pending).rejects.toBe(failure);
        else expect(JSON.stringify(await pending)).toContain('fixture reply');
        expect(first.cancelled).toHaveBeenCalledTimes(1);
        expect(second.cancelled).toHaveBeenCalledTimes(ending === 'later-hook-throws' ? 1 : 0);
        if (kind === 'success') expect(original.cancelled).toHaveBeenCalledTimes(1);
        expectClean(fixture);
      });
    }

    it(`${name} consumes a live pipeThrough-derived ${kind} response without early disposal`, async () => {
      const adapter = await setup(cohere);
      const original = openResponse();
      const input = kind === 'success' ? original : openResponse();
      const fixture = mockFetch(kind === 'success' ? original.response : new Response('denied', { status: 401 }));
      const transformed = vi.fn();
      if (kind === 'error') addHook(adapter, kind, async () => input.response);
      addHook(adapter, kind, async response => new Response(response.body!.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) { transformed(); controller.enqueue(chunk); },
        }),
      )));
      const pending = adapter.execute(request, { timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(0);
      expect(input.cancelled).not.toHaveBeenCalled();
      expect(fixture.transport()?.aborted).toBe(false);
      const bytes = new TextEncoder().encode(JSON.stringify(payload(cohere)));
      input.source.enqueue(bytes.slice(0, 8));
      input.source.enqueue(bytes.slice(8));
      input.source.close();
      expect(JSON.stringify(await pending)).toContain('fixture reply');
      expect(transformed).toHaveBeenCalledTimes(2);
      expect(input.cancelled).not.toHaveBeenCalled();
      expectClean(fixture);
    });
  }

  for (const ending of ['abort', 'timeout'] as const) {
    it(`${name} keeps ${ending} authoritative after disposing an input and returning headers`, async () => {
      const adapter = await setup(cohere);
      const caller = new AbortController();
      const original = openResponse();
      const replacement = openResponse();
      const fixture = mockFetch(original.response);
      adapter.onAfterSuccess(async (_context, response) => {
        await response.body!.cancel('obsolete input');
        return replacement.response;
      });
      const response = await adapter.response(caller.signal);
      expect(fixture.transport()?.aborted).toBe(false);
      const pending = response.body!.getReader().read().catch(error => error);
      if (ending === 'abort') caller.abort();
      else await vi.advanceTimersByTimeAsync(101);
      expect(await pending).toMatchObject({ statusCode: 504 });
      expect(original.cancelled).toHaveBeenCalledTimes(1);
      expect(replacement.cancelled).toHaveBeenCalledTimes(1);
      expectClean(fixture);
    });
  }

  for (const first of ['consumer-only', 'consumer', 'caller'] as const) {
    it(`${name} tears down all bodies once when ${first} cancels first after headers`, async () => {
      const adapter = await setup(cohere);
      const caller = new AbortController();
      const original = openResponse();
      const replacement = openResponse();
      const fixture = mockFetch(original.response);
      adapter.onAfterSuccess(async () => replacement.response);
      const response = await adapter.response(caller.signal);
      const reader = response.body!.getReader();
      const pending = reader.read().catch(error => error);
      if (first === 'caller') caller.abort();
      const cancelled = reader.cancel('final consumer cancelled').catch(error => error);
      if (first === 'consumer') caller.abort();
      await cancelled;
      if (first === 'consumer-only') expect(caller.signal.aborted).toBe(false);
      if (first === 'caller') expect(await pending).toMatchObject({ statusCode: 504 });
      else expect(await pending).toMatchObject({ done: true });
      reader.releaseLock();
      expect(original.cancelled).toHaveBeenCalledTimes(1);
      expect(replacement.cancelled).toHaveBeenCalledTimes(1);
      expectClean(fixture);
    });
  }

  it(`${name} cleans outstanding owners when the final replacement has a null body`, async () => {
    const adapter = await setup(cohere);
    const original = openResponse();
    const fixture = mockFetch(original.response);
    adapter.onAfterSuccess(async () => new Response(null, { status: 204 }));
    expect((await adapter.response()).body).toBeNull();
    expect(original.cancelled).toHaveBeenCalledTimes(1);
    expectClean(fixture);
  });

  it(`${name} expires an abandoned final response and all earlier owners after headers`, async () => {
    const adapter = await setup(cohere);
    const original = openResponse();
    const replacement = openResponse();
    const fixture = mockFetch(original.response);
    adapter.onAfterSuccess(async () => replacement.response);
    const response = await adapter.response();
    expect(fixture.transport()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(101);
    await expect(response.text()).rejects.toMatchObject({ statusCode: 504 });
    expect(original.cancelled).toHaveBeenCalledTimes(1);
    expect(replacement.cancelled).toHaveBeenCalledTimes(1);
    expectClean(fixture);
  });

  it(`${name} preserves a natural read failure after output without replaying another credential`, async () => {
    const adapter = await setup(cohere);
    const original = openResponse();
    const replacement = openResponse();
    const fixture = mockFetch(original.response);
    const failure = new Error('fixture natural read failure');
    adapter.onAfterSuccess(async () => replacement.response);
    const iterator = adapter.executeStream({ ...request, stream: true }, { timeoutMs: 100 })[Symbol.asyncIterator]();
    const first = iterator.next();
    await vi.advanceTimersByTimeAsync(0);
    const event = cohere ? { delta: { message: { content: { text: 'fixture token' } } } }
      : { choices: [{ delta: { content: 'fixture token' }, index: 0 }] };
    replacement.source.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    expect(await first).toMatchObject({ done: false, value: { type: 'token', data: { content: 'fixture token' } } });
    replacement.source.error(failure);
    await expect(iterator.next()).rejects.toBe(failure);
    expect(original.cancelled).toHaveBeenCalledTimes(1);
    // A naturally errored source is not cancelled again during pipeline teardown.
    expect(replacement.cancelled).not.toHaveBeenCalled();
    expectClean(fixture);
  });
}
