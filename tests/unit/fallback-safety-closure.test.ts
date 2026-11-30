import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { ProviderError } from '@dmr-x/core';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { validationRecoveryCategory, summarizeValidationIssues } from '../../services/adapters/src/validation-diagnostics.js';
import { executeWithFallback, executeWithHedging, resetHedgeState, resetModelErrorCache, isModelOnErrorCooldown } from '../../services/router/src/fallback/fallback-executor.js';

const request: any = { modality: 'llm', model: 'fixture', stream: false, metadata: { costFilter: 'free' }, messages: [{ role: 'user', content: 'synthetic' }] };
const binding = (providerId: string) => ({ providerId, modelId: 'fixture', adapterType: 'openai', score: 1 });
const plan = () => ({ primary: binding('p'), chain: [{ provider: binding('h'), trigger: 'error' as const, waitMs: 0 }], timeoutMs: 1000, maxRetries: 1 });
const good = (): any => ({ modality: 'llm', message: { role: 'assistant', content: 'ok' } });
const capacity = () => ({ loc: ['body', 'max_tokens'], type: 'less_than_equal', input: 'private-input', msg: 'private-message' });
const schema = () => ({ loc: ['body', 'messages'], type: 'list_type' });
const terminal = () => { const e = new ProviderError('safe validation', 'p', 422, false); Object.assign(e.details!, { requestValidation: true }); return e; };

beforeEach(() => {
  vi.useFakeTimers(); resetHedgeState(); resetModelErrorCache();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External network prohibited'));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function adapterError(data: unknown) {
  vi.mocked(fetch).mockResolvedValue(Response.json(data, { status: 422, headers: { 'x-private': 'private-header' } }));
  const adapter = new GenericOpenAIAdapter('p'); await adapter.initialize({ baseUrl: 'https://synthetic.invalid/v1' });
  try { return await adapter.execute(request).catch(e => e); } finally { await adapter.dispose(); }
}

it.each([
  ['sixth structural issue', [...Array.from({ length: 5 }, capacity), schema()]],
  ['missing loc', [capacity(), { type: 'string_type', input: 'private-input' }]],
  ['null issue', [capacity(), null]],
  ['array issue', [capacity(), []]],
  ['unknown field', [capacity(), { loc: ['body', 'private-field'], type: 'enum' }]],
  ['unknown code', [capacity(), { loc: ['body', 'model'], type: 'private-code' }]],
  ['missing type', [capacity(), { loc: ['body', 'model'] }]],
  ['empty loc', [capacity(), { loc: [], type: 'enum' }]],
  ['over eight segments', [capacity(), { loc: ['body', 'model', 'body', 'model', 'body', 'model', 'body', 'model', 'private-tail'], type: 'enum' }]],
  ['six capacity issues conservatively terminal', Array.from({ length: 6 }, capacity)],
  ['mixed within display limit', [capacity(), schema()]],
] as const)('S1: %s cannot authorize replay from incomplete evidence', async (_name, detail) => {
  const error = await adapterError({ detail, error: { message: 'private-echo' } }); const calls: string[] = [];
  const result = await executeWithFallback(plan(), request, { execute: async p => { calls.push(p); if (p === 'p') throw error; return good(); } }).catch(e => e);
  expect(calls).toEqual(['p']); expect(result).toBe(error); expect(error.details.requestValidation).toBe(true);
  expect(error.details.fallbackCategory).toBeUndefined(); expect(error.details.validationIssues.length).toBeLessThanOrEqual(5);
  expect(error.headers).toBeUndefined(); expect(error.cause).toBeUndefined(); expect(inspect(error, { depth: 20 })).not.toContain('private-');
  expect(isModelOnErrorCooldown('p', 'fixture')).toBe(false); expect(vi.getTimerCount()).toBe(0);
});
it.each([{}, { detail: [] }, { detail: 'private-detail' }, { detail: [null] }, { detail: [{ type: 'private-code' }] }])('S1: wholly malformed 422 data stays private and terminal (%j)', async data => {
  const error = await adapterError({ ...data, error: { message: 'private-echo' } });
  expect(error.details.requestValidation).toBe(true); expect(error.details.fallbackCategory).toBeUndefined();
  expect(error.headers).toBeUndefined(); expect(error.cause).toBeUndefined(); expect(inspect(error, { depth: 20 })).not.toContain('private-');
});
it.each(['max_tokens', 'temperature'] as const)('S1 control: complete known %s constraint retains recovery', async field => {
  const detail = [{ ...capacity(), loc: ['body', field] }]; const error = await adapterError({ detail }); const calls: string[] = [];
  const result = await executeWithFallback(plan(), request, { execute: async (p, _m, r) => { calls.push(p); expect(r.metadata?.costFilter).toBe('free'); if (p === 'p') throw error; return good(); } });
  expect(result.message?.content).toBe('ok'); expect(calls).toEqual(['p', 'h']); expect(error.details.requestValidation).toBe(false);
  expect(error.details.fallbackCategory).toBe(field === 'max_tokens' ? 'context_window' : 'provider_constraint');
});
it('S1 helper accepts raw evidence, never a display summary or caller-supplied completeness flag', () => {
  const raw = { detail: [capacity()] };
  expect(validationRecoveryCategory(raw as any)).toBe('context_window');
  expect(validationRecoveryCategory(summarizeValidationIssues(raw))).toBeUndefined();
  expect(validationRecoveryCategory({ issues: summarizeValidationIssues(raw), complete: true } as any)).toBeUndefined();
});
it('S1: issue and path scans stay bounded without reading discarded tails', () => {
  const data = { detail: Array.from({ length: 100 }, capacity) };
  Object.defineProperty(data.detail, 5, { get() { throw new Error('unbounded issue scan'); } });
  expect(validationRecoveryCategory(data as any)).toBeUndefined();
  expect(summarizeValidationIssues(data)).toHaveLength(5);
  const loc = ['body', 'model', ...Array(7).fill('body')];
  Object.defineProperty(loc, 8, { get() { throw new Error('unbounded path scan'); } });
  expect(validationRecoveryCategory({ detail: [{ loc, type: 'enum' }] } as any)).toBeUndefined();
  expect(summarizeValidationIssues({ detail: [{ loc, type: 'enum' }] })[0].path.length).toBeLessThan(100);
});

it.each(['terminal', 'success'] as const)('S2: quota released only after primary %s response cannot enter hedge executor', async mode => {
  vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1'); const failure = terminal(); const calls: string[] = []; const admissions: string[] = [];
  let releaseQuota!: () => void; const gate = new Promise<void>(resolve => { releaseQuota = resolve; });
  const rls = { checkLimit: () => ({ allowed: true }), acquireConcurrencySlot: vi.fn(), releaseConcurrencySlot: vi.fn(), recordUsage: async () => {} };
  const quotaService = { checkQuota: async (_t: string, p: string) => { admissions.push(p); if (p === 'h') await gate; }, recordUsage: async () => {}, recordProviderBudgetUsage: async () => {} };
  const pending = executeWithHedging(plan(), request, { execute: async p => { calls.push(p); if (p === 'p') { await new Promise(r => setTimeout(r, 3)); if (mode === 'terminal') throw failure; } return good(); } }, { globalTimeoutMs: 30, tenantId: 'fixture', quotaService: quotaService as any, rateLimitService: rls as any }).catch(e => e);
  await vi.advanceTimersByTimeAsync(3); const result = await pending;
  expect(admissions).toEqual(['p', 'h']); expect(calls).toEqual(['p']);
  if (mode === 'terminal') expect(result).toBe(failure); else expect(result.message?.content).toBe('ok');
  releaseQuota(); await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual(['p']); expect(vi.getTimerCount()).toBe(0); expect(isModelOnErrorCooldown('h', 'fixture')).toBe(false);
  const acquired = rls.acquireConcurrencySlot.mock.calls.filter(c => c[0] === 'h'); const released = rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'h');
  expect(acquired).toHaveLength(1); expect(released).toEqual(acquired);
});
it('S2: primary settlement releases pending quota slot/timer even if quota never settles', async () => {
  vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1'); const failure = terminal(); const calls: string[] = [];
  const rls = { checkLimit: () => ({ allowed: true }), acquireConcurrencySlot: vi.fn(), releaseConcurrencySlot: vi.fn() };
  const result = executeWithHedging(plan(), request, { execute: async p => { calls.push(p); await new Promise(r => setTimeout(r, 3)); throw failure; } }, { tenantId: 'fixture', globalTimeoutMs: 30, rateLimitService: rls as any, quotaService: { checkQuota: async (_t: string, p: string) => { if (p === 'h') await new Promise(() => {}); } } as any }).catch(e => e);
  await vi.advanceTimersByTimeAsync(3); expect(await result).toBe(failure); expect(calls).toEqual(['p']); expect(vi.getTimerCount()).toBe(0);
  expect(rls.releaseConcurrencySlot.mock.calls.filter(c => c[0] === 'h')).toHaveLength(1);
});
it.each([0, 30])('S2: late quota rejection stays observed with globalTimeoutMs=%s', async budget => {
  vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1'); const failure = terminal(); const calls: string[] = []; const unhandled: unknown[] = [];
  let rejectQuota!: (e: Error) => void; const gate = new Promise<void>((_r, reject) => { rejectQuota = reject; });
  const observe = (error: unknown) => { unhandled.push(error); }; process.on('unhandledRejection', observe);
  try {
    const pending = executeWithHedging(plan(), request, { execute: async p => { calls.push(p); await new Promise(r => setTimeout(r, 3)); throw failure; } }, { tenantId: 'fixture', globalTimeoutMs: budget, quotaService: { checkQuota: async (_t: string, p: string) => { if (p === 'h') await gate; } } as any }).catch(e => e);
    await vi.advanceTimersByTimeAsync(3); expect(await pending).toBe(failure); expect(vi.getTimerCount()).toBe(0);
    rejectQuota(new Error('late synthetic quota rejection')); await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['p']); expect(unhandled).toEqual([]); expect(vi.getTimerCount()).toBe(0);
  } finally { process.off('unhandledRejection', observe); }
});
it('S2 control: nonterminal primary failure still enters the full sequential fallback chain', async () => {
  vi.stubEnv('DMRX_HEDGE_DELAY_MS', '20'); const calls: string[] = [];
  const result = await executeWithHedging(plan(), request, { execute: async p => { calls.push(p); if (p === 'p') throw new ProviderError('synthetic upstream failure', 'p', 500); return good(); } });
  expect(result.message?.content).toBe('ok'); expect(calls).toEqual(['p', 'h']); expect(vi.getTimerCount()).toBe(0);
});
it('S1 control: exactly five complete bounds remain eligible; summaries cap numeric paths and metadata', async () => {
  const error = await adapterError({ detail: Array.from({ length: 5 }, capacity) });
  expect(error.details.requestValidation).toBe(false); expect(error.details.validationIssues).toHaveLength(5);
  const raw = { detail: [{ loc: ['body', 'messages', 1_000_000, 'content', 'body', 'messages', 1_000_000, 'content', 'private-tail'], type: 'private-code', input: 'private-input', ctx: { field: 'private-field' } }] };
  expect(summarizeValidationIssues(raw)).toEqual([{ path: 'body.messages[1000000].content.body.messages[1000000].content', code: 'validation_error' }]);
  expect(validationRecoveryCategory(raw)).toBeUndefined();
});
it('S2: fast success cancels owned hedge delay rather than leaving a pending timer', async () => {
  vi.stubEnv('DMRX_HEDGE_DELAY_MS', '20'); const calls: string[] = [];
  const result = await executeWithHedging(plan(), request, { execute: async p => { calls.push(p); return good(); } }, { globalTimeoutMs: 30 });
  expect(result.message?.content).toBe('ok'); expect(calls).toEqual(['p']); expect(vi.getTimerCount()).toBe(0);
});
