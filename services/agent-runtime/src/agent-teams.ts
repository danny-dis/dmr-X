import crypto from 'node:crypto';
import { getDb } from '@dmr-x/db';
import { jobStore, type Job, type JobTask } from './job.store.js';
import { findCycles, findMissingDependencies } from './job-scheduler.js';

export interface AgentTeamMember {
  instanceId: string;
  role: string;
}

export interface AgentTeam {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  members: AgentTeamMember[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentTeamStep {
  memberInstanceId: string;
  title: string;
  instruction?: string;
  dependsOn?: number[];
}

export interface CreateTeamJobInput {
  brief: string;
  source?: 'api' | 'ui' | 'mcp';
  acceptanceCriteria?: unknown[];
  budgetUsd?: number;
  budgetTokens: number;
  budgetDurationMs: number;
  deadlineAt?: string;
  maxDepth?: number;
  steps: AgentTeamStep[];
}

function ensureTable(): void {
  getDb().exec(`CREATE TABLE IF NOT EXISTS agent_teams (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    members TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
}

function rowToTeam(row: any): AgentTeam {
  let members: AgentTeamMember[] = [];
  try {
    const parsed = JSON.parse(row.members);
    if (Array.isArray(parsed)) members = parsed;
  } catch {
    members = [];
  }
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    description: row.description == null ? null : String(row.description),
    members,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function validateMembers(tenantId: string, members: AgentTeamMember[]): void {
  if (!Array.isArray(members) || members.length < 1 || members.length > 12) {
    throw new AgentTeamValidationError('Roster must contain between 1 and 12 members');
  }
  const ids = new Set<string>();
  const db = getDb();
  for (const member of members) {
    if (!member || typeof member.instanceId !== 'string' || member.instanceId.length < 1 || member.instanceId.length > 200) {
      throw new AgentTeamValidationError('Invalid roster member instance id');
    }
    if (ids.has(member.instanceId)) throw new AgentTeamValidationError('Roster member instances must be unique');
    ids.add(member.instanceId);
    if (typeof member.role !== 'string' || !member.role.trim() || member.role.trim().length > 120) {
      throw new AgentTeamValidationError('Member role must be a non-empty label of at most 120 characters');
    }
    const instance = db.prepare(`SELECT i.id
      FROM agent_instances i
      JOIN agent_definitions d ON d.id = i.agent_definition_id
      WHERE i.id = ? AND i.tenant_id = ? AND d.tenant_id = ?
        AND i.status = 'active' AND i.access_scope = 'tenant' AND d.visibility != 'shared'`).get(member.instanceId, tenantId, tenantId);
    if (!instance) throw new AgentTeamValidationError('Roster contains an unavailable or non-owned agent instance');
  }
}

export class AgentTeamValidationError extends Error {}

export class AgentTeamService {
  create(tenantId: string, input: { name: string; description?: string; members: AgentTeamMember[] }): AgentTeam {
    ensureTable();
    const name = input.name.trim();
    if (!name || name.length > 120) throw new AgentTeamValidationError('Team name must be between 1 and 120 characters');
    if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 2000)) {
      throw new AgentTeamValidationError('Invalid team description');
    }
    validateMembers(tenantId, input.members);
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    getDb().prepare(`INSERT INTO agent_teams (id, tenant_id, name, description, members, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, tenantId, name, input.description?.trim() || null, JSON.stringify(input.members), now, now);
    return this.get(tenantId, id)!;
  }

  list(tenantId: string): AgentTeam[] {
    ensureTable();
    return (getDb().prepare('SELECT * FROM agent_teams WHERE tenant_id = ? ORDER BY created_at DESC').all(tenantId) as any[]).map(rowToTeam);
  }

  get(tenantId: string, id: string): AgentTeam | null {
    ensureTable();
    const row = getDb().prepare('SELECT * FROM agent_teams WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any;
    return row ? rowToTeam(row) : null;
  }

  update(tenantId: string, id: string, input: { name: string; description?: string; members: AgentTeamMember[] }): AgentTeam | null {
    const current = this.get(tenantId, id);
    if (!current) return null;
    const name = input.name.trim();
    if (!name || name.length > 120) throw new AgentTeamValidationError('Team name must be between 1 and 120 characters');
    if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 2000)) {
      throw new AgentTeamValidationError('Invalid team description');
    }
    validateMembers(tenantId, input.members);
    getDb().prepare(`UPDATE agent_teams SET name = ?, description = ?, members = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?`).run(name, input.description?.trim() || null, JSON.stringify(input.members), new Date().toISOString(), id, tenantId);
    return this.get(tenantId, id);
  }

  delete(tenantId: string, id: string): boolean {
    ensureTable();
    return getDb().prepare('DELETE FROM agent_teams WHERE id = ? AND tenant_id = ?').run(id, tenantId).changes > 0;
  }

  createJob(tenantId: string, teamId: string, input: CreateTeamJobInput, persistRunIntent?: (jobId: string) => void): { job: Job; tasks: JobTask[] } | null {
    if (typeof input.brief !== 'string' || !input.brief.trim() || input.brief.length > 10000) throw new AgentTeamValidationError('Job brief is required');
    if (!Number.isSafeInteger(input.budgetTokens) || input.budgetTokens <= 0 || !Number.isSafeInteger(input.budgetDurationMs) || input.budgetDurationMs <= 0) throw new AgentTeamValidationError('Positive safe-integer job budgets are required');
    if (input.budgetUsd !== undefined && (!Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0)) throw new AgentTeamValidationError('A positive finite money budget is required');
    const team = this.get(tenantId, teamId);
    if (!team) return null;
    // Revalidate at materialization: a roster is a convenience snapshot, not an authorization grant.
    validateMembers(tenantId, team.members);
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 100) {
      throw new AgentTeamValidationError('Plan must contain between 1 and 100 steps');
    }
    const members = new Set(team.members.map((member) => member.instanceId));
    const stepIds = input.steps.map(() => crypto.randomUUID());
    const tasks: JobTask[] = input.steps.map((step, seq) => {
      if (!step || !members.has(step.memberInstanceId)) throw new AgentTeamValidationError('Every step must reference a current team member');
      if (typeof step.title !== 'string' || !step.title.trim() || step.title.length > 300) throw new AgentTeamValidationError('Step title is required');
      if (step.instruction !== undefined && (typeof step.instruction !== 'string' || step.instruction.length > 10000)) {
        throw new AgentTeamValidationError('Invalid step instruction');
      }
      const deps = step.dependsOn ?? [];
      if (!Array.isArray(deps) || deps.some((dep) => !Number.isInteger(dep) || dep < 0 || dep >= input.steps.length) || new Set(deps).size !== deps.length) {
        throw new AgentTeamValidationError('Step dependencies must be unique valid step indexes');
      }
      return {
        id: stepIds[seq], jobId: '', seq, title: step.title.trim(), description: step.instruction?.trim() || step.title.trim(),
        assignedInstanceId: step.memberInstanceId, status: 'pending', dependsOn: deps.map((dep) => stepIds[dep]),
        attempt: 0, maxRetries: 3, createdAt: '', updatedAt: '',
      };
    });
    if (findMissingDependencies(tasks).length) throw new AgentTeamValidationError('Plan contains missing dependencies');
    if (findCycles(tasks).length) throw new AgentTeamValidationError('Plan contains a dependency cycle');

    const jobId = crypto.randomUUID();
    const db = getDb();
    const result = db.transaction(() => {
      const job = jobStore.createJob({
        id: jobId, tenantId, source: input.source ?? 'api', brief: input.brief,
        acceptanceCriteria: input.acceptanceCriteria, budgetUsd: input.budgetUsd,
        budgetTokens: input.budgetTokens, budgetDurationMs: input.budgetDurationMs,
        deadlineAt: input.deadlineAt, maxDepth: input.maxDepth ?? 3, pinAgents: true,
        plan: { team: { id: team.id, name: team.name, members: team.members.map((member) => ({ ...member })) } },
      });
      const createdTasks = input.steps.map((step, seq) => jobStore.createTask({
        id: stepIds[seq], jobId, seq, title: step.title.trim(), description: step.instruction?.trim() || step.title.trim(),
        assignedInstanceId: step.memberInstanceId, status: 'pending', dependsOn: tasks[seq].dependsOn,
      }));
      // A refused run intent must roll back the job and every task as well.
      persistRunIntent?.(jobId);
      return { job, tasks: createdTasks };
    });
    return result;
  }
}

export const agentTeamService = new AgentTeamService();
