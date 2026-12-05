import Fastify, { type FastifyInstance } from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  db: null as any,
  workspace: '',
  tenant: 'tenant-a',
  definition: 'definition-a',
  loadContext: vi.fn(),
  cleanup: vi.fn(),
  preflight: vi.fn(),
  release: vi.fn(),
  loop: vi.fn(),
  ready: vi.fn(),
  getInstance: vi.fn(),
  getDefinition: vi.fn(),
  analyze: vi.fn(),
}));

vi.mock('@dmr-x/db', async (original) => ({
  ...await original<Record<string, unknown>>(),
  getDb: () => ({
    prepare: (sql: string) => fixture.db.prepare(sql),
    transaction: (fn: () => unknown) => fn(),
  }),
}));
vi.mock('@dmr-x/agent-runtime', async () => {
  const { agentSessionStore } = await import('../../services/agent-runtime/src/agent-session.store.js');
  return {
    agentSessionStore,
    analyzeTranscript: (...args: unknown[]) => fixture.analyze(...args),
    agentRuntimeService: {
      loadContext: (...args: unknown[]) => fixture.loadContext(...args),
      markInstanceReady: (...args: unknown[]) => fixture.ready(...args),
      resolveModel: () => 'fixture/model',
      buildSystemPrompt: vi.fn().mockResolvedValue('system'),
      recordExecution: vi.fn().mockResolvedValue(undefined),
    },
  };
});
vi.mock('@dmr-x/agent-registry', async (original) => ({
  ...await original<Record<string, unknown>>(),
  agentRegistryService: {
    getInstance: (...args: unknown[]) => fixture.getInstance(...args),
    getDefinition: (...args: unknown[]) => fixture.getDefinition(...args),
  },
}));
vi.mock('@dmr-x/billing', () => ({ billingService: { getModelPricing: vi.fn(), recordUsage: vi.fn() } }));
vi.mock('../../apps/gateway/src/routes/tools.routes.js', () => ({
  getRegisteredToolDefinitions: () => [], normalizeAllowedTools: () => [],
  cleanupSandboxDir: (...args: unknown[]) => fixture.cleanup(...args),
}));
vi.mock('../../apps/gateway/src/routes/agent-chat-loop.js', () => ({
  runAgentChatLoop: (...args: unknown[]) => fixture.loop(...args),
}));
vi.mock('../../apps/gateway/src/lib/agent-admission.js', () => ({
  resolveAgentModel: () => ({ model: 'fixture/model' }), clampAgentSteps: () => 5,
  clampAgentTokens: () => 100, estimateAgentRunTokens: () => 10, aliasFreeEvidence: () => ({}),
  resolveAgentToolCatalog: () => ({ defs: [], resolved: [], missing: [], requiredMissing: [] }),
  preflightModelRun: (...args: unknown[]) => fixture.preflight(...args),
  releaseAgentHold: (...args: unknown[]) => fixture.release(...args), settleAgentRun: vi.fn(),
}));

import { agentSessionStore } from '../../services/agent-runtime/src/agent-session.store.js';
import { agentChatRoutes } from '../../apps/gateway/src/routes/agent-chat.routes.js';

const id = 'conversation-a';
let app: FastifyInstance;
let sandboxRoot: string;
const url = (instance = 'instance-a') => `/v1/agents/${instance}/chat/${id}`;

beforeEach(async () => {
  vi.clearAllMocks();
  fixture.tenant = 'tenant-a';
  fixture.definition = 'definition-a';
  fixture.db = new DatabaseSync(':memory:');
  fixture.db.exec(`CREATE TABLE agent_sessions (
    id TEXT PRIMARY KEY, tenant_id TEXT, agent_instance_id TEXT, agent_definition_id TEXT,
    state TEXT, status TEXT, status_reason TEXT, last_turn INTEGER, loaded_skills TEXT,
    metadata TEXT, created_at TEXT, updated_at TEXT, expires_at TEXT
  ); CREATE TABLE session_steps (conversation_id TEXT, detail TEXT);`);
  sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-corrupt-recovery-'));
  fixture.workspace = path.join(sandboxRoot, 'workspace');
  fs.mkdirSync(fixture.workspace);
  fs.writeFileSync(path.join(fixture.workspace, 'fixture.txt'), 'synthetic');
  fixture.cleanup.mockImplementation(() => fs.rmSync(fixture.workspace, { recursive: true, force: true }));
  fixture.ready.mockResolvedValue(undefined);
  fixture.release.mockResolvedValue(undefined);
  fixture.preflight.mockResolvedValue({ admitted: true, holdId: 'hold-fixture' });
  fixture.loadContext.mockImplementation(async (instanceId: string, tenantId: string) => ({
    instanceId, tenantId, instance: { id: instanceId },
    definition: { id: fixture.definition, tenantId, name: 'fixture', allowedTools: [] },
  }));
  fixture.getInstance.mockImplementation(async (instanceId: string) => instanceId === 'instance-a'
    ? { id: 'instance-a', tenantId: 'tenant-a', agentDefinitionId: fixture.definition, lifecycleState: 'running' }
    : instanceId === 'instance-b'
      ? { id: 'instance-b', tenantId: 'tenant-a', agentDefinitionId: 'definition-a', lifecycleState: 'running' }
      : null);
  fixture.getDefinition.mockImplementation(async (definitionId: string) => definitionId === 'definition-a'
    ? { id: 'definition-a', tenantId: 'tenant-a', name: 'Agent Alpha' } : null);
  fixture.analyze.mockReturnValue({ suggested: [] });
  app = Fastify({ logger: false });
  (app as any).router = {};
  (app as any).quotaService = {};
  app.addHook('preHandler', async request => { (request as any).tenant = { id: fixture.tenant }; });
  await app.register(agentChatRoutes, { prefix: '/v1' });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  fixture.db.close();
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

function seed(state = '{invalid synthetic state', definition = 'definition-a') {
  fixture.db.prepare(`INSERT INTO agent_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, 'tenant-a', 'instance-a', definition, state, 'in_progress', null, 0, '[]', null,
      '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', null);
  fixture.db.prepare('INSERT INTO session_steps VALUES (?, ?)').run(id, 'step');
}
function snapshot() {
  return {
    row: fixture.db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(id),
    steps: fixture.db.prepare('SELECT * FROM session_steps WHERE conversation_id = ?').all(id),
  };
}

describe('corrupt session route recovery', () => {
  it.each([
    ['stopped', 'instance-a'], ['expired', 'instance-a'], ['running', 'instance-a'],
    ['stopped', 'Agent Alpha'], ['expired', 'Agent Alpha'], ['running', 'Agent Alpha'],
  ])('analyzes %s history by %s without execution lifecycle changes', async (lifecycle, reference) => {
    const state = { id, messages: [{ role: 'user', content: 'synthetic history' }], status: 'completed' };
    seed(JSON.stringify(state));
    fixture.getInstance.mockImplementation(async (instanceId: string) => instanceId === 'instance-a'
      ? { id: 'instance-a', tenantId: 'tenant-a', agentDefinitionId: 'definition-a', lifecycleState: lifecycle,
        runtimeMode: lifecycle === 'expired' ? 'ephemeral' : 'persistent', lifecyclePolicy: { maxTtlMs: 1 } }
      : null);
    fixture.loadContext.mockImplementation(async () => lifecycle === 'running'
      ? { instanceId: 'instance-a', definition: { id: 'definition-a' } } : null);
    const before = snapshot();
    const response = await app.inject({ method: 'POST', url: `/v1/agents/${encodeURIComponent(reference)}/analyze`, payload: { conversationId: id } });
    expect(response.statusCode).toBe(200);
    expect(fixture.analyze).toHaveBeenCalledWith(state.messages, []);
    expect(fixture.loadContext).not.toHaveBeenCalled();
    expect(fixture.ready).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it('rejects a sibling definition name before parsing corrupt history', async () => {
    seed();
    const response = await app.inject({ method: 'POST', url: '/v1/agents/Other%20Agent/analyze', payload: { conversationId: id } });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain('Corrupt agent session state');
    expect(fixture.loadContext).not.toHaveBeenCalled();
    expect(fixture.ready).not.toHaveBeenCalled();
  });

  it('analyzes caller-supplied messages without loading a session or runtime', async () => {
    const messages = [{ role: 'user', content: 'synthetic body' }];
    const response = await app.inject({ method: 'POST', url: '/v1/agents/instance-a/analyze', payload: { messages } });
    expect(response.statusCode).toBe(200);
    expect(fixture.analyze).toHaveBeenCalledWith(messages, []);
    expect(fixture.loadContext).not.toHaveBeenCalled();
    expect(fixture.getInstance).not.toHaveBeenCalled();
    expect(fixture.ready).not.toHaveBeenCalled();
  });

  it.each(['{invalid synthetic state', JSON.stringify({ id, messages: [], status: 'in_progress' })])(
    'deletes an authorized session and its steps and workspace exactly once', async state => {
      seed(state);
      const response = await app.inject({ method: 'DELETE', url: url() });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'deleted', conversationId: id });
      expect(snapshot()).toEqual({ row: undefined, steps: [] });
      expect(fixture.cleanup).toHaveBeenCalledTimes(1);
      expect(fixture.cleanup).toHaveBeenCalledWith('tenant-a', id);
      expect(fs.existsSync(fixture.workspace)).toBe(false);
    },
  );

  it('explicitly deletes an expired owned session and reclaims its workspace', async () => {
    seed();
    fixture.db.prepare('UPDATE agent_sessions SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00Z', id);
    const response = await app.inject({ method: 'DELETE', url: url() });
    expect(response.statusCode).toBe(200);
    expect(snapshot()).toEqual({ row: undefined, steps: [] });
    expect(fixture.cleanup).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(fixture.workspace)).toBe(false);
  });

  it.each(['foreign tenant', 'sibling instance', 'foreign definition', 'absent'])(
    'DELETE rejects %s without parsing or changing records', async kind => {
      if (kind !== 'absent') seed();
      if (kind === 'foreign tenant') fixture.tenant = 'tenant-b';
      if (kind === 'foreign definition') fixture.definition = 'definition-b';
      const before = snapshot();
      const response = await app.inject({ method: 'DELETE', url: url(kind === 'sibling instance' ? 'instance-b' : 'instance-a') });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { message: 'No durable session to delete' } });
      expect(snapshot()).toEqual(before);
      expect(fixture.cleanup).not.toHaveBeenCalled();
      expect(fs.existsSync(fixture.workspace)).toBe(true);
    },
  );

  it.each(['foreign tenant', 'sibling instance', 'foreign definition'])(
    'resume rejects %s before exposing corruption', async kind => {
      seed();
      if (kind === 'foreign tenant') fixture.tenant = 'tenant-b';
      if (kind === 'foreign definition') fixture.definition = 'definition-b';
      const before = snapshot();
      const response = await app.inject({ method: 'POST', url: `${url(kind === 'sibling instance' ? 'instance-b' : 'instance-a')}/resume`, payload: { messages: [] } });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('Corrupt agent session state');
      expect(snapshot()).toEqual(before);
      expect(fixture.preflight).not.toHaveBeenCalled();
      expect(fixture.loop).not.toHaveBeenCalled();
      expect(agentSessionStore.locks.has(id)).toBe(false);
    },
  );

  it('owner chat fails safely without overwriting and releases its hold and lock', async () => {
    seed();
    const before = snapshot();
    const response = await app.inject({ method: 'POST', url: '/v1/agents/instance-a/chat', payload: { conversationId: id, messages: [{ role: 'user', content: 'hello' }] } });
    expect(response.statusCode).toBe(500);
    expect(response.json().error.message).toBe('Corrupt agent session state');
    expect(snapshot()).toEqual(before);
    expect(fixture.loop).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledWith(expect.anything(), 'hold-fixture');
    expect(agentSessionStore.locks.has(id)).toBe(false);
  });

  it.each(['foreign tenant', 'sibling instance', 'foreign definition'])(
    'chat rejects %s without exposing corruption or admitting a run', async kind => {
      seed();
      if (kind === 'foreign tenant') fixture.tenant = 'tenant-b';
      if (kind === 'foreign definition') fixture.definition = 'definition-b';
      const before = snapshot();
      const instance = kind === 'sibling instance' ? 'instance-b' : 'instance-a';
      const response = await app.inject({ method: 'POST', url: `/v1/agents/${instance}/chat`, payload: { conversationId: id, messages: [{ role: 'user', content: 'hello' }] } });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('Corrupt agent session state');
      expect(snapshot()).toEqual(before);
      expect(fixture.preflight).not.toHaveBeenCalled();
      expect(fixture.loop).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['cancel', 'foreign tenant'], ['cancel', 'sibling instance'], ['cancel', 'foreign definition'],
    ['analyze', 'foreign tenant'], ['analyze', 'sibling instance'], ['analyze', 'foreign definition'],
  ])(
    '%s rejects %s without exposing corruption', async (action, kind) => {
      seed();
      if (kind === 'foreign tenant') fixture.tenant = 'tenant-b';
      if (kind === 'foreign definition') fixture.definition = 'definition-b';
      const before = snapshot();
      const instance = kind === 'sibling instance' ? 'instance-b' : 'instance-a';
      const target = action === 'cancel' ? `${url(instance)}/cancel` : `/v1/agents/${instance}/analyze`;
      const response = await app.inject({ method: 'POST', url: target, payload: action === 'analyze' ? { conversationId: id } : {} });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('Corrupt agent session state');
      expect(snapshot()).toEqual(before);
    },
  );

  it('owner resume fails safely before admission and releases its lock', async () => {
    seed();
    const before = snapshot();
    const response = await app.inject({ method: 'POST', url: `${url()}/resume`, payload: { messages: [] } });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('invalid synthetic state');
    expect(snapshot()).toEqual(before);
    expect(fixture.preflight).not.toHaveBeenCalled();
    expect(fixture.loop).not.toHaveBeenCalled();
    expect(agentSessionStore.locks.has(id)).toBe(false);
  });
});
