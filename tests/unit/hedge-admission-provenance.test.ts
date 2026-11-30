import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RoutingPlan, UnifiedRequest, UnifiedResponse } from '@dmr-x/core';

// ALL executable production imports are delayed until owned DB environment is set.
let database: typeof import('@dmr-x/db');
let core: typeof import('@dmr-x/core');
let fallback: typeof import('../../services/router/src/fallback/fallback-executor.js');
let accounting: typeof import('../../services/router/src/inference-accounting.js');
let quotaModule: typeof import('../../services/quota/src/quota.service.js');
let rateModule: typeof import('../../services/quota/src/rate-limit.service.js');
let trackerModule: typeof import('../../services/quota/src/rate-limit-tracker.js');
let capacity: typeof import('../../services/quota/src/capacity-manager.js');
let vectors: typeof import('../../services/quota/src/quota-vector.js');
let dimensions: typeof import('../../services/quota/src/quota-dimensions.js');
let observations: typeof import('../../services/quota/src/quota-observation-state.js');
let db: ReturnType<typeof import('@dmr-x/db').getDb>;
let directory: string;
let owner: string;
let ownsDb = false;
const priorEnv = new Map<string, string | undefined>();
const envKeys = ['DMRX_DATA_DIR', 'DMRX_DB_PATH', 'DMRX_ENCRYPTION_KEY', 'DMRX_HEDGE_DELAY_MS', 'DMRX_HEDGE_MAX_PER_MIN'];
const fetchGuard = vi.fn(() => { throw new Error('hedge fixture forbids network fetch'); });
const uid = (label: string) => `hedge-admission-${label}-${randomUUID()}`;
const request: UnifiedRequest = {
  modality: 'llm', model: 'auto', stream: false, max_tokens: 4, metadata: {},
  messages: [{ role: 'user', content: 'offline admission provenance' }],
};
const binding = (providerId: string) => ({ providerId, modelId: `${providerId}-model`, adapterType: 'openai', score: 1 });
const route = (primary: string, hedge: string): RoutingPlan => ({
  primary: binding(primary), chain: [{ provider: binding(hedge), trigger: 'error', waitMs: 0 }],
  timeoutMs: 30_000, maxRetries: 1,
});
function response(providerId: string, modelId = binding(providerId).modelId): UnifiedResponse {
  return { modality: 'llm', providerId, modelId, requestId: uid('response'), latencyMs: 1,
    message: { role: 'assistant', content: 'offline usable output' },
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
// Attach BOTH handlers synchronously at creation, before advancing any clock.
function observed<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown; at?: number } = { settled: false };
  const done = promise.then(value => { Object.assign(state, { settled: true, value, at: Date.now() }); },
    error => { Object.assign(state, { settled: true, error, at: Date.now() }); });
  return { state, done };
}
async function semantic(predicate: () => boolean, label: string) {
  // Bounded microtask drain, NOT sleep and NOT an application timeout extension.
  for (let n = 0; n < 250 && !predicate(); n++) await Promise.resolve();
  expect(predicate(), label).toBe(true);
}
function tenant(label: string) {
  const id = uid(label);
  db.prepare('INSERT INTO tenants (id,name) VALUES (?,?)').run(id, id);
  return id;
}
function provider(label: string, priced = true) {
  const id = uid(label);
  db.prepare('INSERT INTO providers (id,name,adapter_type) VALUES (?,?,?)').run(id, id, 'openai');
  if (priced) price(id);
  return id;
}
function price(id: string) {
  db.prepare(`INSERT INTO model_profiles
    (id,provider_id,model_id,modality,input_cost_per_1k,output_cost_per_1k,max_output_tokens)
    VALUES (?,?,?,'llm',0,0,4)`).run(uid('profile'), id, binding(id).modelId);
}
function usageRows(tenantId: string, providerId: string) {
  return db.prepare('SELECT total_tokens, request_id FROM usage_records WHERE tenant_id=? AND provider_id=?')
    .all(tenantId, providerId) as Array<{ total_tokens: number; request_id: string }>;
}
let quota: InstanceType<typeof import('../../services/quota/src/quota.service.js').QuotaService>;
let rls: InstanceType<typeof import('../../services/quota/src/rate-limit.service.js').RateLimitService>;
let usage: ReturnType<typeof vi.spyOn>;
let budget: ReturnType<typeof vi.spyOn>;
let penalty: ReturnType<typeof vi.spyOn>;
let payment: ReturnType<typeof vi.spyOn>;
let forbidden: ReturnType<typeof vi.spyOn>;
let hit: ReturnType<typeof vi.spyOn>;
let observeQuotaCheck: InstanceType<typeof import('../../services/quota/src/quota.service.js').QuotaService>['checkQuota'];
let checks: Array<{ tenant: string; provider: string; at: number; status: 'entered' | 'admitted' | 'rejected'; error?: unknown }>;
let drain: Array<() => void>;
let operations: Array<ReturnType<typeof observed<UnifiedResponse>>>;
function start(promise: Promise<UnifiedResponse>) {
  const result = observed(promise); operations.push(result); return result;
}
function options(tenantId: string) {
  return { globalTimeoutMs: 100, tenantId, quotaService: quota, rateLimitService: rls, requestId: uid('request') };
}
function noPenalties() {
  expect(penalty).not.toHaveBeenCalled(); expect(payment).not.toHaveBeenCalled();
  expect(forbidden).not.toHaveBeenCalled(); expect(hit).not.toHaveBeenCalled();
}
function ready(id: string, model = binding(id).modelId) {
  return !fallback.isModelOnErrorCooldown(id, model);
}
function delayedPrimary(id: string, dispatched: string[]) {
  return { execute: async (providerId: string, modelId: string) => {
    dispatched.push(providerId);
    if (providerId === id) await new Promise<void>(resolve => setTimeout(resolve, 20));
    return response(providerId, modelId);
  } };
}

beforeAll(async () => {
  for (const key of envKeys) priorEnv.set(key, process.env[key]);
  const scratch = process.env.TMPDIR;
  if (!scratch) throw new Error('TMPDIR must name the owner-approved Hermes scratch directory');
  const scratchRoot = realpathSync(scratch);
  directory = mkdtempSync(join(scratchRoot, 'dmrx-hedge-admission-'));
  owner = uid('owned-db'); writeFileSync(join(directory, '.fixture-owner'), owner);
  process.env.DMRX_DATA_DIR = directory;
  delete process.env.DMRX_DB_PATH; delete process.env.DMRX_ENCRYPTION_KEY;
  vi.stubGlobal('fetch', fetchGuard);
  // Refuse a reused worker's DB rather than close or mutate somebody else's handle.
  const globals = globalThis as typeof globalThis & { __dmrxSqlDb?: unknown; __dmrxDbInit?: unknown };
  if (globals.__dmrxSqlDb || globals.__dmrxDbInit) throw new Error('requires a fresh isolated worker; foreign DB present');
  database = await import('@dmr-x/db');
  // Ownership was checked before init; close an owned partial init on setup failure too.
  ownsDb = true;
  await database.initDb(); db = database.getDb();
  const nativeDb = await import('../../packages/db/src/index.js');
  expect(database.getDb).toBe(nativeDb.getDb);
  const file = (db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>).find(row => row.name === 'main')!.file;
  expect(realpathSync(file)).toBe(realpathSync(join(directory, 'data.db')));
  core = await import('@dmr-x/core');
  const nativeCore = await import('../../packages/core/src/types/errors.js');
  expect(core.QuotaExhaustedError).toBe(nativeCore.QuotaExhaustedError);
  expect(core.ProviderError).toBe(nativeCore.ProviderError);
  quotaModule = await import('../../services/quota/src/quota.service.js');
  expect((await import('@dmr-x/quota')).QuotaService).toBe(quotaModule.QuotaService);
  fallback = await import('../../services/router/src/fallback/fallback-executor.js');
  accounting = await import('../../services/router/src/inference-accounting.js');
  rateModule = await import('../../services/quota/src/rate-limit.service.js');
  trackerModule = await import('../../services/quota/src/rate-limit-tracker.js');
  capacity = await import('../../services/quota/src/capacity-manager.js');
  vectors = await import('../../services/quota/src/quota-vector.js');
  dimensions = await import('../../services/quota/src/quota-dimensions.js');
  observations = await import('../../services/quota/src/quota-observation-state.js');
  await database.flush(); // initialization and pending saves complete BEFORE scoped fake clocks
});
beforeEach(() => {
  fallback.resetHedgeState(); fallback.resetModelErrorCache();
  process.env.DMRX_HEDGE_DELAY_MS = '1'; process.env.DMRX_HEDGE_MAX_PER_MIN = '6';
  drain = []; operations = []; checks = [];
  quota = new quotaModule.QuotaService(); rls = new rateModule.RateLimitService();
  // Real implementations: these spies only observe. Test-specific fault gates below
  // always call the original first and never turn denial into admission.
  const original = quota.checkQuota.bind(quota);
  observeQuotaCheck = async (...args) => {
    checks.push({ tenant: args[0], provider: args[1], at: Date.now(), status: 'entered' });
    try {
      await original(...args);
      checks.push({ tenant: args[0], provider: args[1], at: Date.now(), status: 'admitted' });
    } catch (error) {
      checks.push({ tenant: args[0], provider: args[1], at: Date.now(), status: 'rejected', error }); throw error;
    }
  };
  vi.spyOn(quota, 'checkQuota').mockImplementation(observeQuotaCheck);
  usage = vi.spyOn(quota, 'recordUsage'); budget = vi.spyOn(quota, 'recordProviderBudgetUsage');
  penalty = vi.spyOn(rls, 'addPenalty'); payment = vi.spyOn(rls, 'setPaymentRequiredCooldown');
  forbidden = vi.spyOn(rls, 'setModelForbiddenCooldown'); hit = vi.spyOn(rls, 'recordRateLimitHit');
  // Keep intervals/IO real; fake exactly request-budget clocks, after DB initialization.
  // Anchor to actual wall date so SQLite 'now' and quota period windows agree.
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(now);
});
afterEach(async () => {
  try {
    for (const release of drain) release();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(100);
    for (const operation of operations) {
      await semantic(() => operation.state.settled, 'owned routing operation drained'); await operation.done;
    }
    expect(fetchGuard).not.toHaveBeenCalled();
  } finally {
    rls?.stopDecay(); fallback?.resetHedgeState(); fallback?.resetModelErrorCache();
    vi.restoreAllMocks(); vi.useRealTimers();
    for (const key of ['DMRX_HEDGE_DELAY_MS', 'DMRX_HEDGE_MAX_PER_MIN']) {
      const old = priorEnv.get(key); if (old === undefined) delete process.env[key]; else process.env[key] = old;
    }
    await database?.flush();
  }
});
afterAll(async () => {
  const cleanupErrors: unknown[] = [];
  const cleanupSteps: Array<() => void | Promise<void>> = [
    async () => { if (ownsDb) await database?.closeDb(); },
    () => { vi.useRealTimers(); },
    () => { vi.unstubAllGlobals(); },
    () => {
      for (const [key, old] of priorEnv) { if (old === undefined) delete process.env[key]; else process.env[key] = old; }
    },
    () => {
      if (directory && readFileSync(join(directory, '.fixture-owner'), 'utf8') === owner) {
        const scratch = realpathSync(process.env.TMPDIR!);
        const subpath = relative(scratch, realpathSync(directory));
        if (!subpath || subpath.startsWith(`..${sep}`) || subpath === '..' || resolve(scratch, subpath) !== realpathSync(directory)) {
          throw new Error('refusing fixture cleanup outside owned scratch child');
        }
        rmSync(directory, { recursive: true });
      }
    },
  ];
  // Attempt every owned cleanup without replacing an earlier cleanup failure.
  for (const cleanup of cleanupSteps) {
    try { await cleanup(); } catch (error) { cleanupErrors.push(error); }
  }
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'owned hedge fixture cleanup failed');
});

describe('real hedge admission provenance (100ms absolute budget)', () => {
  it('does not cool an undispatched zero-allocation hedge or deny healthy tenant B', async () => {
    const a = tenant('A'), b = tenant('B'), p = provider('primary'), h = provider('hedge');
    const allocation = await quota.createAllocation(a, h, 0, null, null);
    expect(allocation.maxRequests).toBe(0);
    await expect(quota.checkQuota(a, h, 0, 0)).rejects.toBeInstanceOf(core.QuotaExhaustedError);
    await expect(quota.checkQuota(b, h, 0, 0)).resolves.toBeUndefined();
    checks.length = 0;
    const dispatched: string[] = [], t0 = Date.now();
    const result = start(fallback.executeWithHedging(route(p, h), request, delayedPrimary(p, dispatched), options(a)));
    await semantic(() => dispatched.length === 1, 'primary dispatched before advancing hedge threshold');
    expect(dispatched).toEqual([p]); expect(Date.now() - t0).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await semantic(() => checks.some(c => c.tenant === a && c.provider === h && c.status === 'rejected'), 'real hedge quota rejection');
    const rejected = checks.find(c => c.provider === h && c.status === 'rejected')!;
    expect(rejected.error).toBeInstanceOf(core.QuotaExhaustedError); expect(rejected.at - t0).toBe(1);
    expect(dispatched).toEqual([p]); expect(result.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(19);
    await semantic(() => result.state.settled, 'primary success settled at 20ms'); await result.done;
    expect(result.state.error).toBeUndefined(); expect(result.state.value?.providerId).toBe(p);
    expect(result.state.at! - t0).toBe(20); expect(dispatched).toEqual([p]);
    expect(usage).toHaveBeenCalledWith(a, p, 5, 0); expect(budget).toHaveBeenCalledWith(a, p, 5);
    expect(usageRows(a, p)).toHaveLength(1); expect(usageRows(a, h)).toHaveLength(0); noPenalties();
    const readinessAfterA = [ready(h), ready(h, `${h}-sibling`)];
    // Do not reset shared caches here: B must expose cross-tenant pollution.
    const bCalls: string[] = [], beforeB = checks.length;
    const followup = start(fallback.executeWithFallback(route(h, p), request, {
      execute: async (id, model) => { bCalls.push(id); return response(id, model); },
    }, options(b)));
    await semantic(() => followup.state.settled, 'tenant B actual route completed'); await followup.done;
    expect(followup.state.error).toBeUndefined();
    // Soft checks deliberately let all discriminating baseline observations be reported.
    expect.soft(readinessAfterA, 'tenant-local admission must not enter shared model/provider cooldown').toEqual([true, true]);
    expect.soft(bCalls, 'healthy tenant B must dispatch the SAME hedge binding, not an alternate').toEqual([h]);
    expect.soft(followup.state.value?.providerId).toBe(h);
    expect.soft(checks.slice(beforeB).some(c => c.tenant === b && c.provider === h && c.status === 'admitted')).toBe(true);
    expect.soft(usageRows(b, h)).toHaveLength(1); noPenalties();
  });

  it.each([500, 429, 401, 402])('still counts a genuinely dispatched upstream %s hedge failure', async status => {
    const a = tenant('failure'), p = provider('primary'), h = provider('upstream-failure');
    const calls: string[] = [], t0 = Date.now();
    const transport = delayedPrimary(p, calls);
    const result = start(fallback.executeWithHedging(route(p, h), request, {
      execute: async (id, model) => {
        if (id === p) return transport.execute(id, model);
        calls.push(id);
        const error = new core.ProviderError('real offline upstream rejection', id, status);
        throw status === 401 || status === 402 ? core.attachCredentialPoolFailure(error, 1, [status]) : error;
      },
    }, options(a)));
    await semantic(() => calls.length === 1, 'primary dispatched');
    await vi.advanceTimersByTimeAsync(1);
    await semantic(() => calls.includes(h), 'real hedge dispatch occurred');
    expect(checks.some(c => c.provider === h && c.status === 'admitted')).toBe(true);
    await vi.advanceTimersByTimeAsync(19);
    await semantic(() => result.state.settled, 'primary success settled at 20ms'); await result.done;
    expect(result.state.error).toBeUndefined(); expect(result.state.value?.providerId).toBe(p);
    expect(result.state.at! - t0).toBe(20); expect(calls).toEqual([p, h]);
    expect(ready(h)).toBe(false); expect(ready(h, `${h}-sibling`)).toBe(!(status === 401 || status === 402));
    expect(penalty.mock.calls.length).toBe(status === 429 ? 1 : 0);
    expect(hit.mock.calls.length).toBe(status === 429 ? 1 : 0);
    expect(payment.mock.calls.length).toBe(status === 402 ? 1 : 0); expect(forbidden).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledWith(a, p, 5, 0); expect(usageRows(a, p)).toHaveLength(1);
  });

  it('does not cool a real wrapAccountedExecutor admission rejection before dispatch', async () => {
    const a = tenant('accounted-A'), b = tenant('accounted-B'), p = provider('priced-primary'), h = provider('unpriced-hedge', false);
    // Missing canonical hedge price: REAL beginInferenceAttempt fails closed, not a forged symbol/tag.
    const calls: string[] = [], wrapped = accounting.wrapAccountedExecutor(delayedPrimary(p, calls), {
      getBoundary: () => quota, getTenantId: () => a,
    });
    expect(accounting.isAccountedExecutor(wrapped)).toBe(true);
    const originalExecute = wrapped.execute.bind(wrapped), rejection: unknown[] = [];
    vi.spyOn(wrapped, 'execute').mockImplementation(async (...args) => {
      try { return await originalExecute(...args); } catch (error) { rejection.push(error); throw error; }
    });
    const begin = vi.spyOn(quota, 'beginInferenceAttempt'), settle = vi.spyOn(quota, 'settleAgentHold');
    const result = start(fallback.executeWithHedging(route(p, h), request, wrapped, options(a)));
    await semantic(() => calls.length === 1, 'accounted primary dispatched');
    await vi.advanceTimersByTimeAsync(1);
    await semantic(() => rejection.length === 1, 'real wrapper surfaced rejected real quota admission');
    expect(accounting.isInferenceAdmissionError(rejection[0])).toBe(true);
    expect((rejection[0] as { cause: unknown }).cause).toBeInstanceOf(core.QuotaExhaustedError);
    await vi.advanceTimersByTimeAsync(19);
    await semantic(() => result.state.settled, 'primary success settled at 20ms'); await result.done;
    expect(result.state.error).toBeUndefined(); expect(result.state.value?.providerId).toBe(p);
    expect(calls).toEqual([p]); expect(begin).toHaveBeenCalledTimes(2); expect(settle).toHaveBeenCalledTimes(1);
    expect(usage).not.toHaveBeenCalled(); expect(usageRows(a, p)).toHaveLength(1); noPenalties();
    const readinessAfterA = [ready(h), ready(h, `${h}-sibling`)];
    price(h); // B now has real canonical pricing; no cache resets or admission bypass.
    const bCalls: string[] = [];
    const bExecutor = accounting.wrapAccountedExecutor({ execute: async (id, model) => {
      bCalls.push(id); return response(id, model);
    } }, { getBoundary: () => quota, getTenantId: () => b });
    const followup = start(fallback.executeWithFallback(route(h, p), request, bExecutor, options(b)));
    await semantic(() => followup.state.settled, 'accounted tenant B completed'); await followup.done;
    expect(followup.state.error).toBeUndefined();
    expect.soft(readinessAfterA).toEqual([true, true]); expect.soft(bCalls).toEqual([h]);
    expect.soft(usageRows(b, h)).toHaveLength(1); noPenalties();
  });

  it('surfaces real post-dispatch settlement refusal without redispatch or cooldown', async () => {
    const a = tenant('settlement'), p = provider('primary'), h = provider('settlement-hedge');
    const failure = new Error('owned SQLite settlement refusal');
    // Inject failure at actual SQL mutation boundary; do not forge a settlement error.
    const ownedDb = database.getDb();
    ownedDb.exec(`CREATE TRIGGER hedge_fixture_refuse_settlement BEFORE INSERT ON usage_records
      WHEN NEW.provider_id = '${h}' BEGIN SELECT RAISE(ABORT, 'owned SQLite settlement refusal'); END;`);
    const primaryGate = gate(); drain.push(primaryGate.release);
    const calls: string[] = [];
    const wrapped = accounting.wrapAccountedExecutor({ execute: async (id, model) => {
      calls.push(id); if (id === p) await primaryGate.promise; return response(id, model);
    } }, { getBoundary: () => quota, getTenantId: () => a });
    const result = start(fallback.executeWithHedging(route(p, h), request, wrapped, options(a)));
    try {
      await semantic(() => calls.length === 1, 'primary entered'); await vi.advanceTimersByTimeAsync(1);
      await semantic(() => result.state.settled, 'settlement refusal reached router'); await result.done;
      expect(accounting.isInferenceSettlementError(result.state.error)).toBe(true);
      expect(String((result.state.error as { cause: unknown }).cause)).toContain(failure.message);
      expect(calls).toEqual([p, h]); expect(usageRows(a, h)).toHaveLength(0);
      expect(ready(h)).toBe(true); noPenalties();
    } finally {
      ownedDb.exec('DROP TRIGGER hedge_fixture_refuse_settlement'); primaryGate.release();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('bounds real-admitted but stalled hedge quota completion and stalled primary at exactly 100ms', async () => {
    const a = tenant('quota-stall'), p = provider('primary'), h = provider('hedge');
    const primaryGate = gate(), quotaGate = gate(); drain.push(primaryGate.release, quotaGate.release);
    const originalCheck = observeQuotaCheck; let hedgeEntered = false;
    vi.spyOn(quota, 'checkQuota').mockImplementation(async (...args) => {
      await originalCheck(...args);
      if (args[1] === h) { hedgeEntered = true; await quotaGate.promise; }
    });
    const calls: string[] = [], t0 = Date.now();
    const result = start(fallback.executeWithHedging(route(p, h), request, { execute: async (id, model) => {
      calls.push(id); await primaryGate.promise; return response(id, model);
    } }, options(a)));
    await semantic(() => calls.length === 1, 'primary actually dispatched before timer');
    await vi.advanceTimersByTimeAsync(1); await semantic(() => hedgeEntered, 'real hedge quota completed before injected stall');
    expect(checks.some(c => c.provider === h && c.status === 'admitted')).toBe(true);
    await vi.advanceTimersByTimeAsync(98); expect(result.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await semantic(() => result.state.settled, 'absolute budget settled at 100ms'); await result.done;
    expect(result.state.error).toBeInstanceOf(core.FallbackDeadlineExceededError);
    expect((result.state.error as InstanceType<typeof core.FallbackDeadlineExceededError>).details?.timeoutMs).toBe(100);
    expect((result.state.error as InstanceType<typeof core.FallbackDeadlineExceededError>).isRetryable).toBe(false);
    expect(result.state.error).not.toBeInstanceOf(core.ProviderUnavailableError);
    expect(result.state.at! - t0).toBe(100);
    expect(calls).toEqual([p]); expect(usage).not.toHaveBeenCalled();
  });

  it('does not restart 100ms deadline after a hedged primary fails at 65ms', async () => {
    const a = tenant('deadline-reentry'), p = provider('primary'), h = provider('stalled-hedge');
    const hedgeGate = gate(); drain.push(hedgeGate.release); const calls: string[] = [], t0 = Date.now();
    const result = start(fallback.executeWithHedging(route(p, h), request, { execute: async (id, model) => {
      calls.push(id);
      if (id === p) {
        await new Promise<void>(resolve => setTimeout(resolve, 65));
        throw new core.ProviderError('content policy blocked', id, 400);
      }
      await hedgeGate.promise; return response(id, model);
    } }, options(a)));
    await semantic(() => calls.length === 1, 'primary actually dispatched'); await vi.advanceTimersByTimeAsync(1);
    await semantic(() => calls.includes(h), 'hedge actually dispatched'); await vi.advanceTimersByTimeAsync(64);
    await semantic(() => calls.filter(id => id === p).length === 2, 'sequential re-entry dispatched primary again at 65ms');
    expect(ready(h)).toBe(true); expect(result.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(34); expect(result.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await semantic(() => result.state.settled, 'absolute budget settled at 100ms'); await result.done;
    expect(result.state.error).toBeInstanceOf(core.FallbackDeadlineExceededError);
    expect((result.state.error as InstanceType<typeof core.FallbackDeadlineExceededError>).details?.timeoutMs).toBe(100);
    expect((result.state.error as InstanceType<typeof core.FallbackDeadlineExceededError>).isRetryable).toBe(false);
    expect(result.state.error).not.toBeInstanceOf(core.ProviderUnavailableError);
    expect(result.state.at! - t0).toBe(100);
    expect(calls).toEqual([p, h, p]); expect(usage).not.toHaveBeenCalled();
  });

  it.each(['hedge', 'sequential'])('bounds entered real %s success bookkeeping rather than passing through all-cooled guard', async mode => {
    const a = tenant('bookkeeping'), p = provider('primary'), h = provider('winner');
    const bookkeepingGate = gate(), primaryGate = gate(); drain.push(bookkeepingGate.release, primaryGate.release);
    const originalUsage = quotaModule.QuotaService.prototype.recordUsage.bind(quota); let bookkeepingEntered = false;
    vi.spyOn(quota, 'recordUsage').mockImplementation(async (...args) => {
      await originalUsage(...args); // actual ledger transaction MUST complete first
      bookkeepingEntered = true; await bookkeepingGate.promise;
    });
    const calls: string[] = [], t0 = Date.now();
    const executor = { execute: async (id: string, model: string) => {
      calls.push(id);
      if (id === p) {
        if (mode === 'sequential') throw new core.ProviderError('content policy blocked', id, 400);
        await primaryGate.promise;
      }
      return response(id, model);
    } };
    expect(ready(p) && ready(h)).toBe(true);
    const result = start((mode === 'hedge' ? fallback.executeWithHedging : fallback.executeWithFallback)(route(p, h), request, executor, options(a)));
    await semantic(() => calls.includes(p), 'primary really dispatched');
    if (mode === 'hedge') await vi.advanceTimersByTimeAsync(1);
    await semantic(() => bookkeepingEntered, 'real usage commit reached before fault gate');
    expect(calls).toEqual([p, h]); expect(usageRows(a, h)).toHaveLength(1);
    expect(checks.some(c => c.provider === h && c.status === 'admitted')).toBe(true);
    expect(result.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(99 - (Date.now() - t0)); expect(result.state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await semantic(() => result.state.settled, 'absolute budget settled at 100ms'); await result.done;
    expect(result.state.error).toBeInstanceOf(core.FallbackDeadlineExceededError);
    expect((result.state.error as InstanceType<typeof core.FallbackDeadlineExceededError>).details?.timeoutMs).toBe(100);
    expect((result.state.error as InstanceType<typeof core.FallbackDeadlineExceededError>).isRetryable).toBe(false);
    expect(result.state.error).not.toBeInstanceOf(core.ProviderUnavailableError);
    expect(result.state.at! - t0).toBe(100);
    expect(calls).toEqual([p, h]);
  });
});

describe('real tracker and authoritative project-pool controls', () => {
  it('preserves exhausted provider-wide observations across same-fingerprint alias/model healthy observations', () => {
    // SQLite strftime(now) is real; avoid freezing Date across a subsequent SQL write.
    vi.useRealTimers();
    const p = uid('tracked-provider'), alias = `${p}-alias`, independent = uid('independent-account');
    const key = uid('fixture-key'), otherKey = uid('independent-key');
    const tracker = new trackerModule.RateLimitTracker({ providerAliases: { [alias]: p } });
    const headers = (remaining: number) => new Response(null, { headers: {
      'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': String(remaining),
      'x-ratelimit-reset-requests': '60',
    } });
    expect(tracker.trackResponse({ providerId: alias, keyId: key, response: headers(0) })).not.toBeNull();
    expect(tracker.trackResponse({ providerId: p, keyId: key, modelId: 'healthy-model', response: headers(9) })).not.toBeNull();
    const knownModel = tracker.getQuotaStatus({ providerId: alias, keyId: key, modelId: 'healthy-model' });
    const sibling = tracker.getQuotaStatus({ providerId: p, keyId: key, modelId: 'sibling-model' });
    expect(knownModel?.isExhausted).toBe(true); expect(sibling?.isExhausted).toBe(true);
    expect(sibling?.requestsRemaining).toBe(0);
    const fingerprint = observations.fingerprintQuotaKey(key);
    expect(tracker.getQuotaStatus({ providerId: alias, keyId: fingerprint, keyIdFormat: 'fingerprint', modelId: 'healthy-model' }))
      .toEqual(knownModel);
    expect(tracker.getKeysWithQuota(alias, 'healthy-model')).toHaveLength(1);
    expect(tracker.trackResponse({ providerId: independent, keyId: otherKey, response: headers(8) })?.isExhausted).toBe(false);
    expect(tracker.getQuotaStatus({ providerId: independent, keyId: otherKey, modelId: 'sibling-model' })?.requestsRemaining).toBe(8);
    // A different fingerprint is NOT inferred to be a second project or shared capacity.
    expect(tracker.getQuotaStatus({ providerId: p, keyId: otherKey, modelId: 'sibling-model' })).toBeNull();
  });

  it('does not multiply an authoritative project pool across credentials/models; independent pool survives', async () => {
    const p = uid('capacity-provider'), project = uid('project'), independent = uid('independent-project');
    const manager = new capacity.CapacityManager({ store: new capacity.InMemoryCapacityStore(),
      estimateDemand: () => ({ requests: 1, inputTokens: 0, outputTokens: 0, concurrency: 0 }) });
    for (const [modelId, keyId, scopeId] of [['m1', 'key-a', project], ['m2', 'key-b', project], ['m3', 'key-c', independent]]) {
      manager.registerVector(vectors.buildVector({ providerId: p, modelId, keyId,
        poolId: dimensions.buildQuotaPoolId(p, 'project', scopeId), dimensions: [vectors.buildDimension({
          unit: 'requests', scope: 'project', scopeId, limit: 1, remaining: 1, state: 'available', confidence: 1,
          replenishment: 'fixed_window', observedAtMs: Date.now(), resetAtMs: Date.now() + 60_000, staleAfterMs: 60_000,
        })] }));
    }
    const first = await manager.reserve(p, 'm1', 'key-a', request); expect(first.success).toBe(true);
    expect(first.reservation).toBeDefined();
    await manager.commit(first.reservation!.id, { requests: 1, inputTokens: 0, outputTokens: 0, concurrency: 0 });
    const second = await manager.reserve(p, 'm2', 'key-b', request); expect(second.success).toBe(false);
    const healthy = await manager.reserve(p, 'm3', 'key-c', request); expect(healthy.success).toBe(true);
    expect(healthy.reservation).toBeDefined(); await manager.release(healthy.reservation!.id);
  });
});


describe('real tracker clock-domain consistency', () => {
  it('keeps fresh insert and conflict-update observations visible on the application clock', () => {
    vi.useRealTimers();
    const p = uid('clock-domain-provider'), key = uid('clock-domain-key');
    const tracker = new trackerModule.RateLimitTracker();
    // Reproduce the observed SQL-ahead-of-JS domain, without changing SQLite,
    // rewriting production or relaxing the future-row rejection boundary.
    const sqlTime = db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS utc").get() as { utc: string };
    const observedAt = Date.parse(sqlTime.utc) - 1;
    expect(Number.isFinite(observedAt)).toBe(true);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(observedAt);
    const fingerprint = observations.fingerprintQuotaKey(key);
    let firstId: string | undefined;
    try {
      for (const remaining of [8, 0]) {
        const status = tracker.trackResponse({ providerId: p, keyId: key, response: new Response(null, { headers: {
          'x-ratelimit-limit-requests': '10',
          'x-ratelimit-remaining-requests': String(remaining),
          'x-ratelimit-reset-requests': '60',
        } }) });
        // Soft checks retain both INSERT and actual ON CONFLICT observations in RED.
        expect.soft(status).not.toBeNull();
        expect.soft(status?.requestsRemaining).toBe(remaining);
        expect.soft(status?.isExhausted).toBe(remaining === 0);
        const rows = db.prepare(`SELECT id,last_updated,requests_remaining FROM provider_key_rate_limits
          WHERE provider_id=? AND key_id=? AND model_id IS NULL`).all(p, fingerprint) as Array<{
          id: string; last_updated: string; requests_remaining: number;
        }>;
        expect(rows).toHaveLength(1);
        expect(rows[0].requests_remaining).toBe(remaining);
        expect.soft(Date.parse(rows[0].last_updated)).toBe(observedAt);
        if (firstId === undefined) firstId = rows[0].id;
        else expect(rows[0].id).toBe(firstId);
      }
      expect.soft(tracker.getQuotaStatus({ providerId: p, keyId: key, modelId: 'sibling-model' })?.isExhausted).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('still rejects a genuinely future or stale stored observation without inventing headroom', () => {
    vi.useRealTimers();
    const p = uid('clock-boundary-provider'), key = uid('clock-boundary-key');
    const tracker = new trackerModule.RateLimitTracker();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const fingerprint = observations.fingerprintQuotaKey(key);
    try {
      tracker.trackResponse({ providerId: p, keyId: key, response: new Response(null, { headers: {
        'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': '8',
      } }) });
      const rows = db.prepare('SELECT id FROM provider_key_rate_limits WHERE provider_id=? AND key_id=?').all(p, fingerprint) as Array<{ id: string }>;
      expect(rows).toHaveLength(1);
      // Explicit adversarial fixture inputs, not a replacement for the producer.
      for (const timestamp of [now + 1, now - 300_000]) {
        db.prepare('UPDATE provider_key_rate_limits SET last_updated=? WHERE id=?')
          .run(new Date(timestamp).toISOString(), rows[0].id);
        expect(tracker.getQuotaStatus({ providerId: p, keyId: key })).toBeNull();
      }
    } finally { clock.mockRestore(); }
  });
});
