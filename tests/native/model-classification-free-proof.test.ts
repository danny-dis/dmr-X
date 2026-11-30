import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

const verificationCache = new Map<string, string>();
let activeModels: string[] | undefined;
const classificationWrites: unknown[][] = [];
mock.module('@dmr-x/db', () => ({
  getDb: () => {
    if (!activeModels) throw new Error('This pricing-proof fixture must not access a database');
    return { prepare(sql: string) {
      if (sql.includes('SELECT model_id FROM model_profiles')) return { all: () => activeModels!.map(model_id => ({ model_id })) };
      if (sql.includes('INSERT INTO model_classifications')) return { run: (...args: unknown[]) => { classificationWrites.push(args); } };
      throw new Error('Unexpected fixture SQL');
    } };
  },
  createNamespacedCache: () => ({
    get: (key: string) => verificationCache.get(key),
    set: (key: string, value: string) => verificationCache.set(key, value),
  }),
}));
mock.module('@dmr-x/utils', () => ({ logger: { warn() {}, info() {}, debug() {} } }));
const models = [
  { id: 'known-paid', inputCostPer1M: 1, outputCostPer1M: 2 },
  { id: 'known-zero', inputCostPer1M: 0, outputCostPer1M: 0 },
  { id: 'unknown-price' },
  { id: 'limited', pricingTier: 'free_with_limits', freeTier: { monthlyTokenBudget: 0 }, inputCostPer1M: 1, outputCostPer1M: 2 },
  { id: 'subscription', subscriptionOnly: true, inputCostPer1M: 0, outputCostPer1M: 0 },
  { id: 'unreachable' },
  { id: 'http-error' },
];
mock.module('../../services/registry/src/provider-catalog.js', () => ({
  PROVIDER_CATALOG: [{
    id: 'pricing-proof-fixture', baseUrl: 'http://pricing-proof.invalid/v1',
    envKey: 'DMRX_SYNTHETIC_PRICING_PROOF_ONLY', authMethod: 'none',
    models,
  }, {
    id: 'authenticated-fixture', baseUrl: 'http://authenticated-fixture.invalid/v1',
    envKey: 'DMRX_SYNTHETIC_AUTHENTICATED_PROOF_ONLY', authMethod: 'bearer', models,
  }],
}));

const { classifyPricingTier, verifyModelFree, batchVerifyFree } = await import('../../services/registry/src/model-classification.ts');
const originalFetch = globalThis.fetch;
beforeEach(() => {
  verificationCache.clear();
  classificationWrites.length = 0;
  activeModels = undefined;
  globalThis.fetch = mock(async () => { throw new Error('Unexpected network access: all probes must be mocked'); }) as typeof fetch;
});
afterEach(() => { mock.restore(); globalThis.fetch = originalFetch; });

describe('free-model classification requires evidence rather than absence of payment errors', () => {
  test('missing input and output prices do not prove a free model', () => {
    const model = { id: 'unknown-price' } as Parameters<typeof classifyPricingTier>[0];
    expect(classifyPricingTier(model)).not.toBe('free');
    expect(classifyPricingTier(model)).not.toBe('free_with_limits');
  });

  test('one missing price does not become zero', () => {
    const model = { id: 'partial-price', inputCostPer1M: 0 } as Parameters<typeof classifyPricingTier>[0];
    expect(classifyPricingTier(model)).not.toBe('free');
    expect(classifyPricingTier(model)).not.toBe('free_with_limits');
  });

  test.each([
    ['known zero', { inputCostPer1M: 0, outputCostPer1M: 0 }, 'free'],
    ['known input charge', { inputCostPer1M: 1, outputCostPer1M: 0 }, 'paid'],
    ['known output charge', { inputCostPer1M: 0, outputCostPer1M: 2 }, 'paid'],
    ['partial known charge', { inputCostPer1M: 1 }, 'paid'],
    ['invalid negative', { inputCostPer1M: -1, outputCostPer1M: 0 }, 'unknown'],
    ['invalid NaN', { inputCostPer1M: Number.NaN, outputCostPer1M: 0 }, 'unknown'],
    ['invalid infinite', { inputCostPer1M: 0, outputCostPer1M: Number.POSITIVE_INFINITY }, 'unknown'],
    ['subscription precedence', { subscriptionOnly: true, inputCostPer1M: 0, outputCostPer1M: 0 }, 'subscription_only'],
    ['explicit limited free tier', { freeTier: { monthlyTokenBudget: 0 }, inputCostPer1M: 1, outputCostPer1M: 2 }, 'free_with_limits'],
  ])('%s retains its pricing meaning', (_name, metadata, expected) => {
    const model = { id: 'classification-control', ...metadata } as Parameters<typeof classifyPricingTier>[0];
    expect(classifyPricingTier(model)).toBe(expected);
  });

  for (const status of [401, 404, 429, 500, 200]) {
    test(`HTTP ${status} does not prove a known-paid model is free`, async () => {
      let calls = 0;
      globalThis.fetch = mock(async () => {
        calls++;
        return new Response(JSON.stringify(status === 200 ? { choices: [{ message: { content: 'fixture' } }] } : { error: 'synthetic upstream error' }), {
          status, headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;
      const result = await verifyModelFree('pricing-proof-fixture', 'known-paid');
      // A safe verifier may reject known-paid metadata before any probe.
      expect(calls).toBeLessThanOrEqual(1);
      expect([0, status]).toContain(result.responseStatus);
      expect(result.isActuallyFree).toBe(false);
    });
  }
});

describe('reachability is not credential entitlement', () => {
  test.each([
    ['known-zero', 'free'],
    ['unknown-price', 'unknown'],
    ['limited', 'free_with_limits'],
    ['runtime-model-not-in-catalog', 'unknown'],
  ])('successful %s metadata remains explicitly unverified with truthful pricing', async (model, tier) => {
    globalThis.fetch = mock(async () => new Response('{"id":"fixture"}', { status: 200 })) as typeof fetch;
    const result = await verifyModelFree('pricing-proof-fixture', model);
    expect(result.isActuallyFree).toBe(false);
    expect(result.verificationStatus).toBe('unverified');
    expect(result.reason).toMatch(/entitlement|billing/i);
    expect(result.pricingTier).toBe(tier);
    expect(result.availability).toBe('available');
    expect(result.responseStatus).toBe(200);
    expect(result.verifiedAt).toBeInstanceOf(Date);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test.each([401, 402, 403, 404, 429, 500])('HTTP %s for unknown pricing is neither free nor paid proof', async status => {
    globalThis.fetch = mock(async () => new Response('untrusted error body', { status })) as typeof fetch;
    const result = await verifyModelFree('pricing-proof-fixture', 'unknown-price');
    expect(result.isActuallyFree).toBe(false);
    expect(result.pricingTier).toBe('unknown');
    expect(result.availability).toBe('unavailable');
    expect(result.verificationStatus).toBe('unverified');
    expect(result.responseStatus).toBe(status);
    expect(result.error).toBeTruthy();
  });

  test('known paid and subscription models are rejected without generating a billable probe', async () => {
    for (const modelId of ['known-paid', 'subscription']) {
      const result = await verifyModelFree('pricing-proof-fixture', modelId);
      expect(result.isActuallyFree).toBe(false);
      expect(result.verificationStatus).toBe('unverified');
      expect(result.availability).toBe('unknown');
      expect(result.responseStatus).toBe(0);
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('availability uses model metadata, never a potentially billable completion', async () => {
    const fetchProbe = mock(async () => new Response('{}'));
    globalThis.fetch = fetchProbe as typeof fetch;
    await verifyModelFree('authenticated-fixture', 'runtime/model', 'fixture-account-A', 'http://override.invalid/v1/');
    const [url, options] = fetchProbe.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://override.invalid/v1/models/runtime%2Fmodel');
    expect(options.method).toBe('GET');
    expect(options.body).toBeUndefined();
    expect(options.headers).toMatchObject({ Authorization: 'Bearer fixture-account-A' });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.redirect).toBe('error');
  });

  test('legacy provider/model-only positive cache entries cannot bypass authority checks', async () => {
    verificationCache.set('verified:pricing-proof-fixture:known-zero', JSON.stringify({
      providerId: 'pricing-proof-fixture', modelId: 'known-zero', isActuallyFree: true, responseStatus: 200,
    }));
    globalThis.fetch = mock(async () => new Response('denied', { status: 401 })) as typeof fetch;
    const result = await verifyModelFree('pricing-proof-fixture', 'known-zero');
    expect(result.isActuallyFree).toBe(false);
    expect(result.availability).toBe('unavailable');
    expect(result.responseStatus).toBe(401);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(verificationCache.size).toBe(1);
  });

  test('a legacy positive cannot bypass the missing-key check', async () => {
    verificationCache.set('verified:authenticated-fixture:known-zero', JSON.stringify({ isActuallyFree: true, responseStatus: 200 }));
    const result = await verifyModelFree('authenticated-fixture', 'known-zero');
    expect(result.isActuallyFree).toBe(false);
    expect(result.error).toMatch(/API key/i);
    expect(result.availability).toBe('unknown');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('endpoint and credential authorities get independent probes, never cached free proof', async () => {
    const authorities = [
      ['http://one.invalid/v1', 'fixture-account-A', 200],
      ['http://two.invalid/v1', 'fixture-account-A', 404],
      ['http://one.invalid/v1', 'fixture-account-B', 401],
    ] as const;
    const requests: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = mock(async (url: string | URL | Request, options?: RequestInit) => {
      requests.push({ url: String(url), authorization: new Headers(options?.headers).get('Authorization') });
      return new Response('{}', { status: authorities[requests.length - 1][2] });
    }) as typeof fetch;
    for (const [endpoint, key, status] of authorities) {
      const result = await verifyModelFree('authenticated-fixture', 'known-zero', key, endpoint);
      expect(result.isActuallyFree).toBe(false);
      expect(result.responseStatus).toBe(status);
      expect(result.availability).toBe(status === 200 ? 'available' : 'unavailable');
    }
    expect(requests).toEqual(authorities.map(([endpoint, key]) => ({ url: `${endpoint}/models/known-zero`, authorization: `Bearer ${key}` })));
    expect(verificationCache.size).toBe(0);
  });

  test.each([200, 429])('HTTP %s response body is cancelled and its deadline timer cleared', async status => {
    const cancel = mock(() => {});
    const body = new ReadableStream({ cancel });
    const setTimer = spyOn(globalThis, 'setTimeout');
    const clearTimer = spyOn(globalThis, 'clearTimeout');
    globalThis.fetch = mock(async () => new Response(body, { status })) as typeof fetch;
    await verifyModelFree('pricing-proof-fixture', 'unknown-price');
    expect(cancel).toHaveBeenCalledTimes(1);
    const index = setTimer.mock.calls.findIndex(args => args[1] === 5000);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(clearTimer).toHaveBeenCalledWith(setTimer.mock.results[index].value);
  });

  test('network rejection clears the timer, preserves unknown pricing and does not echo transport secrets', async () => {
    const setTimer = spyOn(globalThis, 'setTimeout');
    const clearTimer = spyOn(globalThis, 'clearTimeout');
    globalThis.fetch = mock(async () => { throw new Error('fixture-sensitive-transport-details'); }) as typeof fetch;
    const result = await verifyModelFree('pricing-proof-fixture', 'unknown-price');
    expect(result.isActuallyFree).toBe(false);
    expect(result.availability).toBe('unknown');
    expect(result.pricingTier).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain('fixture-sensitive-transport-details');
    const index = setTimer.mock.calls.findIndex(args => args[1] === 5000);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(clearTimer).toHaveBeenCalledWith(setTimer.mock.results[index].value);
  });

  test('the retained five-second deadline aborts a pending metadata request', async () => {
    let signal: AbortSignal | undefined;
    globalThis.fetch = mock((_url: unknown, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = options?.signal ?? undefined;
      signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })) as typeof fetch;
    const result = await verifyModelFree('pricing-proof-fixture', 'unknown-price');
    expect(signal?.aborted).toBe(true);
    expect(result.responseStatus).toBe(0);
    expect(result.availability).toBe('unknown');
    expect(result.isActuallyFree).toBe(false);
    expect(result.error).toMatch(/timed out/i);
  });

  test('body cancellation rejection cannot turn an HTTP failure into free proof', async () => {
    globalThis.fetch = mock(async () => new Response(new ReadableStream({ cancel() { throw new Error('cleanup failed'); } }), { status: 500 })) as typeof fetch;
    const result = await verifyModelFree('pricing-proof-fixture', 'unknown-price');
    expect(result.isActuallyFree).toBe(false);
    expect(result.responseStatus).toBe(500);
    expect(result.availability).toBe('unavailable');
  });

  test('batch partitions paid, errors and unverified without inventing prices or persisting probe proof', async () => {
    activeModels = ['unknown-price', 'limited', 'known-zero', 'known-paid', 'subscription', 'unreachable', 'http-error'];
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      if (String(url).endsWith('/unreachable')) throw new Error('synthetic network failure');
      return new Response('{}', { status: String(url).endsWith('/http-error') ? 429 : 200 });
    }) as typeof fetch;
    const result = await batchVerifyFree('pricing-proof-fixture', 2);
    expect(result.totalModels).toBe(7);
    expect(result.freeCount).toBe(0);
    expect(result.paidCount).toBe(2);
    expect(result.errorCount).toBe(2);
    expect(result.unverifiedCount).toBe(3);
    expect(result.freeCount + result.paidCount + result.errorCount + result.unverifiedCount).toBe(result.totalModels);
    expect(result.models.map(row => row.modelId)).toEqual(activeModels);
    expect(result.models.find(row => row.modelId === 'unknown-price')).toMatchObject({ isFree: false, pricingTier: 'unknown', availability: 'available', verificationStatus: 'unverified' });
    expect(result.models.find(row => row.modelId === 'limited')).toMatchObject({ isFree: false, pricingTier: 'free_with_limits', verificationStatus: 'unverified' });
    expect(classificationWrites).toEqual([]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(5);
  });
});
