import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { executeWithHedging, resetHedgeState, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';
import { ProviderError } from '@dmr-x/core';
import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); vi.unstubAllEnvs(); });
it('keeps the hedged native request owned until BOTH physically aborted attempts finish cleanup', async () => {
  vi.stubEnv('DMRX_HEDGE_DELAY_MS', '10');
  let entered!: () => void, cleanupEntered!: () => void, finishCleanup!: () => void;
  const bothEntered = new Promise<void>(r => { entered = r; });
  const secondCleanup = new Promise<void>(r => { cleanupEntered = r; });
  const cleanupGate = new Promise<void>(r => { finishCleanup = r; });
  let calls = 0, closes = 0, returns = false;
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    calls++; res.once('close', () => { closes++; });
    if (calls === 2) entered();
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  cleanup = async () => { finishCleanup(); upstream.closeAllConnections(); await new Promise<void>(r => upstream.close(() => r())); };
  const adapter = new CohereAdapter();
  await adapter.initialize({ baseUrl: `http://127.0.0.1:${(upstream.address() as any).port}`, apiKey: 'synthetic-owned-fixture' });
  const selected = createGatewayAdapterExecutor(() => adapter);
  const controller = new AbortController();
  const task = executeWithHedging({
    primary: { providerId: 'fixture-primary', modelId: 'one' },
    chain: [{ provider: { providerId: 'fixture-second', modelId: 'two' }, trigger: 'error' }], timeoutMs: 5000,
  } as any, { modality: 'llm', model: 'one', stream: false, signal: controller.signal, metadata: {},
    messages: [{ role: 'user', content: 'owned hedge cancellation fixture' }] }, {
    execute: async (provider, model, request) => {
      try { return await selected.execute(provider, model, request); }
      finally { if (model === 'two') { cleanupEntered(); await cleanupGate; } }
    },
  }, { globalTimeoutMs: 5000 }).catch(error => error).finally(() => { returns = true; });
  await bothEntered; controller.abort(new DOMException('Owned cancel', 'AbortError'));
  await secondCleanup;
  try {
    await new Promise(r => setTimeout(r, 60));
    expect(closes).toBe(2);
    expect(returns).toBe(false);
  } finally { finishCleanup(); await task; }
  expect(calls).toBe(2);
});

it.each(['success', 'terminal'] as const)('reconciled S2: signal-owned primary %s frees pending quota without a late hedge', async mode => {
  vi.useFakeTimers(); vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1');
  const owner = new AbortController(); const calls: string[] = [];
  let release!: () => void; const quota = new Promise<void>(r => { release = r; });
  const rls = { checkLimit: () => ({ allowed: true }), acquireConcurrencySlot: vi.fn(), releaseConcurrencySlot: vi.fn(), recordUsage: async () => {} };
  const failure = new ProviderError('safe terminal validation', 'p', 422, false);
  Object.assign(failure.details!, { requestValidation: true });
  try {
    resetHedgeState(); resetModelErrorCache();
    const pending = executeWithHedging({ primary: { providerId: 'p', modelId: 'one' }, chain: [{ provider: { providerId: 'h', modelId: 'two' }, trigger: 'error' }], timeoutMs: 30 } as any,
      { modality: 'llm', stream: false, signal: owner.signal, metadata: {}, messages: [{ role: 'user', content: 'fixture' }] },
      { execute: async p => { calls.push(p); await new Promise(r => setTimeout(r, 3)); if (mode === 'terminal') throw failure; return { modality: 'llm', requestId: 'fixture', providerId: p, modelId: 'one', latencyMs: 3, message: { role: 'assistant', content: 'known answer' } }; } },
      { globalTimeoutMs: 30, tenantId: 'fixture', rateLimitService: rls as any, quotaService: { checkQuota: async (_t: string, p: string) => { if (p === 'h') await quota; } } as any }).catch(e => e);
    await vi.advanceTimersByTimeAsync(3); const result = await pending;
    if (mode === 'terminal') expect(result).toBe(failure); else expect(result.message.content).toBe('known answer');
    expect(calls).toEqual(['p']); expect(owner.signal.aborted).toBe(false); expect(vi.getTimerCount()).toBe(0);
    expect(rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'h')).toEqual(rls.acquireConcurrencySlot.mock.calls.filter(c => c[0] === 'h'));
    release(); await vi.advanceTimersByTimeAsync(0); expect(calls).toEqual(['p']); expect(vi.getTimerCount()).toBe(0);
  } finally { release(); vi.useRealTimers(); }
});

it('reconciled S2: cancel frees unstarted quota admission but still awaits a started primary cleanup', async () => {
  vi.useFakeTimers(); vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1'); resetHedgeState(); resetModelErrorCache();
  const owner = new AbortController(); let finish!: () => void; let cleanupEntered = false, returned = false;
  const gate = new Promise<void>(r => { finish = r; }); const calls: string[] = [];
  const rls = { checkLimit: () => ({ allowed: true }), acquireConcurrencySlot: vi.fn(), releaseConcurrencySlot: vi.fn() };
  const pending = executeWithHedging({ primary: { providerId: 'p', modelId: 'one' }, chain: [{ provider: { providerId: 'h', modelId: 'two' }, trigger: 'error' }], timeoutMs: 30 } as any,
    { modality: 'llm', stream: false, signal: owner.signal, metadata: {}, messages: [{ role: 'user', content: 'fixture' }] },
    { execute: async (p, _m, request) => { calls.push(p); await new Promise<void>(r => request.signal!.addEventListener('abort', () => r(), { once: true })); cleanupEntered = true; await gate; throw request.signal!.reason; } },
    { globalTimeoutMs: 30, tenantId: 'fixture', rateLimitService: rls as any, quotaService: { checkQuota: async (_t: string, p: string) => { if (p === 'h') await new Promise(() => {}); } } as any }).catch(e => e).finally(() => { returned = true; });
  try {
    await vi.advanceTimersByTimeAsync(1); owner.abort(new DOMException('owned cancel', 'AbortError')); await vi.advanceTimersByTimeAsync(0);
    expect(cleanupEntered).toBe(true); expect(returned).toBe(false); expect(calls).toEqual(['p']);
    expect(rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'h')).toHaveLength(1);
    expect(rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'p')).toHaveLength(0);
    finish(); expect((await pending).name).toBe('AbortError'); expect(vi.getTimerCount()).toBe(0);
    expect(rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'p')).toHaveLength(1);
  } finally { finish(); await pending; vi.useRealTimers(); }
});
