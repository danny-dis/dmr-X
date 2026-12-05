import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createAgentConcurrencyGuard } from '../../apps/gateway/src/middleware/agent-concurrency.middleware.js';
const f = vi.hoisted(() => ({ sessions: new Map<string, any>(), upsert: vi.fn() }));
vi.mock('@dmr-x/agent-runtime', () => ({
  agentRuntimeService: { loadContext: async (id: string, tenant: string) => ({ instanceId: id, tenantId: tenant, definition: { id: 'def-' + id } }) },
  agentSessionStore: {
    get: (tenant: string, conversation: string) => f.sessions.get(tenant + ':' + conversation),
    getOwnership: (conversationId: string) => {
      for (const [key, row] of f.sessions.entries()) {
        if (row.state?.id === conversationId || key.endsWith(':' + conversationId)) {
          return { tenantId: key.split(':')[0], agentInstanceId: row.agentInstanceId, agentDefinitionId: row.agentDefinitionId };
        }
      }
      return null;
    },
    upsert: (row: any) => { f.upsert(row); f.sessions.set(row.tenantId + ':' + row.conversationId, { ...row, agentInstanceId: row.instanceId }); },
  },
}));
import { agentChatRoutes } from '../../apps/gateway/src/routes/agent-chat.routes.js';

let app: FastifyInstance;
let release: () => void;
let active: Promise<any>;
let finished = false;
const headers = { authorization: 'Bearer synthetic-a' };
const cancel = '/v1/agents/one/chat/conversation/cancel';
beforeEach(async () => {
  f.sessions.clear(); f.upsert.mockClear(); finished = false;
  f.sessions.set('a:conversation', { agentInstanceId: 'one', agentDefinitionId: 'def-one', state: { id: 'conversation', messages: [], status: 'in_progress', createdAt: 1, updatedAt: 1 } });
  app = Fastify(); app.decorate('router', {});
  // Explicit fixture auth; production auth and route tenant checks remain unchanged.
  app.addHook('onRequest', async (request, reply) => {
    const key = request.headers.authorization;
    if (key !== 'Bearer synthetic-a' && key !== 'Bearer synthetic-b') return reply.code(401).send({ error: 'Unauthorized' });
    (request as any).tenant = { id: key === 'Bearer synthetic-a' ? 'a' : 'b' };
  });
  const guard = createAgentConcurrencyGuard({ defaultLimit: 1 });
  app.addHook('preHandler', (request, reply, done) => { if (!guard.guard(request, reply)) return; done(); });
  await app.register(agentChatRoutes, { prefix: '/v1' });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  app.post('/v1/agentic/hold', async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); finished = true; return { ok: true }; });
  app.post('/v1/agents/:instanceId/chat/:conversationId/cancel/extra', async () => ({ unexpected: true }));
  app.get('/v1/agents/:instanceId/chat/:conversationId/cancel', async () => ({ unexpected: true }));
  await app.ready();
  active = app.inject({ method: 'POST', url: '/v1/agentic/hold', headers }).then(r => r);
  await started;
});
afterEach(async () => { release?.(); await active; await app.close(); });

describe('cancellation control admission at inference capacity one', () => {
  it('reaches the real cancel handler and reads back persisted status without freeing or aborting the held slot', async () => {
    const response = await app.inject({ method: 'POST', url: cancel + '?probe=1', headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'cancelled', conversationId: 'conversation' });
    expect(f.sessions.get('a:conversation').status).toBe('interrupted');
    expect(f.upsert).toHaveBeenCalledTimes(1);
    // This synthetic hold is unrelated to this session, so it must remain running.
    expect(finished).toBe(false);
    const next = await app.inject({ method: 'POST', url: '/v1/agentic/hold', headers });
    expect(next.statusCode).toBe(429);
    expect(next.json().error.code).toBe('agent_concurrency_limit');
    release(); await active;
    const again = await app.inject({ method: 'POST', url: cancel, headers });
    expect(again.statusCode).toBe(200);
  });

  it('keeps authentication ahead of the control exemption', async () => {
    const response = await app.inject({ method: 'POST', url: cancel });
    expect(response.statusCode).toBe(401); expect(f.upsert).not.toHaveBeenCalled();
  });

  it('does not let an authenticated different tenant cancel the session', async () => {
    const response = await app.inject({ method: 'POST', url: cancel, headers: { authorization: 'Bearer synthetic-b' } });
    expect(response.statusCode).toBe(404); expect(f.upsert).not.toHaveBeenCalled();
    expect(f.sessions.get('a:conversation').state.status).toBe('in_progress');
  });

  it('does not let a sibling instance cancel the session', async () => {
    const response = await app.inject({ method: 'POST', url: '/v1/agents/two/chat/conversation/cancel', headers });
    expect(response.statusCode).toBe(404); expect(f.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/v1/agents/one/chat/conversation/cancel/extra'],
    ['GET', cancel],
    ['POST', '/v1/agents/one/chat/conversation/resume'],
    ['POST', '/v1/agents/one/chat'],
  ] as const)('does not exempt %s %s from inference admission', async (method, url) => {
    const response = await app.inject({ method, url, headers });
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('1');
    expect(f.upsert).not.toHaveBeenCalled();
  });
});
