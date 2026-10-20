import { expect, test } from 'bun:test';
import type { RoutingPlan, UnifiedRequest, UnifiedResponse } from '@dmr-x/core';
import { ProviderError, attachCredentialPoolFailure } from '@dmr-x/core';
import type { KeyRotationService } from '@dmr-x/quota';
import type { ProviderAdapter } from '../../services/adapters/src/adapter.interface.js';
import { AdapterRegistry } from '../../services/adapters/src/adapter-registry.js';
import { executeWithFallback, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';

type Path = 'primary' | 'same-provider' | 'sequential';
type Evidence = 'partial' | 'complete' | 'legacy';
const request: UnifiedRequest = {
  modality: 'llm', stream: false, messages: [{ role: 'user', content: 'OK' }],
  metadata: { costFilter: 'free' },
};

async function exercise(path: Path, status: number, evidence: Evidence): Promise<void> {
  const registry = new AdapterRegistry();
  const adapter = { providerId: 'pool' } as ProviderAdapter;
  registry.register(adapter);
  const binding = { providerId: 'pool', modelId: 'chat', adapterType: 'test', score: 1 };
  const plan: RoutingPlan = {
    primary: path === 'sequential' ? { ...binding, providerId: 'starter' } : binding,
    chain: path === 'sequential' ? [{ provider: binding, trigger: 'error', waitMs: 0 }] : [],
    timeoutMs: 1000, maxRetries: 0,
  };
  let recovered = false;
  let dispatches = 0;
  let requestDispatches = 0;
  const failures: string[] = [];
  const executor = {
    async execute(providerId: string): Promise<UnifiedResponse> {
      if (providerId === 'starter') throw new ProviderError('upstream failed', providerId, 503);
      if (!registry.get(providerId)) throw new Error('provider circuit breaker rejected dispatch');
      dispatches++;
      requestDispatches++;
      if (recovered) return {
        requestId: 'fixture', providerId, modelId: 'chat', modality: 'llm', latencyMs: 0,
        message: { role: 'assistant', content: 'OK' },
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
      if (path === 'same-provider' && requestDispatches === 1) {
        throw attachCredentialPoolFailure(new ProviderError('one key throttled', providerId, 429), 3, [429]);
      }
      const error = new ProviderError('fixture upstream failure', providerId, status);
      throw evidence === 'legacy' ? error : attachCredentialPoolFailure(
        error, 3, evidence === 'complete' ? [status, status, status] : [status],
      );
    },
  };
  const options = {
    globalTimeoutMs: 0,
    onFailure(providerId: string) { failures.push(providerId); registry.recordFailure(providerId); },
    onSuccess(providerId: string) { registry.recordSuccess(providerId); },
    keyRotationService: path === 'same-provider'
      ? { getNextKey: () => 'fixture-next-key' } as unknown as KeyRotationService : undefined,
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    resetModelErrorCache(); // Isolate breaker accumulation from the separate cooldown cache.
    requestDispatches = 0;
    await expect(executeWithFallback(plan, request, executor, options)).rejects.toBeInstanceOf(Error);
  }
  const credentialPartial = evidence === 'partial' && status !== 503;
  expect(registry.getCircuitBreakerState('pool')).toBe(credentialPartial ? 'closed' : 'open');
  expect(failures.filter(id => id === 'pool')).toHaveLength(credentialPartial ? 0 : 5);
  expect(dispatches).toBe(path === 'same-provider' ? 10 : 5);
  if (credentialPartial) {
    expect(registry.get('pool')).toBe(adapter);
    recovered = true;
    resetModelErrorCache();
    const response = await executeWithFallback(plan, request, executor, options);
    expect(response.providerId).toBe('pool');
    expect(dispatches).toBe(path === 'same-provider' ? 11 : 6);
    expect(registry.getCircuitBreakerState('pool')).toBe('closed');
  } else {
    expect(registry.get('pool')).toBeUndefined();
  }
  resetModelErrorCache();
}

for (const path of ['primary', 'same-provider', 'sequential'] as const) {
  for (const status of [401, 402, 403, 404, 429]) {
    test(`${path}: partial HTTP ${status} leaves untried credentials dispatchable`, () => exercise(path, status, 'partial'));
  }
  for (const evidence of ['legacy', 'complete'] as const) {
    test(`${path}: ${evidence} auth failures still open the provider breaker`, () => exercise(path, 401, evidence));
  }
  test(`${path}: partial metadata does not hide upstream 503 failures`, () => exercise(path, 503, 'partial'));
}
