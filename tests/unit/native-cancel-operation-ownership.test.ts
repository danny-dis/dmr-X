import { afterEach, expect, it, vi } from 'vitest';
import { ProviderError } from '@dmr-x/core';
import { executeWithFallback, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';

const request = (signal: AbortSignal) => ({ modality: 'llm' as const, stream: false, signal, metadata: {}, messages: [{ role: 'user' as const, content: 'owned fixture' }] });
const plan = (chain: any[] = []) => ({ primary: { providerId: 'p', modelId: 'one' }, chain, timeoutMs: 30 }) as any;
const step = (providerId: string, waitMs = 0) => ({ provider: { providerId, modelId: providerId }, trigger: 'error', waitMs });
const answer = (providerId: string) => ({ modality: 'llm' as const, requestId: 'fixture', providerId, modelId: providerId, latencyMs: 0, message: { role: 'assistant' as const, content: 'known answer' }, usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
const fail = () => new ProviderError('synthetic primary failure', 'p', 500, false);
const terminal = () => { const error = new ProviderError('safe terminal validation', 'a', 422, false); Object.assign(error.details!, { requestValidation: true }); return error; };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetModelErrorCache(); });

it.each([{ budget: 30, cancel: true }, { budget: 30, cancel: false }, { budget: 0, cancel: true }])('abandons unstarted primary quota with listener/timer conservation: %j', async ({ budget, cancel }) => {
  vi.useFakeTimers(); resetModelErrorCache(); const owner = new AbortController();
  const add = vi.spyOn(AbortSignal.prototype, 'addEventListener'); const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
  let release!: () => void, returned = false, calls = 0;
  const quota = new Promise<void>(r => { release = r; });
  const task = executeWithFallback(plan(), request(owner.signal), { execute: async () => { calls++; return answer('p'); } },
    { globalTimeoutMs: budget, tenantId: 'fixture', quotaService: { checkQuota: () => quota } as any }).catch(e => e).finally(() => { returned = true; });
  await vi.advanceTimersByTimeAsync(0);
  if (cancel) owner.abort(new DOMException('owned cancel', 'AbortError'));
  await vi.advanceTimersByTimeAsync(40);
  expect(returned).toBe(true); expect(calls).toBe(0); expect(vi.getTimerCount()).toBe(0);
  expect(remove.mock.calls.filter(c => c[0] === 'abort').length).toBe(add.mock.calls.filter(c => c[0] === 'abort').length);
  const result = await task; expect(result.name).toBe(cancel ? 'AbortError' : 'FallbackDeadlineExceededError');
  release(); await vi.advanceTimersByTimeAsync(0); expect(calls).toBe(0);
});

it.each([true, false])('disposes owned explicit delay on cancel=%s without waiting its 60000ms', async cancel => {
  vi.useFakeTimers(); resetModelErrorCache(); const owner = new AbortController(); const calls: string[] = []; let returned = false;
  const task = executeWithFallback(plan([step('a', 60000)]), request(owner.signal), { execute: async p => { calls.push(p); throw fail(); } }, { globalTimeoutMs: 30 }).catch(e => e).finally(() => { returned = true; });
  await vi.advanceTimersByTimeAsync(0); if (cancel) owner.abort(new DOMException('owned cancel', 'AbortError'));
  await vi.advanceTimersByTimeAsync(40); expect(returned).toBe(true); expect(calls).toEqual(['p']); expect(vi.getTimerCount()).toBe(0); await task;
});

it.each(['parallel', 'sequential'] as const)('late %s quota resolution cannot dispatch after cancellation', async lane => {
  vi.useFakeTimers(); resetModelErrorCache(); const owner = new AbortController(); const calls: string[] = []; let release!: () => void, returned = false;
  const quota = new Promise<void>(r => { release = r; });
  const task = executeWithFallback(plan(lane === 'parallel' ? [step('a'), step('b')] : [step('a')]), request(owner.signal), { execute: async p => { calls.push(p); throw fail(); } },
    { globalTimeoutMs: 0, tenantId: 'fixture', quotaService: { checkQuota: (_t: string, p: string) => p === 'p' ? Promise.resolve() : quota } as any }).catch(e => e).finally(() => { returned = true; });
  await vi.advanceTimersByTimeAsync(0); owner.abort(new DOMException('owned cancel', 'AbortError')); await vi.advanceTimersByTimeAsync(0);
  expect(returned).toBe(true); expect(calls).toEqual(['p']); expect(vi.getTimerCount()).toBe(0);
  release(); await vi.advanceTimersByTimeAsync(0); expect(calls).toEqual(['p']); await task;
});

it.each(['success', 'terminal', 'cancel', 'deadline'] as const)('parallel %s joins started cleanup but not an undispatched never-quota sibling', async mode => {
  vi.useFakeTimers(); resetModelErrorCache(); const owner = new AbortController(); const req = request(owner.signal);
  let open!: () => void, cleanup = false, returned = false, winnerSignal: AbortSignal | undefined;
  const gate = new Promise<void>(r => { open = r; }); const calls: string[] = [];
  const validation = terminal(); const success = vi.fn();
  const rls = { checkLimit: () => ({ allowed: true }), acquireConcurrencySlot: vi.fn(), releaseConcurrencySlot: vi.fn(), recordUsage: vi.fn(async () => {}) };
  const task = executeWithFallback(plan([step('a'), step('b'), step('never')]), req, { execute: async (p, _m, r) => {
    expect(r.metadata).toBe(req.metadata); calls.push(p); if (p === 'p') throw fail();
    if (p === 'a') {
      winnerSignal = r.signal;
      if (mode === 'success' || mode === 'terminal') { await new Promise(resolve => setTimeout(resolve, 2)); if (mode === 'terminal') throw validation; return answer(p); }
    }
    try { await new Promise<void>(resolve => { if (r.signal!.aborted) resolve(); else r.signal!.addEventListener('abort', () => resolve(), { once: true }); }); throw r.signal!.reason; }
    finally { if (p === 'b') { cleanup = true; await gate; } }
  } }, { globalTimeoutMs: 30, onSuccess: success, rateLimitService: rls as any, tenantId: 'fixture', quotaService: {
    checkQuota: (_t: string, p: string) => p === 'never' ? new Promise(() => {}) : Promise.resolve(), recordUsage: async () => {}, recordProviderBudgetUsage: async () => {},
  } as any }).catch(e => e).finally(() => { returned = true; });
  try {
    await vi.advanceTimersByTimeAsync(3); if (mode === 'cancel') owner.abort(new DOMException('owned cancel', 'AbortError'));
    if (mode === 'deadline') await vi.advanceTimersByTimeAsync(30); else await vi.advanceTimersByTimeAsync(0);
    expect(cleanup).toBe(true); expect(returned).toBe(false); expect(calls).toEqual(['p', 'a', 'b']);
    expect(rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'b')).toHaveLength(0);
    open(); await vi.advanceTimersByTimeAsync(0); const result = await task;
    if (mode === 'success') { expect(result.message.content).toBe('known answer'); expect(winnerSignal!.aborted).toBe(false); expect(success).toHaveBeenCalledWith('a'); }
    else if (mode === 'terminal') expect(result).toBe(validation);
    else expect(result.name).toBe(mode === 'cancel' ? 'AbortError' : 'FallbackDeadlineExceededError');
    expect(owner.signal.aborted).toBe(mode === 'cancel'); expect(vi.getTimerCount()).toBe(0);
    expect(rls.releaseConcurrencySlot.mock.calls).toEqual(rls.acquireConcurrencySlot.mock.calls);
  } finally { open(); await vi.advanceTimersByTimeAsync(40); await task; }
});
