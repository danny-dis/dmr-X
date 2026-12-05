import type { FastifyInstance } from 'fastify';
import {
  createSessionShare,
  getSharedSession,
  isValidSessionShareId,
  listSessionShares,
  revokeSessionShare,
} from '@dmr-x/agent-runtime';
import { agentPermissions } from '../middleware/agent-rbac.middleware.js';

function authenticatedTenant(request: any, reply: any): string | null {
  const tenantId = request.tenant?.id;
  if (typeof tenantId !== 'string' || !tenantId) {
    reply.code(401).send({ error: { message: 'Unauthorized' } });
    return null;
  }
  return tenantId;
}

function validPathIds(values: string[]): boolean {
  return values.every(isValidSessionShareId);
}

export async function agentSessionSharingRoutes(server: FastifyInstance): Promise<void> {
  server.addHook('preHandler', async (request, reply) => {
    const permission = request.method === 'GET' ? agentPermissions.read() : agentPermissions.update();
    return permission(request, reply);
  });

  server.post('/agents/:instanceId/sessions/:conversationId/shares', async (request, reply) => {
    const tenantId = authenticatedTenant(request, reply);
    if (!tenantId) return;
    const { instanceId, conversationId } = request.params as { instanceId: string; conversationId: string };
    if (!validPathIds([instanceId, conversationId])) return reply.code(404).send({ error: { message: 'Session not found' } });
    const body = request.body as any;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.recipientTenantId !== 'string' ||
        Object.keys(body).some((key) => !['recipientTenantId', 'expiresAt'].includes(key)) ||
        (body.expiresAt !== undefined && typeof body.expiresAt !== 'string')) {
      return reply.code(400).send({ error: { message: 'Invalid share request' } });
    }
    const grant = createSessionShare({
      ownerTenantId: tenantId,
      agentInstanceId: instanceId,
      conversationId,
      recipientTenantId: body.recipientTenantId,
      expiresAt: body.expiresAt,
    });
    if (!grant) return reply.code(400).send({ error: { message: 'Invalid recipient or expiry' } });
    return reply.code(201).send(grant);
  });

  server.get('/agents/:instanceId/sessions/:conversationId/shares', async (request, reply) => {
    const tenantId = authenticatedTenant(request, reply);
    if (!tenantId) return;
    const { instanceId, conversationId } = request.params as { instanceId: string; conversationId: string };
    if (!validPathIds([instanceId, conversationId])) return reply.code(404).send({ error: { message: 'Session not found' } });
    const grants = listSessionShares({ ownerTenantId: tenantId, agentInstanceId: instanceId, conversationId });
    if (!grants) return reply.code(404).send({ error: { message: 'Session not found' } });
    return reply.send(grants);
  });

  server.delete('/agents/:instanceId/sessions/:conversationId/shares/:recipientTenantId', async (request, reply) => {
    const tenantId = authenticatedTenant(request, reply);
    if (!tenantId) return;
    const { instanceId, conversationId, recipientTenantId } = request.params as {
      instanceId: string; conversationId: string; recipientTenantId: string;
    };
    if (!validPathIds([instanceId, conversationId, recipientTenantId])) return reply.code(404).send({ error: { message: 'Session not found' } });
    const revoked = revokeSessionShare({ ownerTenantId: tenantId, agentInstanceId: instanceId, conversationId, recipientTenantId });
    if (revoked === null) return reply.code(404).send({ error: { message: 'Session not found' } });
    return reply.send({ status: 'revoked' });
  });

  server.get('/shared-sessions/:conversationId', async (request, reply) => {
    const tenantId = authenticatedTenant(request, reply);
    if (!tenantId) return;
    const { conversationId } = request.params as { conversationId: string };
    if (!isValidSessionShareId(conversationId)) return reply.code(404).send({ error: { message: 'Session not found' } });
    const session = getSharedSession(tenantId, conversationId);
    if (!session) return reply.code(404).send({ error: { message: 'Session not found' } });
    return reply.send(session);
  });
}
