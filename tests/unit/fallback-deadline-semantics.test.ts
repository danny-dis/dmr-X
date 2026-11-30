import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError, ProviderUnavailableError, type RoutingPlan, type UnifiedRequest } from '@dmr-x/core';
import { executeWithFallback, executeWithHedging, executeWithMultiBindingFallback, resetHedgeState, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';
import { AgentRuntimeService } from '../../services/agent-runtime/src/agent-runtime.js';
import { registerSecurity } from '../../apps/gateway/src/security-headers.js';

const request: UnifiedRequest = { modality: 'llm', model: 'auto', stream: false, metadata: { costFilter: 'free' }, messages: [{ role: 'user', content: 'fixture' }] };
const binding = (providerId: string) => ({ providerId, modelId: 'fixture', adapterType: 'openai', score: 1 });
const plan: RoutingPlan = { primary: binding('primary'), chain: [], timeoutMs: 1000, maxRetries: 1 };

beforeEach(() => { resetModelErrorCache(); resetHedgeState(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('fallback deadlines are not provider quota reset hints', () => {
  it('surfaces a terminal deadline code without suggesting a quota backoff', async () => {
    const failure = executeWithFallback(plan, request, { execute: async () => new Promise<never>(() => {}) }, { globalTimeoutMs: 25 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(25);
    const error = await failure;
    expect(error.code).toBe('FALLBACK_DEADLINE_EXCEEDED');
    expect(error.statusCode).toBe(504);
    expect(error.isRetryable).toBe(false);
    expect(error).not.toBeInstanceOf(ProviderUnavailableError);
    expect(error.details).toMatchObject({ timeoutMs: 25, providersTried: ['primary'] });
    expect(new AgentRuntimeService().classifyProviderError(error).retryable).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([['47', 47], [undefined, 5]] as const)('keeps exhaustion backoff in seconds (Retry-After=%s)', async (header, seconds) => {
    const error = await executeWithFallback(plan, request, { execute: async () => {
      throw new ProviderError('rate limited', 'primary', 429, true, header ? { 'retry-after': header } : undefined);
    } }).catch(error => error);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.retryAfter).toBe(seconds);
  });

  it('cleans a scheduled fallback wait when the caller deadline wins', async () => {
    const execute = vi.fn(async () => { throw new ProviderError('content policy blocked', 'primary', 400); });
    const pending = executeWithFallback({ ...plan, chain: [{ provider: binding('fallback'), trigger: 'error', waitMs: 1000 }] }, request, { execute }, { globalTimeoutMs: 25 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(25);
    expect((await pending).code).toBe('FALLBACK_DEADLINE_EXCEEDED');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves the known reset when every cached candidate is cooling down', async () => {
    const execute = vi.fn(async () => { throw new ProviderError('rate limited', 'fixture', 429, true, { 'retry-after': '47' }); });
    const two: RoutingPlan = { ...plan, chain: [{ provider: binding('fallback'), trigger: 'error', waitMs: 0 }] };
    await executeWithFallback(two, request, { execute }).catch(error => error);
    const error = await executeWithFallback(two, request, { execute }).catch(error => error);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.retryAfter).toBe(47);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('cleans a hedge delay when the caller deadline wins', async () => {
    vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1000');
    const execute = vi.fn(async () => new Promise<never>(() => {}));
    const pending = executeWithHedging({ ...plan, chain: [{ provider: binding('fallback'), trigger: 'error', waitMs: 0 }] }, request, { execute }, { globalTimeoutMs: 25 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(25);
    expect((await pending).code).toBe('FALLBACK_DEADLINE_EXCEEDED');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not reset the budget by trying a second binding after a deadline', async () => {
    const execute = vi.fn(async () => new Promise<never>(() => {}));
    const pending = executeWithMultiBindingFallback(plan, request, { execute }, {
      primary: { providerId: 'primary', modelId: 'fixture', priority: 0 }, fallbacks: [{ providerId: 'other', modelId: 'fixture', priority: 1 }], crossBindingFailover: true,
    }, { globalTimeoutMs: 25 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(25);
    expect((await pending).code).toBe('FALLBACK_DEADLINE_EXCEEDED');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not emit Retry-After for a gateway deadline response', async () => {
    const failure = executeWithFallback(plan, request, { execute: async () => new Promise<never>(() => {}) }, { globalTimeoutMs: 25 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(25);
    const error = await failure;
    vi.useRealTimers();
    const app = Fastify({ logger: false });
    try {
      registerSecurity(app);
      app.get('/fixture', async () => { throw error; });
      const response = await app.inject('/fixture');
      expect(response.statusCode).toBe(504);
      expect(response.headers['retry-after']).toBeUndefined();
    } finally { await app.close(); }
  });
});
