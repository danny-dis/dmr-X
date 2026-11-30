import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { jobQueue } from '../../apps/gateway/src/lib/job-queue.js';
import { getDb, initDb, closeDb } from '../../packages/db/src/client.js';
import { AgentRegistryService } from '../../services/agent-registry/src/agent-registry.service.js';
import { jobStore, runJobPass, deliverJob } from '../../services/agent-runtime/src/index.js';
import { registerAgentTeamRoutes } from '../../apps/gateway/src/routes/agent-team.routes.js';

const tenantA = 'tenant-team-a';
const tenantB = 'tenant-team-b';
let dbDir: string;
let app: ReturnType<typeof Fastify>;
let registry: AgentRegistryService;
let instances: Array<{ id: string; defId: string }>;

async function addAgent(tenantId: string, name: string) {
  const def = await registry.createDefinition(tenantId, { name });
  const instance = await registry.createInstance(tenantId, { agentDefinitionId: def.id, configOverride: {}, accessScope: 'tenant' });
  if (!instance) throw new Error('failed to create test instance');
  return { id: instance.id, defId: def.id };
}

beforeAll(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-agent-teams-'));
  process.env.DMRX_DATA_DIR = dbDir;
  process.env.DMRX_DB_PATH = path.join(dbDir, 'data.db');
  await closeDb().catch(() => undefined);
  await initDb();
  getDb().prepare('INSERT OR IGNORE INTO tenants (id, name) VALUES (?, ?)').run(tenantA, 'Team A');
  getDb().prepare('INSERT OR IGNORE INTO tenants (id, name) VALUES (?, ?)').run(tenantB, 'Team B');
  registry = new AgentRegistryService();
  instances = [await addAgent(tenantA, 'alpha'), await addAgent(tenantA, 'beta')];
  const foreign = await addAgent(tenantB, 'foreign');
  app = Fastify();
  app.addHook('onRequest', async (request) => {
    (request as any).tenant = {
      id: request.headers['x-test-tenant'] === tenantB ? tenantB : tenantA,
      role: request.headers['x-test-role'] === 'viewer' ? 'viewer' : 'owner',
    };
  });
  registerAgentTeamRoutes(app);
});

afterAll(async () => {
  await app.close();
  await closeDb().catch(() => undefined);
  fs.rmSync(dbDir, { recursive: true, force: true });
  delete process.env.DMRX_DATA_DIR;
  delete process.env.DMRX_DB_PATH;
});

const teamPayload = () => ({
  name: 'Research crew',
  description: 'A tenant-owned execution roster',
  members: [
    { instanceId: instances[0].id, role: 'researcher' },
    { instanceId: instances[1].id, role: 'writer' },
  ],
});

describe('tenant-owned agent teams over real SQLite and Fastify HTTP', () => {
  it('mounts as the canonical Fastify startup plugin, not only a direct registration helper', async () => {
    const mounted = Fastify({ pluginTimeout: 500 });
    mounted.addHook('onRequest', async (request) => { (request as any).tenant = { id: tenantA, role: 'owner' }; });
    mounted.register(registerAgentTeamRoutes, { prefix: '/v1' });
    try {
      await mounted.ready();
      expect((await mounted.inject({ method: 'GET', url: '/v1/agent-teams' })).statusCode).toBe(200);
    } finally { await mounted.close(); }
  });
  it('enforces existing agent permissions for roster mutations', async () => {
    const denied = await app.inject({
      method: 'POST', url: '/agent-teams', headers: { 'x-test-role': 'viewer' }, payload: teamPayload(),
    });
    expect(denied.statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/agent-teams' })).json()).toHaveLength(0);
  });

  it('creates, reads, updates, deletes, and scopes named rosters by tenant', async () => {
    const created = await app.inject({ method: 'POST', url: '/agent-teams', payload: teamPayload() });
    expect(created.statusCode).toBe(201);
    const team = created.json();
    expect(team.name).toBe('Research crew');
    expect(team.members).toHaveLength(2);
    expect((await app.inject({ method: 'GET', url: '/agent-teams' })).json()).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/agent-teams', headers: { 'x-test-tenant': tenantB } })).json()).toHaveLength(0);
    expect((await app.inject({ method: 'GET', url: `/agent-teams/${team.id}`, headers: { 'x-test-tenant': tenantB } })).statusCode).toBe(404);
    const updated = await app.inject({ method: 'PUT', url: `/agent-teams/${team.id}`, payload: { ...teamPayload(), name: 'Updated crew' } });
    expect(updated.json().name).toBe('Updated crew');
    expect((await app.inject({ method: 'DELETE', url: `/agent-teams/${team.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/agent-teams/${team.id}` })).statusCode).toBe(404);
  });

  it('rejects duplicate members and cross-tenant or unavailable instances', async () => {
    const duplicate = { name: 'dup', members: [{ instanceId: instances[0].id, role: 'a' }, { instanceId: instances[0].id, role: 'b' }] };
    expect((await app.inject({ method: 'POST', url: '/agent-teams', payload: duplicate })).statusCode).toBe(400);
    const foreign = await addAgent(tenantB, 'foreign-2');
    expect((await app.inject({ method: 'POST', url: '/agent-teams', payload: { name: 'x', members: [{ instanceId: foreign.id, role: 'r' }] } })).statusCode).toBe(400);
    getDb().prepare("UPDATE agent_instances SET status = 'paused' WHERE id = ?").run(instances[0].id);
    expect((await app.inject({ method: 'POST', url: '/agent-teams', payload: { name: 'x', members: [{ instanceId: instances[0].id, role: 'r' }] } })).statusCode).toBe(400);
    getDb().prepare("UPDATE agent_instances SET status = 'active' WHERE id = ?").run(instances[0].id);
    getDb().prepare("UPDATE agent_instances SET access_scope = 'shared' WHERE id = ?").run(instances[0].id);
    expect((await app.inject({ method: 'POST', url: '/agent-teams', payload: { name: 'x', members: [{ instanceId: instances[0].id, role: 'r' }] } })).statusCode).toBe(400);
    getDb().prepare("UPDATE agent_instances SET access_scope = 'tenant' WHERE id = ?").run(instances[0].id);
    getDb().prepare("UPDATE agent_definitions SET visibility = 'shared' WHERE id = ?").run(instances[0].defId);
    expect((await app.inject({ method: 'POST', url: '/agent-teams', payload: { name: 'x', members: [{ instanceId: instances[0].id, role: 'r' }] } })).statusCode).toBe(400);
    getDb().prepare("UPDATE agent_definitions SET visibility = 'private' WHERE id = ?").run(instances[0].defId);
  });

  it.each(['insert failure', 'shutdown'])('rolls back create-and-run materialization on queue %s', async (failure) => {
    const team = (await app.inject({ method: 'POST', url: '/agent-teams', payload: teamPayload() })).json();
    const db = getDb();
    db.exec(`CREATE TABLE IF NOT EXISTS job_queue_intents (
      tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, enqueued_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, job_id)
    )`);
    const counts = () => ['jobs', 'job_tasks', 'job_queue_intents'].map(table =>
      (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as any).count);
    const before = counts();
    const stats = jobQueue.stats();
    const stopped = (jobQueue as any).stopped;
    if (failure === 'shutdown') await jobQueue.shutdown(0);
    else db.exec("CREATE TRIGGER reject_team_intent BEFORE INSERT ON job_queue_intents BEGIN SELECT RAISE(ABORT, 'intent insert failed'); END");
    try {
      const response = await app.inject({ method: 'POST', url: `/agent-teams/${team.id}/jobs`, payload: {
        run: true, brief: 'Atomic team run', budgetTokens: 1000, budgetDurationMs: 60000,
        steps: [{ memberInstanceId: instances[0].id, title: 'Work' }],
      } });
      expect(response.statusCode).toBe(409);
      expect(counts()).toEqual(before);
      expect(jobQueue.stats()).toEqual(stats);
    } finally {
      if (failure === 'insert failure') db.exec('DROP TRIGGER reject_team_intent');
      (jobQueue as any).stopped = stopped;
    }
  });

  it('wakes the queue only after jobs, tasks and run intent commit', async () => {
    const team = (await app.inject({ method: 'POST', url: '/agent-teams', payload: teamPayload() })).json();
    const db = getDb();
    let committed = false;
    const drain = vi.spyOn(jobQueue as any, 'drain').mockImplementation(async () => {
      // Starting a fresh transaction would fail if materialization were still uncommitted.
      committed = db.transaction(() => {
        const row = db.prepare('SELECT job_id FROM job_queue_intents WHERE tenant_id = ?').get(tenantA) as any;
        return !!row && !!jobStore.getJob(tenantA, row.job_id) && jobStore.listTasks(tenantA, row.job_id).length === 1;
      });
    });
    try {
      const response = await app.inject({ method: 'POST', url: `/agent-teams/${team.id}/jobs`, payload: {
        run: true, brief: 'Committed team run', budgetTokens: 1000, budgetDurationMs: 60000,
        steps: [{ memberInstanceId: instances[0].id, title: 'Work' }],
      } });
      expect(response.statusCode).toBe(202);
      expect(committed).toBe(true);
      expect(jobQueue.dequeue(response.json().job.id)).toBe(true);
    } finally { drain.mockRestore(); }
  });

  it('validates the whole plan before writes, then pins assignments and hands dependencies through the scheduler', async () => {
    const team = (await app.inject({ method: 'POST', url: '/agent-teams', payload: teamPayload() })).json();
    const beforeJobs = jobStore.listJobs(tenantA);
    const cyclic = await app.inject({ method: 'POST', url: `/agent-teams/${team.id}/jobs`, payload: {
      brief: 'A bounded team task', budgetTokens: 1000, budgetDurationMs: 60000,
      steps: [
        { memberInstanceId: instances[0].id, title: 'one', dependsOn: [1] },
        { memberInstanceId: instances[1].id, title: 'two', dependsOn: [0] },
      ],
    } });
    expect(cyclic.statusCode).toBe(400);
    expect(jobStore.listJobs(tenantA)).toEqual(beforeJobs);
    const missingBudget = await app.inject({ method: 'POST', url: `/agent-teams/${team.id}/jobs`, payload: { brief: 'x', steps: [{ memberInstanceId: instances[0].id, title: 'x' }] } });
    expect(missingBudget.statusCode).toBe(400);
    const result = await app.inject({ method: 'POST', url: `/agent-teams/${team.id}/jobs`, payload: {
      brief: 'Write and review', budgetTokens: 1000, budgetDurationMs: 60000, acceptanceCriteria: ['Both steps complete'],
      steps: [
        { memberInstanceId: instances[0].id, title: 'Research' },
        { memberInstanceId: instances[1].id, title: 'Write', dependsOn: [0] },
      ],
    } });
    expect(result.statusCode).toBe(201);
    const { job, tasks } = result.json();
    expect(job.pinAgents).toBe(true);
    expect((job.plan as any).team.members).toHaveLength(2);
    expect(tasks[0].assignedInstanceId).toBe(instances[0].id);
    expect(tasks[1].assignedInstanceId).toBe(instances[1].id);
    expect(tasks[1].status).toBe('pending');
    let resultPass = await runJobPass(tenantA, job.id, async ({ task }) => ({ ok: true, agentName: task.assignedInstanceId!, summary: task.title }));
    expect(resultPass.state).toBe('running');
    expect(jobStore.listTasks(tenantA, job.id)[1].status).toBe('pending');
    resultPass = await runJobPass(tenantA, job.id, async ({ task }) => ({ ok: true, agentName: task.assignedInstanceId!, summary: task.title }));
    expect(resultPass.state).toBe('complete');
    expect(jobStore.getJob(tenantA, job.id)?.status).toBe('verifying');
    expect(jobStore.getJob(tenantA, job.id)?.result).toMatchObject({
      allTasksCompleted: true, passed: false,
      criteria: [{ text: 'Both steps complete', status: 'unverified' }],
    });
    expect(await deliverJob({ tenantId: tenantA }, { jobId: job.id })).toHaveProperty('error');
    expect(jobStore.getJob(tenantA, job.id)?.status).toBe('verifying');
    expect(await deliverJob({ tenantId: tenantA }, { jobId: job.id, verification: {
      passed: true, criteria: [{ text: 'Both steps complete', status: 'met', evidence: '' }],
    } })).toHaveProperty('error');
    expect(jobStore.getJob(tenantA, job.id)?.status).toBe('verifying');
    const completed = jobStore.listTasks(tenantA, job.id);
    expect(completed).toHaveLength(2);
    expect(completed.every(task => task.status === 'completed' && task.output)).toBe(true);
    expect(await deliverJob({ tenantId: tenantB }, { jobId: job.id, verification: {
      passed: true, criteria: [{ text: 'Both steps complete', status: 'met', evidence: 'Not the owning tenant' }],
    } })).toHaveProperty('error');
    expect(jobStore.getJob(tenantA, job.id)?.status).toBe('verifying');
    const delivered = await deliverJob({ tenantId: tenantA }, { jobId: job.id, verification: {
      passed: true, criteria: [{ text: 'Both steps complete', status: 'met',
        evidence: `Persisted completed task records: ${completed.map(task => task.id).join(', ')}` }],
    } });
    expect(delivered).toMatchObject({ jobId: job.id, status: 'delivered', result: { passed: true } });
    expect(jobStore.getJob(tenantA, job.id)?.status).toBe('delivered');
  });
});
