import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCredentialPoolFailure } from '@dmr-x/core';
import type { UnifiedRequest } from '@dmr-x/core';
import { createHttpError, HttpError, HttpErrorMap } from '@dmr-x/utils';

vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-A', registerKeys: () => {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse: () => {}, learnLimitFromError: () => {} }),
  parseLimitFromError: () => undefined,
}));
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { probeAdapterHealth } from '../../apps/gateway/src/utils/provider-health-probe.js';

// No adapter/factory/retry/probe method mocks. These are conditional offline HTTP fixtures,
// not claims that a named upstream currently sends any particular auth response body.
const chat: UnifiedRequest = {
  modality: 'llm', model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
function observe<T>(pending: Promise<T>) {
  const result: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  const completion = pending.then(value => { result.settled = true; result.value = value; },
    error => { result.settled = true; result.error = error; });
  return { result, completion };
}
async function generic(poolSize = 1) {
  const adapter = new GenericOpenAIAdapter('fixture-v2');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-A' });
  adapter.setKeys(poolSize === 1 ? ['fixture-A'] : ['fixture-A', 'fixture-B']);
  return adapter;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected offline HTTP'); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('real HTTP factory validates parsed data without losing nominal status identity', () => {
  const nonObjects = ['null', '"fixture-private-payload"', '17', 'true', 'false', '[]'];
  for (const status of [401, 403, 429, 503, 418]) {
    it.each(nonObjects)(`HTTP ${status} body=%s: uses safe empty data and retains typed metadata`, body => {
      const response = new Response(body, { status, headers: { 'Content-Type': 'application/json', 'Retry-After': '2' } });
      const request = new Request('https://offline.invalid/factory');
      const error = createHttpError(status, { response, request, body });
      expect(error).toBeInstanceOf(HttpError);
      expect(error.constructor).toBe(HttpErrorMap[status] ?? HttpError);
      expect(error.statusCode).toBe(status);
      expect(error.rawResponse).toBe(response);
      expect(error.headers).toBe(response.headers);
      expect(error.headers.get('Retry-After')).toBe('2');
      expect(error.contentType).toBe('application/json');
      expect(error.data).toEqual({});
      expect(error.message).not.toContain('fixture-private-payload');
      expect(error.cause).toBeUndefined();
      // Existing raw body storage is unchanged; it must not newly become a message/cause.
      expect(error.body).toBe(body);
    });
  }
  it.each([401, 403, 429, 503, 418])('keeps existing structured JSON error data/message for HTTP %s', status => {
    const data = { error: { message: 'fixture structured message', code: 'fixture-code' }, detail: 'retained' };
    const body = JSON.stringify(data);
    const response = new Response(body, { status });
    const error = createHttpError(status, { response, request: new Request('https://offline.invalid/factory'), body });
    expect(error.constructor).toBe(HttpErrorMap[status] ?? HttpError);
    expect(error.data).toEqual(data);
    expect(error.message).toBe(data.error.message);
  });
});

describe('JSON null auth responses through actual generation and gateway health probes', () => {
  for (const status of [401, 403]) {
    for (const body of ['null', 'fixture denied', '{"error":{"message":"fixture denied"}}']) {
      it.each([1, 2])(`HTTP ${status} body=${body}, active pool=%s: preserves definitive-key versus inconclusive-pool policy`, async poolSize => {
        const adapter = await generic(poolSize);
        const seen: unknown[] = [];
        adapter.onAfterError((_context, response, error) => { seen.push(error); return { response, error }; });
        const transport = vi.fn(async (_request: Request) => new Response(body, { status }));
        vi.stubGlobal('fetch', transport);
        // Give an inherited mistaken ConnectionError retry enough time to finish on RED;
        // never race a too-short budget or leave an unobserved rejected promise.
        const capable = observe(adapter.checkGenerationCapability());
        await vi.advanceTimersByTimeAsync(1500);
        await capable.completion;
        expect(capable.result.error).toBeUndefined();
        expect(capable.result.value).toBe(false);
        expect(transport).toHaveBeenCalledTimes(1);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toBeInstanceOf(HttpError);
        expect(seen[0]).toMatchObject({ statusCode: status });
        transport.mockClear(); seen.length = 0;
        const health = observe(probeAdapterHealth(adapter, poolSize));
        await vi.advanceTimersByTimeAsync(1500);
        await health.completion;
        if (poolSize === 1) {
          expect(health.result.error).toBeUndefined();
          expect(health.result.value).toBe(false);
        } else {
          expect(health.result.error).toBeInstanceOf(Error);
          expect(String(health.result.error)).toContain('inconclusive');
          expect(health.result.value).toBeUndefined();
        }
        // Health checks do not enumerate sibling credentials, including in the null-body case.
        expect(transport).toHaveBeenCalledTimes(1);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toBeInstanceOf(HttpError);
        expect((transport.mock.calls[0]?.[0] as Request).url).toBe('https://offline.invalid/v1/chat/completions');
        await adapter.dispose();
      });
    }
  }
  it.each([404, 429, 503])('HTTP %s null remains UNKNOWN, not an authentication failure', async status => {
    const adapter = await generic();
    const seen: unknown[] = [];
    adapter.onAfterError((_context, response, error) => { seen.push(error); return { response, error }; });
    const transport = vi.fn(async () => new Response('null', { status }));
    vi.stubGlobal('fetch', transport);
    const health = observe(probeAdapterHealth(adapter, 1));
    await vi.advanceTimersByTimeAsync(1500);
    await health.completion;
    expect(health.result.error).toBeUndefined();
    expect(health.result.value).toBe(true);
    expect(transport).toHaveBeenCalledTimes(status === 503 ? 2 : 1);
    expect(seen).toHaveLength(status === 503 ? 2 : 1);
    for (const error of seen) expect(error).toBeInstanceOf(HttpError);
    await adapter.dispose();
  });
  it('successful generation response stays healthy', async () => {
    const adapter = await generic();
    const transport = vi.fn(async () => new Response('{"choices":[]}', { status: 200 }));
    vi.stubGlobal('fetch', transport);
    await expect(probeAdapterHealth(adapter, 1)).resolves.toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });
  it('a transport Error carrying statusCode=401 is still UNKNOWN, never nominal HTTP auth proof', async () => {
    const adapter = await generic();
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('fixture transport exception'), { statusCode: 401 }); }));
    await expect(probeAdapterHealth(adapter, 1)).resolves.toBe(true);
    await adapter.dispose();
  });
});

describe('real adapter retries retain the same typed failure object produced by the factory', () => {
  for (const body of ['null', '{"error":{"message":"fixture failure"}}']) {
    it.each([401, 403, 429, 503])(`HTTP %s body=${body}: retains status, retry count and final HttpError cause identity`, async status => {
      const adapter = await generic();
      const seen: unknown[] = [];
      adapter.onAfterError((_context, response, error) => { seen.push(error); return { response, error }; });
      const transport = vi.fn(async () => new Response(body, { status, headers: { 'Retry-After': '0' } }));
      vi.stubGlobal('fetch', transport);
      const execution = observe(adapter.execute(chat, { timeoutMs: 10000 }));
      await vi.advanceTimersByTimeAsync(1500);
      await execution.completion;
      expect(execution.result.error).toMatchObject({ providerId: 'fixture-v2', statusCode: status });
      const expectedAttempts = status === 503 ? 2 : 1;
      expect(transport).toHaveBeenCalledTimes(expectedAttempts);
      expect(seen).toHaveLength(expectedAttempts);
      for (const error of seen) expect(error).toBeInstanceOf(HttpError);
      expect(execution.result.error).toHaveProperty('cause', seen.at(-1));
      expect((execution.result.error as Error).cause).toBe(seen.at(-1));
      expect(getCredentialPoolFailure(execution.result.error)).toEqual({
        poolSize: 1, attemptedKeys: 1, statuses: [status], allKeysAttempted: true,
      });
      await adapter.dispose();
    });
  }
});
