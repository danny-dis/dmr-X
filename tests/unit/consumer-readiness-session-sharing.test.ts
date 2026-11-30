import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentSessionStore } from '@dmr-x/agent-runtime';
import { agentSessionSharingRoutes } from '../../apps/gateway/src/routes/agent-session-sharing.routes.js';

let initDb: () => Promise<unknown>;
let getDb: () => any;
let closeDb: () => Promise<unknown>;
let tmpDir: string;
let app: FastifyInstance;
let currentTenant: { id: string } | undefined;

const owner = 'share-owner';
const recipient = 'share-reader';
const outsider = 'share-outsider';
const instance = 'share-agent';
const conversation = 'share-conversation';

beforeAll(async () => {
  const db = await import('@dmr-x/db');
  initDb = db.initDb;
  getDb = db.getDb;
  closeDb = db.closeDb;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmr-x-session-sharing-'));
  process.env.DMRX_DATA_DIR = tmpDir;
  try { await closeDb(); } catch { /* first test */ }
  await initDb();
});

afterAll(async () => {
  await app?.close();
  try { await closeDb(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await app?.close();
  const db = getDb();
  try { db.exec('DELETE FROM agent_session_shares;'); } catch { /* sharing table is lazily created on first use */ }
  db.exec('DELETE FROM agent_sessions; DELETE FROM agent_instances; DELETE FROM agent_definitions; DELETE FROM tenants;');
  for (const id of [owner, recipient, outsider]) db.prepare('INSERT INTO tenants (id, name) VALUES (?, ?)').run(id, id);
  db.prepare('INSERT INTO agent_definitions (id, tenant_id, name) VALUES (?, ?, ?)').run('share-definition', owner, 'Share agent');
  db.prepare('INSERT INTO agent_instances (id, agent_definition_id, tenant_id) VALUES (?, ?, ?)').run(instance, 'share-definition', owner);
  const state = {
    id: conversation,
    status: 'completed',
    createdAt: Date.parse('2025-01-01T00:00:00.000Z'),
    updatedAt: Date.parse('2025-01-02T00:00:00.000Z'),
    messages: [
      { role: 'system', content: 'private system prompt' },
      { role: 'user', content: 'ordinary request' },
      { role: 'assistant', content: [{ type: 'text', text: 'safe answer' }, { type: 'image', url: 'secret' }] },
      { role: 'assistant', content: 'ignored tool result', tool_calls: [{ id: 'secret' }] },
      { role: 'tool', content: 'private tool output' },
      { role: 'assistant', content: { unknown: 'do not stringify' } },
    ],
  };
  agentSessionStore.upsert({
    tenantId: owner, conversationId: conversation, instanceId: instance,
    state: state as any, status: 'completed',
  });
  currentTenant = { id: owner };
  app = Fastify({ logger: false });
  app.addHook('preHandler', async (request) => {
    (request as any).tenant = currentTenant ? { role: 'admin', ...currentTenant } : undefined;
  });
  await app.register(agentSessionSharingRoutes);
  await app.ready();
});

function futureExpiry(days = 1) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function grant(expiresAt = futureExpiry()) {
  return app.inject({
    method: 'POST', url: `/agents/${instance}/sessions/${conversation}/shares`,
    payload: { recipientTenantId: recipient, expiresAt },
  });
}

describe('opt-in read-only agent session sharing', () => {
  it('lets the exact owner grant one tenant a sanitized read-only view', async () => {
    const created = await grant();
    expect(created.statusCode).toBe(201);
    currentTenant = { id: recipient };
    const response = await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: conversation, agentInstanceId: instance, status: 'completed',
      createdAt: expect.any(String), updatedAt: expect.any(String),
      messages: [
        { role: 'user', content: 'ordinary request' },
        { role: 'assistant', content: 'safe answer' },
      ],
    });
    expect(JSON.stringify(response.json())).not.toMatch(/system prompt|tool result|private tool|secret|unknown/);
    expect((await app.inject({ method: 'POST', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
  });

  it('denies an authenticated non-recipient and unauthenticated callers uniformly', async () => {
    await grant();
    currentTenant = { id: outsider };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
    currentTenant = undefined;
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(401);
  });

  it('allows only the owner exact instance to grant, list, and revoke', async () => {
    currentTenant = { id: recipient };
    expect((await grant()).statusCode).toBe(400);
    currentTenant = { id: owner };
    expect((await app.inject({ method: 'POST', url: `/agents/not-the-agent/sessions/${conversation}/shares`, payload: { recipientTenantId: recipient } })).statusCode).toBe(400);
    expect((await grant()).statusCode).toBe(201);
    const listed = await app.inject({ method: 'GET', url: `/agents/${instance}/sessions/${conversation}/shares` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual([{ recipientTenantId: recipient, expiresAt: expect.any(String), createdAt: expect.any(String) }]);
    expect((await app.inject({ method: 'DELETE', url: `/agents/${instance}/sessions/${conversation}/shares/${recipient}` })).statusCode).toBe(200);
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
  });

  it('validates real different recipient tenants, valid bounded IDs, and expiry <= 30 days', async () => {
    expect((await app.inject({ method: 'POST', url: `/agents/${instance}/sessions/${conversation}/shares`, payload: { recipientTenantId: owner } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/agents/${instance}/sessions/${conversation}/shares`, payload: { recipientTenantId: 'not-a-real-tenant' } })).statusCode).toBe(400);
    expect((await grant(new Date(Date.now() - 1000).toISOString())).statusCode).toBe(400);
    expect((await grant(futureExpiry(31))).statusCode).toBe(400);
    expect([400, 404, 414]).toContain((await app.inject({ method: 'POST', url: `/agents/${'x'.repeat(300)}/sessions/${conversation}/shares`, payload: { recipientTenantId: recipient } })).statusCode);
  });

  it('expires grants and rechecks that the session still exists after reopening the store', async () => {
    const expiring = await grant(new Date(Date.now() + 40).toISOString());
    expect(expiring.statusCode).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 60));
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
    currentTenant = { id: owner };
    expect((await grant()).statusCode).toBe(201);
    await closeDb();
    await initDb();
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(200);
    currentTenant = { id: owner };
    agentSessionStore.delete(conversation);
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
  });

  it('requires existing read/update roles for shared-session access and grant management', async () => {
    currentTenant = { id: owner, role: 'viewer' };
    expect((await grant()).statusCode).toBe(403);
    currentTenant = { id: owner, role: 'developer' };
    expect((await grant()).statusCode).toBe(201);
    currentTenant = { id: recipient, role: 'viewer' };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST',
      url: `/agents/${instance}/sessions/${conversation}/shares`,
      payload: { recipientTenantId: outsider },
    })).statusCode).toBe(403);
  });

  it('does not disclose unshared, wrong-instance, malformed, or expired sessions', async () => {
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
    currentTenant = { id: owner };
    expect((await app.inject({
      method: 'POST',
      url: `/agents/wrong-instance/sessions/${conversation}/shares`,
      payload: { recipientTenantId: recipient },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST',
      url: `/agents/${instance}/sessions/${conversation}/shares`,
      payload: ['not-an-object'],
    })).statusCode).toBe(400);
    expect((await grant()).statusCode).toBe(201);
    getDb().prepare('UPDATE agent_sessions SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), conversation);
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
  });
});
