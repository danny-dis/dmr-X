import { beforeEach, afterEach, expect, it, vi } from 'vitest';

// In-memory registry boundary fixture, not the production registry/DB.
// The runtime wakeInstance and loadContext below are the real source methods.
const fixture = vi.hoisted(() => {
  const state: any = { row: null, spent: 0 };
  const read = (id: string, tenant?: string) => state.row?.id === id && (!tenant || state.row.tenantId === tenant) ? structuredClone(state.row) : null;
  const registry = {
    getInstance: vi.fn(async (id: string) => read(id)),
    getDefinition: vi.fn(async () => ({ id: 'definition', tenantId: 'tenant' })),
    canAccessDefinition: vi.fn(async () => false),
    transitionInstanceLifecycle: vi.fn(async (id: string, tenant: string, target: string) => {
      if (!read(id, tenant)) return null;
      Object.assign(state.row, { lifecycleState: target, status: ['ready', 'running'].includes(target) ? 'active' : 'paused', lastHeartbeatAt: new Date().toISOString() });
      if (target === 'running') state.row.lastActivityAt = new Date().toISOString();
      return read(id, tenant);
    }),
    setInstanceStatus: vi.fn(async (id: string, tenant: string, status: string) => {
      if (!read(id, tenant)) return null;
      Object.assign(state.row, { status, lifecycleState: 'ready', lastHeartbeatAt: new Date().toISOString() });
      return read(id, tenant);
    }),
    renewInstanceIdleLease: vi.fn(async (id: string, tenant: string) => {
      state.beforeRenew?.();
      if (!read(id, tenant) || state.row.lifecycleState !== 'ready' || state.row.status !== 'active') return null;
      const now = new Date().toISOString();
      Object.assign(state.row, { lastActivityAt: now, lastHeartbeatAt: now, updatedAt: now });
      state.beforeReadback?.();
      const latest = read(id, tenant);
      return latest?.lifecycleState === 'ready' && latest.status === 'active' ? latest : null;
    }),
    touchInstance: vi.fn(async (id: string, tenant: string) => {
      state.beforeRenew?.();
      if (!read(id, tenant)) return null;
      Object.assign(state.row, { lastActivityAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      return read(id, tenant);
    }),
  };
  const get = vi.fn(() => ({ spent: state.spent }));
  const prepare = vi.fn(() => ({ get }));
  return { state, registry, get, prepare };
});
vi.mock('@dmr-x/agent-registry', () => ({ agentRegistryService: fixture.registry }));
vi.mock('@dmr-x/billing', () => ({ billingService: {} }));
vi.mock('@dmr-x/core', () => ({ normalizeAllowedTools: (x: unknown) => x }));
vi.mock('@dmr-x/db', () => ({ getDb: () => ({ prepare: fixture.prepare }) }));
vi.mock('@dmr-x/memory', () => ({ agentMemoryManager: {} }));
vi.mock('@dmr-x/utils', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../../services/agent-runtime/src/skill-loader.js', () => ({ skillLoader: {} }));
import { AgentRuntimeService } from '../../services/agent-runtime/src/agent-runtime';
const runtime = new AgentRuntimeService();
const id = '12345678-1234-1234-1234-123456789abc';
const createdAt = '2026-10-14T00:00:00.000Z';
const now = '2026-10-14T00:20:00.000Z';
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(now)); vi.clearAllMocks();
  fixture.state.spent = 0;
  fixture.state.beforeRenew = null;
  fixture.state.beforeReadback = null;
  fixture.state.row = { id, tenantId: 'tenant', agentDefinitionId: 'definition', status: 'paused', lifecycleState: 'stopped', runtimeMode: 'ephemeral', createdAt, lastActivityAt: createdAt, lastHeartbeatAt: createdAt, lifecyclePolicy: { maxTtlMs: 3600000, idleTimeoutMs: 900000, maxBudgetCents: 100 } };
});
afterEach(() => vi.useRealTimers());
it.each([['stopped', 'paused'], ['paused', 'paused'], ['ready', 'paused'], ['ready', 'active']])('wake renews expired idle lease for %s/%s and real loadContext admits work', async (lifecycleState, status) => {
  Object.assign(fixture.state.row, { lifecycleState, status });
  expect(await runtime.loadContext(id, 'tenant')).toBeNull();
  Object.assign(fixture.state.row, { lifecycleState, status });
  const woken = await runtime.wakeInstance(id, 'tenant');
  expect(woken).toEqual(fixture.state.row);
  expect(woken?.lifecycleState).toBe('ready');
  expect(woken?.status).toBe('active');
  expect(woken?.lastActivityAt).toBe(now);
  expect(woken?.createdAt).toBe(createdAt);
  expect(woken?.lifecyclePolicy).toEqual({ maxTtlMs: 3600000, idleTimeoutMs: 900000, maxBudgetCents: 100 });
  expect((await runtime.loadContext(id, 'tenant'))?.instance.lifecycleState).toBe('running');
});
it.each(['foreign', 'missing', 'retired'])('rejects %s without touching activity', async kind => {
  if (kind === 'retired') fixture.state.row.lifecycleState = 'retired';
  const snapshot = structuredClone(fixture.state.row);
  expect(await runtime.wakeInstance(kind === 'missing' ? '00000000-0000-0000-0000-000000000000' : id, kind === 'foreign' ? 'other' : 'tenant')).toBeNull();
  expect(fixture.state.row).toEqual(snapshot);
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
  expect(fixture.registry.renewInstanceIdleLease).not.toHaveBeenCalled();
});
it('does not change RUNNING lifecycle or activity', async () => {
  Object.assign(fixture.state.row, { lifecycleState: 'running', status: 'active' });
  const snapshot = structuredClone(fixture.state.row);
  expect(await runtime.wakeInstance(id, 'tenant')).toEqual(snapshot);
  expect(fixture.state.row).toEqual(snapshot);
  expect(fixture.registry.transitionInstanceLifecycle).not.toHaveBeenCalled();
  expect(fixture.registry.setInstanceStatus).not.toHaveBeenCalled();
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
  expect(fixture.registry.renewInstanceIdleLease).not.toHaveBeenCalled();
});
it('rejects wake at original absolute TTL without renewing activity', async () => {
  vi.setSystemTime(new Date('2026-10-14T01:00:00.000Z'));
  const snapshot = structuredClone(fixture.state.row);
  expect(await runtime.wakeInstance(id, 'tenant')).toBeNull();
  expect(fixture.state.row).toEqual(snapshot);
  expect(fixture.registry.transitionInstanceLifecycle).not.toHaveBeenCalled();
  expect(fixture.registry.setInstanceStatus).not.toHaveBeenCalled();
  expect(fixture.state.row.createdAt).toBe(createdAt);
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
  expect(fixture.registry.renewInstanceIdleLease).not.toHaveBeenCalled();
  expect(await runtime.loadContext(id, 'tenant')).toBeNull();
});
it('idle renewal cannot extend original absolute lifetime', async () => {
  await runtime.wakeInstance(id, 'tenant');
  vi.setSystemTime(new Date('2026-10-14T01:00:00.000Z'));
  expect(await runtime.loadContext(id, 'tenant')).toBeNull();
  expect(fixture.state.row.createdAt).toBe(createdAt);
});
it('keeps spent-budget admission and tenant-scoped query intact', async () => {
  fixture.state.spent = 100;
  await runtime.wakeInstance(id, 'tenant');
  expect(await runtime.loadContext(id, 'tenant')).toBeNull();
  expect(fixture.prepare).toHaveBeenCalledWith(
    'SELECT COALESCE(SUM(cost_cents), 0) AS spent FROM agent_executions WHERE agent_instance_id = ? AND tenant_id = ?',
  );
  expect(fixture.get).toHaveBeenCalledWith(id, 'tenant');
  expect(fixture.state.spent).toBe(100);
});
it('does not touch when ready transition fails', async () => {
  fixture.registry.transitionInstanceLifecycle.mockResolvedValueOnce(null);
  expect(await runtime.wakeInstance(id, 'tenant')).toBeNull();
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
  expect(fixture.registry.renewInstanceIdleLease).not.toHaveBeenCalled();
});
it('does not touch when status activation fails', async () => {
  Object.assign(fixture.state.row, { lifecycleState: 'ready', status: 'paused' });
  fixture.registry.setInstanceStatus.mockResolvedValueOnce(null);
  expect(await runtime.wakeInstance(id, 'tenant')).toBeNull();
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
  expect(fixture.registry.renewInstanceIdleLease).not.toHaveBeenCalled();
});
it.each(['retired', 'running', 'stopped', 'inactive', 'ownership'])('rejects concurrent %s at renewal UPDATE without changing timestamps', async race => {
  Object.assign(fixture.state.row, { lifecycleState: 'ready', status: 'active' });
  let afterRace: any;
  fixture.state.beforeRenew = () => {
    if (race === 'ownership') fixture.state.row.tenantId = 'other';
    else if (race === 'inactive') fixture.state.row.status = 'paused';
    else fixture.state.row.lifecycleState = race;
    afterRace = structuredClone(fixture.state.row);
  };
  const result = await runtime.wakeInstance(id, 'tenant');
  fixture.state.beforeRenew = null;
  expect(fixture.state.row).toEqual(afterRace);
  expect(fixture.state.row.lastActivityAt).toBe(createdAt);
  expect(result).toBeNull();
  expect(fixture.registry.renewInstanceIdleLease).toHaveBeenCalledWith(id, 'tenant');
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
});
it('rejects retirement between successful renewal and scoped readback without resurrection', async () => {
  Object.assign(fixture.state.row, { lifecycleState: 'ready', status: 'active' });
  fixture.state.beforeReadback = () => { fixture.state.row.lifecycleState = 'retired'; };
  const result = await runtime.wakeInstance(id, 'tenant');
  fixture.state.beforeReadback = null;
  expect(result).toBeNull();
  expect(fixture.state.row.lifecycleState).toBe('retired');
  expect(fixture.state.row.lastActivityAt).toBe(now);
  expect(fixture.registry.touchInstance).not.toHaveBeenCalled();
});
