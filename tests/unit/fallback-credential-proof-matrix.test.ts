import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderError } from '../../packages/core/src/types/errors.js';
import type { UnifiedResponse } from '../../packages/core/src/types/response.js';
import { attachCredentialPoolFailure } from '../../packages/core/src/credential-pool-failure.js';
import { executeWithFallback, isModelOnErrorCooldown, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';

const request = { modality: 'llm', messages: [{ role: 'user', content: 'OK' }] } as any;
const step = (providerId: string, modelId: string, waitMs = 0) => ({
  provider: { providerId, modelId, adapterType: 'test', score: 1 }, trigger: 'error', waitMs,
});
const plan = (primaryId: string, chain: any[]) => ({
  primary: { providerId: primaryId, modelId: 'failed', adapterType: 'test', score: 1 },
  chain, timeoutMs: 5_000, maxRetries: 0,
}) as any;
const limits = () => ({
  checkLimit: vi.fn().mockReturnValue({ allowed: true }),
  recordUsage: vi.fn().mockResolvedValue(undefined),
  addPenalty: vi.fn(), recordRateLimitHit: vi.fn(), setCooldown: vi.fn(),
  setPaymentRequiredCooldown: vi.fn(), setModelForbiddenCooldown: vi.fn(),
  acquireConcurrencySlot: vi.fn(), releaseConcurrencySlot: vi.fn(),
}) as any;

const proofs: {
  name: string; status: number; poolSize?: number; statuses?: number[];
  scope: 'none' | 'model' | 'provider'; payment: boolean;
}[] = [
  { name: 'complete payment [402,402]', status: 402, poolSize: 2, statuses: [402, 402], scope: 'provider', payment: true },
  { name: 'partial payment [402] in a three-key pool', status: 402, poolSize: 3, statuses: [402], scope: 'none', payment: false },
  { name: 'payment without pool proof', status: 402, scope: 'model', payment: true },
  { name: 'complete auth [401,401]', status: 401, poolSize: 2, statuses: [401, 401], scope: 'provider', payment: false },
  { name: 'complete mixed [401,402] ending in payment', status: 402, poolSize: 2, statuses: [401, 402], scope: 'provider', payment: true },
  { name: 'complete mixed [402,401] ending in auth', status: 401, poolSize: 2, statuses: [402, 401], scope: 'provider', payment: false },
  { name: 'complete [429,402] is not all auth/payment', status: 402, poolSize: 2, statuses: [429, 402], scope: 'model', payment: true },
];

beforeEach(() => resetModelErrorCache());

for (const mode of ['primary', 'sequential', 'parallel'] as const) {
  for (const withLimits of [false, true]) {
    describe(`${mode} credential proof matrix ${withLimits ? 'with' : 'without'} RateLimitService`, () => {
      it.each(proofs)('$name retains cooldown and payment scope', async ({ status, poolSize, statuses, scope, payment }) => {
        const rls = limits();
        const failure = new ProviderError(status === 402 ? 'Payment required' : 'Unauthorized', 'quota-provider', status);
        if (poolSize !== undefined && statuses !== undefined) {
          attachCredentialPoolFailure(failure, poolSize, statuses);
        }
        let releaseFailure!: () => void;
        const failureGate = new Promise<void>(resolve => { releaseFailure = resolve; });
        const executor = { execute: vi.fn(async (providerId: string, modelId: string): Promise<UnifiedResponse> => {
          if (providerId === 'quota-provider') {
            await failureGate;
            throw failure;
          }
          if (providerId === 'primary' || providerId === 'other-probe') {
            throw new ProviderError('upstream error', providerId, 500);
          }
          if (providerId === 'healthy') {
            return {
              modality: 'llm', requestId: 'proof-matrix', providerId, modelId,
              message: { role: 'assistant', content: 'OK' }, usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
            };
          }
          throw new Error('Unexpected dispatch');
        }) };
        const chain = mode === 'primary' ? [] : mode === 'sequential'
          ? [step('quota-provider', 'failed')]
          : [step('quota-provider', 'failed'), step('other-probe', 'failed'), step('healthy', 'working', 1)];
        expect(chain.filter(candidate => candidate.waitMs === 0)).toHaveLength(mode === 'parallel' ? 2 : mode === 'sequential' ? 1 : 0);
        const outcome = executeWithFallback(
          plan(mode === 'primary' ? 'quota-provider' : 'primary', chain), request, executor,
          { freeOnly: true, globalTimeoutMs: 0, ...(withLimits ? { rateLimitService: rls } : {}) },
        ).then(result => ({ result, error: undefined }), error => ({ result: undefined, error }));

        try {
          if (mode === 'parallel') {
            // The second probe must dispatch while the first is still held open.
            await vi.waitFor(() => {
              expect(executor.execute.mock.calls.map(([providerId, modelId]) => [providerId, modelId])).toEqual([
                ['primary', 'failed'], ['quota-provider', 'failed'], ['other-probe', 'failed'],
              ]);
            });
          }
        } finally {
          releaseFailure();
        }
        const settled = await outcome;
        const expectedDispatches = mode === 'primary' ? [['quota-provider', 'failed']]
          : mode === 'sequential' ? [['primary', 'failed'], ['quota-provider', 'failed']]
          : [
            ['primary', 'failed'], ['quota-provider', 'failed'], ['other-probe', 'failed'],
            // Partial evidence deliberately leaves the failed model retryable in the serial tail.
            ...(scope === 'none' ? [['quota-provider', 'failed']] : []), ['healthy', 'working'],
          ];
        expect(executor.execute).toHaveBeenCalledTimes(expectedDispatches.length);
        expect(executor.execute.mock.calls.map(([providerId, modelId]) => [providerId, modelId])).toEqual(expectedDispatches);
        if (mode === 'parallel') {
          expect(settled.error).toBeUndefined();
          expect(settled.result?.providerId).toBe('healthy');
          expect(settled.result?.fallback?.attempts).toBe(expectedDispatches.length);
        } else {
          expect(settled.result).toBeUndefined();
          expect(settled.error).toBeInstanceOf(Error);
        }
        expect(isModelOnErrorCooldown('quota-provider', 'failed')).toBe(scope !== 'none');
        expect(isModelOnErrorCooldown('quota-provider', 'sibling')).toBe(scope === 'provider');
        expect(isModelOnErrorCooldown('untouched-provider', 'sibling')).toBe(false);
        expect(isModelOnErrorCooldown('healthy', 'working')).toBe(false);
        expect(rls.setPaymentRequiredCooldown.mock.calls).toEqual(withLimits && payment ? [['quota-provider', 'failed']] : []);
        expect(rls.addPenalty).not.toHaveBeenCalled();
        expect(rls.recordRateLimitHit).not.toHaveBeenCalled();
        expect(rls.setModelForbiddenCooldown).not.toHaveBeenCalled();
        expect(rls.setCooldown).not.toHaveBeenCalled();
      });
    });
  }
}
