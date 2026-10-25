import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCredentialPoolFailure, ProviderError } from '@dmr-x/core';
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

// Conditional offline fixtures, not evidence about any live provider.
// Do not sanitize raw body/data: only the message passed to Error is at issue.
const providerId = 'fixture-nested-message';
const chat: UnifiedRequest = {
  modality: 'llm', stream: false, model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], metadata: {},
};
const defaults: Record<number, string> = {
  401: 'Unauthorized: Authentication required or invalid credentials',
  403: 'Forbidden: Insufficient permissions for this resource',
  429: 'Too Many Requests: Rate limit exceeded',
  503: 'Service Unavailable: Service temporarily unavailable',
  418: 'HTTP Error 418',
};
const poison = { toString: null };
const bodyFor = (message: unknown) => JSON.stringify({ error: { message, code: 'fixture-code' }, detail: 'retained' });
function observe<T>(pending: Promise<T>) {
  const result: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  const completion = pending.then(value => { result.settled = true; result.value = value; },
    error => { result.settled = true; result.error = error; });
  return { result, completion };
}
async function generic(poolSize = 1) {
  const adapter = new GenericOpenAIAdapter(providerId);
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-A' });
  adapter.setKeys(poolSize === 1 ? ['fixture-A'] : ['fixture-A', 'fixture-B']);
  return adapter;
}
function checkHttp(error: unknown, status: number, response: Response, body: string, transportResponse: Response = response) {
  expect(error).toBeInstanceOf(HttpError);
  const http = error as HttpError;
  expect(http.constructor).toBe(HttpErrorMap[status] ?? HttpError);
  expect(http.statusCode).toBe(status);
  expect(http.rawResponse).toBe(response);
  expect(http.headers).toBe(response.headers);
  expect(response.status).toBe(transportResponse.status);
  expect([...response.headers]).toEqual([...transportResponse.headers]);
  expect(http.headers.get('Retry-After')).toBe('0');
  expect(http.headers.get('X-Fixture-Identity')).toBe('retained');
  expect(http.contentType).toBe('application/json');
  expect(http.body).toBe(body);
  expect(http.data).toEqual(JSON.parse(body));
  expect(http.cause).toBeUndefined();
  return http;
}
function checkSafeMessage(error: HttpError, status: number) {
  // Either the existing fixed status-specific default or a safe generic status
  // message is acceptable. Coercing arbitrary JSON into display text is not.
  expect([defaults[status], `HTTP Error ${status}`]).toContain(error.message);
  expect(error.message).not.toContain('fixture-private-message');
}
function httpResponse(body: string, status: number) {
  return new Response(body, { status, headers: {
    'Content-Type': 'application/json', 'Retry-After': '0', 'X-Fixture-Identity': 'retained',
  } });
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

const malformed = [
  { id: 'F01', status: 401, message: poison },
  { id: 'F02', status: 403, message: poison },
  { id: 'F03', status: 429, message: poison },
  { id: 'F04', status: 503, message: poison },
  { id: 'F05', status: 418, message: poison },
  { id: 'F06', status: 401, message: { detail: 'fixture-private-message' } },
  { id: 'F07', status: 403, message: [] },
  { id: 'F08', status: 429, message: ['fixture-private-message'] },
  { id: 'F09', status: 503, message: 17 },
  { id: 'F10', status: 418, message: true },
];
const controls = [
  { id: 'C01', status: 401, message: 'fixture valid message', expected: 'fixture valid message' },
  { id: 'C02', status: 403, message: '  ', expected: '  ' },
  { id: 'C03', status: 429, message: '0', expected: '0' },
  { id: 'C04', status: 503, message: 'fixture ✓\nretained', expected: 'fixture ✓\nretained' },
  { id: 'C05', status: 418, message: 'fixture fallback message', expected: 'fixture fallback message' },
  { id: 'C06', status: 401, message: false, expected: defaults[401] },
  { id: 'C07', status: 403, message: null, expected: defaults[403] },
  { id: 'C08', status: 429, message: 0, expected: defaults[429] },
  { id: 'C09', status: 503, message: '', expected: defaults[503] },
  { id: 'C10', status: 418, message: '', expected: defaults[418] },
];
describe('nested HTTP message: actual exported factory, no missing proposed helper', () => {
  it.each(malformed)('$id HTTP $status: keeps identity and raw data without non-string coercion', fixture => {
    const body = bodyFor(fixture.message);
    const response = httpResponse(body, fixture.status);
    const error = createHttpError(fixture.status, {
      response, request: new Request('https://offline.invalid/factory'), body,
    });
    checkSafeMessage(checkHttp(error, fixture.status, response, body), fixture.status);
  });
  it.each(controls)('$id HTTP $status: preserves string or existing falsy default exactly', fixture => {
    const body = bodyFor(fixture.message);
    const response = httpResponse(body, fixture.status);
    const error = createHttpError(fixture.status, {
      response, request: new Request('https://offline.invalid/factory'), body,
    });
    expect(checkHttp(error, fixture.status, response, body).message).toBe(fixture.expected);
  });
});

const authCases = [
  { id: 'H01', status: 401, poolSize: 1, message: poison },
  { id: 'H02', status: 401, poolSize: 2, message: poison },
  { id: 'H03', status: 403, poolSize: 1, message: poison },
  { id: 'H04', status: 403, poolSize: 2, message: poison },
  { id: 'H05', status: 401, poolSize: 1, message: 'fixture denied' },
  { id: 'H06', status: 401, poolSize: 2, message: 'fixture denied' },
  { id: 'H07', status: 403, poolSize: 1, message: 'fixture denied' },
  { id: 'H08', status: 403, poolSize: 2, message: 'fixture denied' },
];
describe('actual Generic generation and gateway health keep nominal auth proof', () => {
  it.each(authCases)('$id HTTP $status, pool $poolSize: one key probe cannot ban sibling credentials', async fixture => {
    const adapter = await generic(fixture.poolSize);
    const body = bodyFor(fixture.message);
    const responses: Response[] = [];
    const seen: unknown[] = [];
    const hookResponses: Response[] = [];
    adapter.onAfterError((_context, response, error) => {
      if (!(response instanceof Response)) throw new Error('Expected actual HTTP response at error hook');
      hookResponses.push(response); seen.push(error); return { response, error };
    });
    const transport = vi.fn(async (_request: Request) => {
      const response = httpResponse(body, fixture.status); responses.push(response); return response;
    });
    vi.stubGlobal('fetch', transport);
    const capability = observe(adapter.checkGenerationCapability());
    let health: ReturnType<typeof observe<boolean>> | undefined;
    try {
      // Actual retry cap is two attempts, 800ms + <=25% jitter. This covers RED's
      // mistaken connection retry without shortening a deadline or raising a timeout.
      await vi.advanceTimersByTimeAsync(1500);
      await capability.completion;
      const capabilitySeen = [...seen];
      const capabilityResponses = [...responses];
      const capabilityHookResponses = [...hookResponses];
      const capabilityCalls = transport.mock.calls.length;
      transport.mockClear(); seen.length = 0; responses.length = 0; hookResponses.length = 0;
      health = observe(probeAdapterHealth(adapter, fixture.poolSize));
      await vi.advanceTimersByTimeAsync(1500);
      await health.completion;
      // Exercise both real entry points before any expected RED assertion.
      expect(capability.result.error).toBeUndefined();
      expect(capability.result.value).toBe(false);
      expect(capabilityCalls).toBe(1);
      expect(capabilitySeen).toHaveLength(1);
      checkHttp(capabilitySeen[0], fixture.status, capabilityHookResponses[0], body, capabilityResponses[0]);
      if (fixture.poolSize === 1) {
        expect(health.result.error).toBeUndefined();
        expect(health.result.value).toBe(false);
      } else {
        expect(health.result.error).toBeInstanceOf(Error);
        expect((health.result.error as Error).message).toBe('Provider health probe inconclusive');
        expect(health.result.value).toBeUndefined();
      }
      expect(transport).toHaveBeenCalledTimes(1);
      expect(seen).toHaveLength(1);
      checkHttp(seen[0], fixture.status, hookResponses[0], body, responses[0]);
      const request = transport.mock.calls[0][0];
      expect(request.url).toBe('https://offline.invalid/v1/chat/completions');
      expect(request.headers.get('Authorization')).toBe('Bearer fixture-A');
      expect(vi.getTimerCount()).toBe(0);
    } finally { await capability.completion; if (health) await health.completion; await adapter.dispose(); }
  });
  it.each([
    { id: 'N01', status: 429 }, { id: 'N02', status: 503 },
  ])('$id HTTP $status poison: remains UNKNOWN but retains real HTTP identity and retry policy', async fixture => {
    const adapter = await generic();
    const body = bodyFor(poison);
    const responses: Response[] = [];
    const seen: unknown[] = [];
    const hookResponses: Response[] = [];
    adapter.onAfterError((_context, response, error) => {
      if (!(response instanceof Response)) throw new Error('Expected actual HTTP response at error hook');
      hookResponses.push(response); seen.push(error); return { response, error };
    });
    const transport = vi.fn(async () => { const response = httpResponse(body, fixture.status); responses.push(response); return response; });
    vi.stubGlobal('fetch', transport);
    const health = observe(probeAdapterHealth(adapter, 1));
    try {
      await vi.advanceTimersByTimeAsync(1500);
      await health.completion;
      expect(health.result.error).toBeUndefined();
      expect(health.result.value).toBe(true);
      const attempts = fixture.status === 503 ? 2 : 1;
      expect(transport).toHaveBeenCalledTimes(attempts);
      expect(seen).toHaveLength(attempts);
      seen.forEach((error, index) => checkSafeMessage(checkHttp(error, fixture.status, hookResponses[index], body, responses[index]), fixture.status));
      expect(vi.getTimerCount()).toBe(0);
    } finally { await health.completion; await adapter.dispose(); }
  });
  it.each([
    { id: 'T01', status: 401 }, { id: 'T02', status: 403 },
  ])('$id transport Error carrying $status is UNKNOWN even for a multi-key pool', async fixture => {
    const adapter = await generic(2);
    const seen: unknown[] = [];
    const hookResponses: Response[] = [];
    adapter.onAfterError((_context, response, error) => {
      if (!(response instanceof Response)) throw new Error('Expected actual HTTP response at error hook');
      hookResponses.push(response); seen.push(error); return { response, error };
    });
    const lookalike = Object.assign(new Error('fixture transport exception'), { statusCode: fixture.status });
    const transport = vi.fn(async () => { throw lookalike; });
    vi.stubGlobal('fetch', transport);
    const health = observe(probeAdapterHealth(adapter, 2));
    try {
      await vi.advanceTimersByTimeAsync(1500);
      await health.completion;
      expect(lookalike).not.toBeInstanceOf(HttpError);
      expect(health.result.error).toBeUndefined();
      expect(health.result.value).toBe(true);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await health.completion; await adapter.dispose(); }
  });
});

const retryCases = [
  { id: 'R01', status: 401, message: poison },
  { id: 'R02', status: 403, message: poison },
  { id: 'R03', status: 429, message: poison },
  { id: 'R04', status: 503, message: poison },
  { id: 'R05', status: 401, message: 'fixture failure' },
  { id: 'R06', status: 403, message: 'fixture failure' },
  { id: 'R07', status: 429, message: 'fixture failure' },
  { id: 'R08', status: 503, message: 'fixture failure' },
];
describe('actual Generic retry restoration and final ProviderError cause identity', () => {
  it.each(retryCases)('$id HTTP $status: exact final hook error becomes cause; no invented connection retry', async fixture => {
    const adapter = await generic();
    const caller = new AbortController();
    const body = bodyFor(fixture.message);
    const responses: Response[] = [];
    const seen: unknown[] = [];
    const hookResponses: Response[] = [];
    adapter.onAfterError((_context, response, error) => {
      if (!(response instanceof Response)) throw new Error('Expected actual HTTP response at error hook');
      hookResponses.push(response); seen.push(error); return { response, error };
    });
    const transport = vi.fn(async () => { const response = httpResponse(body, fixture.status); responses.push(response); return response; });
    vi.stubGlobal('fetch', transport);
    const execution = observe(adapter.execute(chat, { timeoutMs: 10000, signal: caller.signal }));
    try {
      await vi.advanceTimersByTimeAsync(1500);
      await execution.completion;
      const attempts = fixture.status === 503 ? 2 : 1;
      expect(transport).toHaveBeenCalledTimes(attempts);
      expect(seen).toHaveLength(attempts);
      seen.forEach((error, index) => {
        const http = checkHttp(error, fixture.status, hookResponses[index], body, responses[index]);
        if (typeof fixture.message === 'string') expect(http.message).toBe(fixture.message);
        else checkSafeMessage(http, fixture.status);
      });
      expect(execution.result.value).toBeUndefined();
      expect(execution.result.error).toBeInstanceOf(ProviderError);
      expect(execution.result.error).toMatchObject({ providerId, statusCode: fixture.status, isRetryable: fixture.status === 503 });
      expect((execution.result.error as Error).cause).toBe(seen.at(-1));
      expect((execution.result.error as ProviderError).headers?.['retry-after']).toBe('0');
      expect(getCredentialPoolFailure(execution.result.error)).toEqual({
        poolSize: 1, attemptedKeys: 1, statuses: [fixture.status], allKeysAttempted: true,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally { caller.abort(); await execution.completion; await adapter.dispose(); }
  });
});
