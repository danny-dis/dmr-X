import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { agentTeamService, AgentTeamValidationError, type AgentTeamMember, type AgentTeamStep } from '@dmr-x/agent-runtime';
import { agentPermissions } from '../middleware/agent-rbac.middleware.js';
import { jobQueue, JobQueueRefusalError } from '../lib/job-queue.js';
import { logger } from '@dmr-x/utils';

const MemberSchema = z.object({
  instanceId: z.string().min(1).max(200),
  role: z.string().trim().min(1).max(120),
});
const RosterSchema = z.array(MemberSchema).min(1).max(12);
const TeamCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  members: RosterSchema,
});
const TeamUpdateSchema = TeamCreateSchema.partial().refine((value) => Object.keys(value).length > 0, 'At least one field is required');
const StepSchema = z.object({
  memberInstanceId: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(300),
  instruction: z.string().max(10000).optional(),
  dependsOn: z.array(z.number().int().min(0).max(99)).max(100).optional(),
});
const TeamJobSchema = z.object({
  run: z.boolean().optional().default(false),
  brief: z.string().trim().min(1).max(10000),
  source: z.enum(['api', 'ui', 'mcp']).optional(),
  acceptanceCriteria: z.array(z.unknown()).max(100).optional(),
  budgetUsd: z.number().positive().optional(),
  budgetTokens: z.number().int().positive(),
  budgetDurationMs: z.number().int().positive(),
  deadlineAt: z.string().datetime().optional(),
  maxDepth: z.number().int().min(1).max(10).optional(),
  steps: z.array(StepSchema).min(1).max(100),
});

function invalid(reply: any, details?: unknown) {
  return reply.code(400).send({ error: { message: 'Invalid request', ...(details ? { details } : {}) } });
}
function failedValidation(reply: any, error: unknown) {
  if (error instanceof AgentTeamValidationError) return reply.code(400).send({ error: { message: error.message } });
  if (error instanceof JobQueueRefusalError) return reply.code(409).send({ error: { message: error.message } });
  logger.error({ err: error }, 'Agent team operation failed');
  return reply.code(500).send({ error: { message: 'Agent team operation failed' } });
}

// Tenant authentication represents the tenant owner explicitly; map that role
// to the existing admin permission set rather than inventing team permissions.
function teamPermission(factory: () => any) {
  const check = factory();
  return async (request: any, reply: any) => {
    const tenant = request.tenant;
    if (tenant?.role !== 'owner') return check(request, reply);
    request.tenant = { ...tenant, role: 'admin' };
    try {
      return await check(request, reply);
    } finally {
      request.tenant = tenant;
    }
  };
}

export function registerAgentTeamRoutes(server: FastifyInstance): void {
  server.post('/agent-teams', { preHandler: [teamPermission(agentPermissions.create)] }, async (request, reply) => {
    const parsed = TeamCreateSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    try {
      const tenant = (request as any).tenant;
      const team = agentTeamService.create(tenant.id, parsed.data as { name: string; description?: string; members: AgentTeamMember[] });
      return reply.code(201).send(team);
    } catch (error) {
      return failedValidation(reply, error);
    }
  });

  server.get('/agent-teams', { preHandler: [teamPermission(agentPermissions.read)] }, async (request, reply) => {
    return reply.send(agentTeamService.list((request as any).tenant.id));
  });

  server.get('/agent-teams/:teamId', { preHandler: [teamPermission(agentPermissions.read)] }, async (request, reply) => {
    const tenant = (request as any).tenant;
    const { teamId } = request.params as { teamId: string };
    const team = agentTeamService.get(tenant.id, teamId);
    if (!team) return reply.code(404).send({ error: { message: 'Agent team not found' } });
    return reply.send(team);
  });

  const updateHandler = async (request: any, reply: any) => {
    const tenant = request.tenant;
    const { teamId } = request.params as { teamId: string };
    const parsed = TeamUpdateSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    const current = agentTeamService.get(tenant.id, teamId);
    if (!current) return reply.code(404).send({ error: { message: 'Agent team not found' } });
    try {
      const team = agentTeamService.update(tenant.id, teamId, {
        name: parsed.data.name ?? current.name,
        description: parsed.data.description ?? current.description ?? undefined,
        members: (parsed.data.members ?? current.members) as AgentTeamMember[],
      });
      if (!team) return reply.code(404).send({ error: { message: 'Agent team not found' } });
      return reply.send(team);
    } catch (error) {
      return failedValidation(reply, error);
    }
  };
  server.patch('/agent-teams/:teamId', { preHandler: [teamPermission(agentPermissions.update)] }, updateHandler);
  server.put('/agent-teams/:teamId', { preHandler: [teamPermission(agentPermissions.update)] }, updateHandler);

  server.delete('/agent-teams/:teamId', { preHandler: [teamPermission(agentPermissions.delete)] }, async (request, reply) => {
    const tenant = (request as any).tenant;
    const { teamId } = request.params as { teamId: string };
    if (!agentTeamService.delete(tenant.id, teamId)) return reply.code(404).send({ error: { message: 'Agent team not found' } });
    return reply.code(204).send();
  });

  server.post('/agent-teams/:teamId/jobs', { preHandler: [teamPermission(agentPermissions.create)] }, async (request, reply) => {
    const parsed = TeamJobSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues);
    try {
      const tenant = (request as any).tenant;
      const materialize = (persist?: (jobId: string) => void) => agentTeamService.createJob(tenant.id, (request.params as { teamId: string }).teamId, {
        ...parsed.data,
        steps: parsed.data.steps as AgentTeamStep[],
      }, persist);
      const queued = parsed.data.run ? jobQueue.materializeAndEnqueue(tenant.id, materialize) : null;
      const result = parsed.data.run ? queued?.result : materialize();
      if (!result) return reply.code(404).send({ error: { message: 'Agent team not found' } });
      if (!parsed.data.run) return reply.code(201).send(result);
      return reply.code(202).send({ ...result, status: 'queued', queuePosition: queued!.enqueued.position, poll: `/v1/jobs/${result.job.id}` });
    } catch (error) {
      return failedValidation(reply, error);
    }
  });
}
