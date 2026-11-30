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

describe('independent sharing lifecycle review', () => {
  it('does not inherit an old grant when a deleted session id is reused', async () => {
    expect((await grant()).statusCode).toBe(201);
    agentSessionStore.delete(conversation);
    agentSessionStore.upsert({
      tenantId: owner, conversationId: conversation, instanceId: instance,
      state: { id: conversation, status: 'completed', createdAt: Date.now(), updatedAt: Date.now(),
        messages: [{ role: 'user', content: 'NEW PRIVATE CONVERSATION' }] } as any,
      status: 'completed',
    });
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
  });
  it('does not inherit an old grant after expiry purge and session id reuse', async () => {
    expect((await grant()).statusCode).toBe(201);
    getDb().prepare('UPDATE agent_sessions SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), conversation);
    expect(agentSessionStore.get(owner, conversation)).toBeNull();
    agentSessionStore.upsert({
      tenantId: owner, conversationId: conversation, instanceId: instance,
      state: { id: conversation, status: 'completed', createdAt: Date.now(), updatedAt: Date.now(),
        messages: [{ role: 'user', content: 'NEW PRIVATE CONVERSATION' }] } as any,
      status: 'completed',
    });
    currentTenant = { id: recipient };
    expect((await app.inject({ method: 'GET', url: `/shared-sessions/${conversation}` })).statusCode).toBe(404);
  });
});
