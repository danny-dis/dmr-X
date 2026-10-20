import * as fallback from '../../services/router/src/fallback/fallback-executor.js';
import { beforeEach, expect, test } from 'bun:test';
import { ProviderError, attachCredentialPoolFailure } from '../../packages/core/dist/index.js';
import {
  executeWithFallback, isModelOnErrorCooldown, resetModelErrorCache,
} from '../../services/router/src/fallback/fallback-executor.js';

beforeEach(resetModelErrorCache);

const request = { modality: 'llm', messages: [{ role: 'user', content: 'OK' }] } as any;
const plan = {
  primary: { providerId: 'lab-a', modelId: 'chat-a', adapterType: 'test', score: 1 },
  chain: [{ provider: { providerId: 'lab-b', modelId: 'chat-b', adapterType: 'test', score: 0.9 }, trigger: 'error', waitMs: 0 }],
  timeoutMs: 1000, maxRetries: 0,
} as any;

for (const status of [401, 402, 429]) {
  test(`HTTP ${status} on one account cannot cool untried credentials`, async () => {
    const penalties: string[] = [];
    const rls = {
      checkLimit: () => ({ allowed: true }),
      recordUsage: async () => {},
      isOnCooldown: () => false,
      acquireConcurrencySlot() {}, releaseConcurrencySlot() {},
      addPenalty: () => { penalties.push('penalty'); },
      recordRateLimitHit: () => { penalties.push('rate-limit'); },
      setPaymentRequiredCooldown: () => { penalties.push('payment'); },
      setModelForbiddenCooldown: () => { penalties.push('forbidden'); },
      setCooldown: () => { penalties.push('cooldown'); },
    };
    const executor = {
      async execute(providerId: string) {
        if (providerId === 'lab-a') {
          throw attachCredentialPoolFailure(new ProviderError('one account rejected', 'lab-a', status), 3, [status]);
        }
        return {
          requestId: 'fixture', providerId, modelId: 'chat-b', modality: 'llm',
          message: { role: 'assistant', content: 'OK' },
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        } as any;
      },
    };
    const response = await executeWithFallback(plan, request, executor, { rateLimitService: rls as any });
    expect(response.providerId).toBe('lab-b');
    expect(isModelOnErrorCooldown('lab-a', 'different-model')).toBe(false);
    expect(isModelOnErrorCooldown('lab-a', 'chat-a')).toBe(false);
    expect(penalties).toEqual([]);
  });
}


test('provider-local recovery preserves unrelated provider failures', async () => {
  const reset = (fallback as any).resetProviderErrorCache;
  expect(typeof reset).toBe('function');
  const executor = {
    async execute(providerId: string) {
      if (providerId !== 'lab-b') {
        throw attachCredentialPoolFailure(new ProviderError('all accounts rejected', providerId, 401), 2, [401, 401]);
      }
      return { requestId: 'fixture', providerId, modelId: 'chat-b', modality: 'llm',
        message: { role: 'assistant', content: 'OK' },
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } as any;
    },
  };
  await executeWithFallback(plan, request, executor);
  await executeWithFallback({ ...plan, primary: { ...plan.primary, providerId: 'lab-c' } }, request, executor);
  expect(isModelOnErrorCooldown('lab-a', 'other')).toBe(true);
  expect(isModelOnErrorCooldown('lab-c', 'other')).toBe(true);
  reset('lab-a');
  expect(isModelOnErrorCooldown('lab-a', 'other')).toBe(false);
  expect(isModelOnErrorCooldown('lab-c', 'other')).toBe(true);
});
