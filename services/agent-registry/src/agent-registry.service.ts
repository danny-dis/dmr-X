import crypto from 'node:crypto';
import { getDb } from '@dmr-x/db';
import { logger } from '@dmr-x/utils';

import type {
  AgentDefinitionCreate,
  AgentDefinitionUpdate,
  AgentInstanceCreateInput,
  AgentInstanceRuntimeUpdate,
  AgentRuntimeMode,
  AgentAccessScope,
  AgentLifecyclePolicy,
  AgentLifecycleState,
  AgentListingCreate,
  AgentRatingCreate,
  AgentListQuery,
  MarketplaceQuery,
  AgentImportResult,
  AgentCapabilities,
} from './agent-schema.js';

import {
  parseAgentMdBatch,
  fetchGitHubRepoMdFiles,
  extractZipMdFiles,
} from './agent-config-loader.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentDefinition {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  humanName?: string | null;
  version: string;
  systemPrompt: string | null;
  personality: string | null;
  preferredModel: string | null;
  modelTier: string;
  allowedTools: string[];
  customTools: Array<{ name: string; description: string; parameters?: Record<string, unknown> }>;
  workflow: Record<string, unknown> | null;
  triggers: Array<Record<string, unknown>>;
  visibility: string;
  tags: string[];
  category: string | null;
  icon: string | null;
  skills?: string[];
  skillNudgeInterval?: number;
  verifyOnStop?: boolean;
  planMode?: boolean;
  historyCompaction?: boolean;
  /** Opt-in: per-agent compaction thresholds (loop engine falls back to defaults). */
  compactionThreshold?: number;
  compactionKeepRecent?: number;
  /** Opt-in: route the agent's per-turn model calls through the godmode wrap. */
  godmodeWrap?: boolean;
  /** Structured capability declaration, consumed by the Receptionist matcher. */
  capabilities?: Partial<AgentCapabilities>;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentInstance {
  id: string;
  agentDefinitionId: string;
  tenantId: string;
  status: string;
  configOverride: Record<string, unknown>;
  runtimeMode: AgentRuntimeMode;
  accessScope: AgentAccessScope;
  lifecycleState: AgentLifecycleState;
  lifecyclePolicy: AgentLifecyclePolicy;
  lastActivityAt: string | null;
  lastHeartbeatAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * An instance joined to its parent definition's display fields and a rollup of
 * its executions — what a list view needs to render a card without an extra
 * request per row. Returned by `listInstances`.
 */
export interface AgentInstanceDetail extends AgentInstance {
  definitionName: string | null;
  definitionHumanName: string | null;
  definitionDescription: string | null;
  definitionCategory: string | null;
  definitionIcon: string | null;
  definitionModelTier: string | null;
  /** Parsed capability declaration from the parent definition (see AgentCapabilitiesSchema). */
  definitionCapabilities?: Partial<AgentCapabilities>;
  /** Tags from the parent definition, used by capability matching. */
  definitionTags?: string[];
  executionCount: number;
  lastExecutionAt: string | null;
  /** Cents, matching agent_executions.cost_cents. */
  costCents24h: number;
}

/**
 * Parse a JSON column that is expected to hold a particular shape, falling back
 * rather than throwing.
 *
 * Step rows are audit records: a single corrupt value should degrade that one
 * field, not blow up the whole trace the operator opened the page to read.
 */
function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * System-owned agent names start with `__` (e.g. `__receptionist`). These
 * definitions back platform plumbing and must not be deleted or renamed —
 * jobs and tasks reference them by name.
 */
export const SYSTEM_AGENT_PREFIX = '__';
export function isSystemAgentName(name: string | null | undefined): boolean {
  return typeof name === 'string' && name.startsWith(SYSTEM_AGENT_PREFIX);
}

export const DEFAULT_PERSISTENT_LIFECYCLE_POLICY: AgentLifecyclePolicy = {
  maxTtlMs: null,
  idleTimeoutMs: null,
  maxBudgetCents: null,
};

export const DEFAULT_EPHEMERAL_LIFECYCLE_POLICY: AgentLifecyclePolicy = {
  maxTtlMs: 30 * 60 * 1000,
  idleTimeoutMs: 5 * 60 * 1000,
  maxBudgetCents: 100,
};

const INSTANCE_LIFECYCLE_TRANSITIONS: Record<AgentLifecycleState, readonly AgentLifecycleState[]> = {
  registered: ['provisioned', 'retired'],
  provisioned: ['ready', 'retired'],
  ready: ['running', 'paused', 'draining', 'stopped', 'retired'],
  running: ['ready', 'paused', 'draining', 'stopped'],
  paused: ['ready', 'running', 'stopped', 'retired'],
  draining: ['stopped', 'retired'],
  stopped: ['ready', 'retired'],
  retired: [],
};

export function canTransitionInstanceLifecycle(
  from: AgentLifecycleState,
  to: AgentLifecycleState,
): boolean {
  return INSTANCE_LIFECYCLE_TRANSITIONS[from]?.includes(to) ?? false;
}

function normalizedLifecyclePolicy(
  runtimeMode: AgentRuntimeMode,
  policy?: AgentLifecyclePolicy,
): AgentLifecyclePolicy {
  const defaults = runtimeMode === 'ephemeral'
    ? DEFAULT_EPHEMERAL_LIFECYCLE_POLICY
    : DEFAULT_PERSISTENT_LIFECYCLE_POLICY;
  return {
    ...defaults,
    ...(policy ?? {}),
  };
}

export interface AgentExecution {
  id: string;
  agentInstanceId: string;
  tenantId: string;
  input: string | null;
  output: string | null;
  toolsUsed: string[];
  modelUsed: string | null;
  inputTokens: number;
  outputTokens: number;
  costCents: number;
  durationMs: number;
  status: string;
  error: string | null;
  createdAt: string;
  /** Deterministic scheduled-occurrence key (`<jobId>:<claimed next_run_at>`), or null. */
  occurrenceKey: string | null;
}

export interface AgentEvaluation {
  id: string;
  agentInstanceId: string;
  tenantId: string;
  executionId: string;
  status: string;
  toolSuccessRate: number;
  budgetAdherence: number;
  turnEfficiency: number;
  score: number;
  breakdown: Record<string, unknown>;
  createdAt: string;
}

export interface AgentListing {
  id: string;
  agentDefinitionId: string;
  publisherTenantId: string;
  title: string;
  description: string | null;
  longDescription: string | null;
  category: string | null;
  tags: string[];
  icon: string | null;
  screenshots: string[];
  rating: number;
  ratingCount: number;
  installCount: number;
  priceCents: number;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentInstall {
  id: string;
  listingId: string;
  tenantId: string;
  agentInstanceId: string;
  installedAt: string;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class AgentRegistryService {
  // ── Agent Definitions ─────────────────────────────────────────────────────

  async createDefinition(tenantId: string, input: AgentDefinitionCreate): Promise<AgentDefinition> {
    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO agent_definitions (
        id, tenant_id, name, description, version, system_prompt,
        personality, preferred_model, model_tier, allowed_tools, custom_tools,
        workflow, triggers, visibility, tags, category, icon, skills, human_name,
        skill_nudge_interval, verify_on_stop, plan_mode, history_compaction,
        compaction_threshold, compaction_keep_recent,
        godmode_wrap, capabilities, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      tenantId,
      input.name,
      input.description ?? null,
      input.version ?? '1.0.0',
      input.systemPrompt ?? null,
      input.personality ?? null,
      input.preferredModel ?? null,
      input.modelTier ?? 'auto',
      JSON.stringify(input.allowedTools ?? []),
      JSON.stringify(input.customTools ?? []),
      input.workflow ? JSON.stringify(input.workflow) : null,
      JSON.stringify(input.triggers ?? []),
      input.visibility ?? 'private',
      JSON.stringify(input.tags ?? []),
      input.category ?? null,
      input.icon ?? null,
      JSON.stringify(input.skills ?? []),
      input.humanName ?? null,
      input.skillNudgeInterval ?? 8,
      input.verifyOnStop ? 1 : 0,
      input.planMode ? 1 : 0,
      input.historyCompaction ? 1 : 0,
      input.compactionThreshold ?? null,
      input.compactionKeepRecent ?? null,
      input.godmodeWrap ? 1 : 0,
      input.capabilities ? JSON.stringify(input.capabilities) : null,
      now,
      now,
    );

    logger.info({ id, tenantId, name: input.name }, 'Agent definition created');
    const created = await this.getDefinition(id);
    if (!created) throw new Error('Failed to retrieve created agent definition');
    return created;
  }

  async getDefinition(id: string): Promise<AgentDefinition | null> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM agent_definitions WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.rowToDefinition(row);
  }

  /** Explicit grants share the definition only; all executions stay recipient-owned. */
  async shareDefinition(id: string, ownerTenantId: string, recipientTenantId: string, permission: 'read' | 'run'): Promise<boolean> {
    const db = getDb();
    if (permission !== 'read' && permission !== 'run') return false;
    const definition = await this.getDefinition(id);
    if (!definition || definition.tenantId !== ownerTenantId || ownerTenantId === recipientTenantId) return false;
    if (!db.prepare('SELECT id FROM tenants WHERE id = ?').get(recipientTenantId)) return false;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO agent_definition_shares (agent_definition_id, recipient_tenant_id, permission, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(agent_definition_id, recipient_tenant_id)
      DO UPDATE SET permission = excluded.permission, updated_at = excluded.updated_at`).run(id, recipientTenantId, permission, now, now);
    return true;
  }

  async revokeDefinitionShare(id: string, ownerTenantId: string, recipientTenantId: string): Promise<boolean> {
    const definition = await this.getDefinition(id);
    if (!definition || definition.tenantId !== ownerTenantId) return false;
    getDb().prepare('DELETE FROM agent_definition_shares WHERE agent_definition_id = ? AND recipient_tenant_id = ?').run(id, recipientTenantId);
    return true;
  }

  async canAccessDefinition(id: string, tenantId: string, permission: 'read' | 'run' = 'read'): Promise<boolean> {
    if (permission !== 'read' && permission !== 'run') return false;
    return !!getDb().prepare(`SELECT d.id FROM agent_definitions d WHERE d.id = ? AND
      (d.tenant_id = ? OR EXISTS (SELECT 1 FROM agent_definition_shares s
        WHERE s.agent_definition_id = d.id AND s.recipient_tenant_id = ?
        AND (? = 'read' OR s.permission = 'run')))`)
      .get(id, tenantId, tenantId, permission);
  }

  async listSharedDefinitions(tenantId: string): Promise<AgentDefinition[]> {
    const rows = getDb().prepare(`SELECT d.* FROM agent_definitions d
      JOIN agent_definition_shares s ON s.agent_definition_id = d.id
      WHERE s.recipient_tenant_id = ? ORDER BY d.updated_at DESC`).all(tenantId) as any[];
    return rows.map(row => this.rowToDefinition(row));
  }

  /** Look up a definition by tenant + id or name. Returns null if not found. */
  async getDefinitionByName(tenantId: string, ref: string): Promise<AgentDefinition | null> {
    const db = getDb();
    const row = db.prepare(
      'SELECT * FROM agent_definitions WHERE tenant_id = ? AND (id = ? OR name = ?)'
    ).get(tenantId, ref, ref) as any;
    if (!row) return null;
    return this.rowToDefinition(row);
  }

  async listDefinitions(tenantId: string, query: AgentListQuery): Promise<{ items: AgentDefinition[]; total: number }> {
    const db = getDb();
    const conditions = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (query.visibility) {
      conditions.push('visibility = ?');
      params.push(query.visibility);
    }
    if (query.category) {
      conditions.push('category = ?');
      params.push(query.category);
    }
    if (query.tag) {
      // SQLite JSON: use LIKE for tag search
      conditions.push("tags LIKE ?");
      params.push(`%${query.tag}%`);
    }
    if (query.search) {
      conditions.push("(name LIKE ? OR description LIKE ?)");
      params.push(`%${query.search}%`, `%${query.search}%`);
    }

    const limit = query.limit ?? 20;
    const page = query.page ?? 1;
    const offset = (page - 1) * limit;

    const where = conditions.join(' AND ');

    const countRow = db.prepare(`SELECT COUNT(*) as total FROM agent_definitions WHERE ${where}`).get(...params) as any;
    const total = countRow?.total ?? 0;

    const rows = db.prepare(
      `SELECT * FROM agent_definitions WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`
    ).all(...params, limit, offset) as any[];

    return {
      items: rows.map((r) => this.rowToDefinition(r)),
      total,
    };
  }

  async updateDefinition(id: string, tenantId: string, input: AgentDefinitionUpdate): Promise<AgentDefinition | null> {
    const db = getDb();
    const existing = await this.getDefinition(id);
    if (!existing || existing.tenantId !== tenantId) return null;

    // System-owned agents (name starts with `__`) are immutable in identity:
    // renaming one would orphan every job/task that references it by name.
    if (input.name !== undefined && input.name !== existing.name && isSystemAgentName(existing.name)) {
      return null;
    }

    const updates: string[] = [];
    const params: unknown[] = [];

    if (input.name !== undefined) { updates.push('name = ?'); params.push(input.name); }
    if (input.description !== undefined) { updates.push('description = ?'); params.push(input.description); }
    if (input.version !== undefined) { updates.push('version = ?'); params.push(input.version); }
    if (input.systemPrompt !== undefined) { updates.push('system_prompt = ?'); params.push(input.systemPrompt); }
    if (input.personality !== undefined) { updates.push('personality = ?'); params.push(input.personality); }
    if (input.preferredModel !== undefined) { updates.push('preferred_model = ?'); params.push(input.preferredModel); }
    if (input.modelTier !== undefined) { updates.push('model_tier = ?'); params.push(input.modelTier); }
    if (input.allowedTools !== undefined) { updates.push('allowed_tools = ?'); params.push(JSON.stringify(input.allowedTools)); }
    if (input.customTools !== undefined) { updates.push('custom_tools = ?'); params.push(JSON.stringify(input.customTools)); }
    if (input.workflow !== undefined) { updates.push('workflow = ?'); params.push(input.workflow ? JSON.stringify(input.workflow) : null); }
    if (input.triggers !== undefined) { updates.push('triggers = ?'); params.push(JSON.stringify(input.triggers)); }
    if (input.visibility !== undefined) { updates.push('visibility = ?'); params.push(input.visibility); }
    if (input.tags !== undefined) { updates.push('tags = ?'); params.push(JSON.stringify(input.tags)); }
    if (input.category !== undefined) { updates.push('category = ?'); params.push(input.category); }
    if (input.icon !== undefined) { updates.push('icon = ?'); params.push(input.icon); }
    if (input.humanName !== undefined) { updates.push('human_name = ?'); params.push(input.humanName); }
    if (input.skills !== undefined) { updates.push('skills = ?'); params.push(JSON.stringify(input.skills)); }
    if (input.skillNudgeInterval !== undefined) { updates.push('skill_nudge_interval = ?'); params.push(input.skillNudgeInterval); }
    if (input.verifyOnStop !== undefined) { updates.push('verify_on_stop = ?'); params.push(input.verifyOnStop ? 1 : 0); }
    if (input.planMode !== undefined) { updates.push('plan_mode = ?'); params.push(input.planMode ? 1 : 0); }
    if (input.historyCompaction !== undefined) { updates.push('history_compaction = ?'); params.push(input.historyCompaction ? 1 : 0); }
    if (input.compactionThreshold !== undefined) { updates.push('compaction_threshold = ?'); params.push(input.compactionThreshold); }
    if (input.compactionKeepRecent !== undefined) { updates.push('compaction_keep_recent = ?'); params.push(input.compactionKeepRecent); }
    if (input.godmodeWrap !== undefined) { updates.push('godmode_wrap = ?'); params.push(input.godmodeWrap ? 1 : 0); }
    if (input.capabilities !== undefined) {
      updates.push('capabilities = ?');
      params.push(input.capabilities ? JSON.stringify(input.capabilities) : null);
    }

    if (updates.length === 0) return existing;

    updates.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);

    db.prepare(`UPDATE agent_definitions SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    logger.info({ id, tenantId }, 'Agent definition updated');
    return this.getDefinition(id);
  }

  async deleteDefinition(id: string, tenantId: string): Promise<boolean> {
    const db = getDb();
    const existing = await this.getDefinition(id);
    if (!existing || existing.tenantId !== tenantId) return false;
    // System-owned agents (name starts with `__`) are not deletable — they
    // back platform plumbing (e.g. the __receptionist coordinator).
    if (isSystemAgentName(existing.name)) return false;

    db.prepare('DELETE FROM agent_definitions WHERE id = ?').run(id);
    logger.info({ id, tenantId }, 'Agent definition deleted');
    return true;
  }

  /**
   * Bulk-import agent definitions and automatically deploy an instance for
   * each so they are ready to call immediately. Visibility is forced to
   * 'public' regardless of per-definition value.
   *
   * On name collision, `onDuplicate` decides:
   *   'skip'   (default) leave the existing agent alone and import nothing
   *   'rename' import a copy with a numeric suffix, e.g. "Historian (1)"
   *
   * Skip is the default because importing a repository is normally a sync,
   * not an append. Renaming meant re-running the same import multiplied every
   * agent: four runs of a 271-agent repository left 1084 deployed instances.
   */
  async importAgents(
    tenantId: string,
    definitions: AgentDefinitionCreate[],
    options: { modelTier?: string; onDuplicate?: 'skip' | 'rename' } = {},
  ): Promise<AgentImportResult> {
    const visibility = 'public'; // forced per import policy
    const modelTier = options.modelTier ?? 'auto';
    const onDuplicate = options.onDuplicate ?? 'skip';
    const imported: AgentImportResult['agents'] = [];
    const errors: AgentImportResult['errors'] = [];
    let skipped = 0;

    const existingNames = await this.getExistingDefinitionNames(tenantId);

    for (const def of definitions) {
      try {
        if (!def.name) {
          errors.push({ file: '(unnamed)', error: 'Missing agent name' });
          continue;
        }

        let finalName = def.name;
        if (existingNames.has(finalName.toLowerCase())) {
          if (onDuplicate === 'skip') {
            // Genuinely skip: no definition, and no instance deployed for it.
            skipped++;
            continue;
          }
          let suffix = 1;
          while (existingNames.has(`${finalName} (${suffix})`.toLowerCase())) suffix++;
          finalName = `${finalName} (${suffix})`;
        }
        existingNames.add(finalName.toLowerCase());

        const definition = await this.createDefinition(tenantId, {
          ...def,
          name: finalName,
          visibility,
          modelTier: (def.modelTier ?? modelTier) as AgentDefinitionCreate['modelTier'],
        });

        // Auto-deploy so the agent is ready to call downstream immediately
        const instance = await this.createInstance(tenantId, {
          agentDefinitionId: definition.id,
          configOverride: {},
          runtimeMode: 'persistent',
          accessScope: 'shared',
          lifecyclePolicy: {},
        });
        if (!instance) throw new Error('Failed to create agent instance');

        imported.push({
          id: definition.id,
          name: finalName,
          instanceId: instance.id,
          category: definition.category ?? null,
        });
      } catch (error) {
        errors.push({
          file: def.name ?? '(unnamed)',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { imported: imported.length, skipped, errors, agents: imported };
  }

  private async getExistingDefinitionNames(tenantId: string): Promise<Set<string>> {
    const db = getDb();
    const rows = db
      .prepare('SELECT name FROM agent_definitions WHERE tenant_id = ?')
      .all(tenantId) as Array<{ name: string }>;
    return new Set((rows ?? []).map((r) => String(r.name).toLowerCase()));
  }

  // ── Agent Instances ───────────────────────────────────────────────────────

  async createInstance(tenantId: string, input: AgentInstanceCreateInput): Promise<AgentInstance | null> {
    const db = getDb();
    const definition = await this.getDefinition(input.agentDefinitionId);
    // Definition knowledge alone grants nothing. Only its owner or an explicit
    // run grantee can deploy; the new instance always belongs to the caller.
    if (!definition || (definition.tenantId !== tenantId &&
        !await this.canAccessDefinition(definition.id, tenantId, 'run'))) return null;

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const runtimeMode = input.runtimeMode ?? 'persistent';
    const accessScope = input.accessScope ?? 'shared';
    const lifecyclePolicy = normalizedLifecyclePolicy(runtimeMode, input.lifecyclePolicy);

    db.prepare(`
      INSERT INTO agent_instances (
        id, agent_definition_id, tenant_id, status, config_override,
        runtime_mode, access_scope, lifecycle_state, lifecycle_policy,
        last_activity_at, last_heartbeat_at, created_at, updated_at
      )
      VALUES (?, ?, ?, 'active', ?, ?, ?, 'ready', ?, ?, ?, ?, ?)
    `).run(
      id,
      input.agentDefinitionId,
      tenantId,
      JSON.stringify(input.configOverride ?? {}),
      runtimeMode,
      accessScope,
      JSON.stringify(lifecyclePolicy),
      now,
      now,
      now,
      now,
    );

    logger.info(
      { id, tenantId, definitionId: input.agentDefinitionId, runtimeMode, accessScope },
      'Agent instance created',
    );
    return this.getInstance(id);
  }

  async getInstance(id: string): Promise<AgentInstance | null> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM agent_instances WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.rowToInstance(row);
  }

  /**
   * List a tenant's deployed instances, enriched with the parent definition's
   * display fields and a rollup of that instance's executions.
   *
   * The join and the rollup exist so a list view can render name, category,
   * last-run time and 24h spend without an N+1 per card. Returns the same
   * `{ items, total }` envelope as `listDefinitions` — the bare array this
   * used to return was inconsistent with every other list endpoint.
   *
   * @param status Optional filter, e.g. 'active' or 'paused'.
   */
  async listInstances(
    tenantId: string,
    opts: { accessScope?: AgentAccessScope; runtimeMode?: AgentRuntimeMode; lifecycleState?: AgentLifecycleState; status?: string; limit?: number; offset?: number } = {},
  ): Promise<{ items: AgentInstanceDetail[]; total: number }> {
    const db = getDb();
    const conditions = ['i.tenant_id = ?'];
    const params: unknown[] = [tenantId];
    if (opts.status) {
      conditions.push('i.status = ?');
      params.push(opts.status);
    }
    if (opts.accessScope) {
      conditions.push('i.access_scope = ?');
      params.push(opts.accessScope);
    }
    if (opts.runtimeMode) {
      conditions.push('i.runtime_mode = ?');
      params.push(opts.runtimeMode);
    }
    if (opts.lifecycleState) {
      conditions.push('i.lifecycle_state = ?');
      params.push(opts.lifecycleState);
    }
    const where = conditions.join(' AND ');

    // Each row carries three correlated subqueries over agent_executions, so
    // the cost of this query scales with the number of instances. A tenant with
    // a thousand agents makes an unpaginated call take most of a second and
    // return most of a megabyte. When a limit is given, page the rows and count
    // separately; without one the behaviour is unchanged for existing callers.
    const paginate = opts.limit != null;
    const limitClause = paginate
      ? ` LIMIT ${Math.max(1, Math.floor(opts.limit!))} OFFSET ${Math.max(0, Math.floor(opts.offset ?? 0))}`
      : '';

    // LEFT JOIN on definitions: an instance whose definition was deleted still
    // has rows (agent_definitions has ON DELETE CASCADE, but a manual delete or
    // a restore could leave one behind) and must not vanish from the list.
    const rows = db.prepare(`
      SELECT
        i.*,
        d.name        AS definition_name,
        d.human_name  AS definition_human_name,
        d.description AS definition_description,
        d.category    AS definition_category,
        d.icon        AS definition_icon,
        d.model_tier  AS definition_model_tier,
        d.capabilities AS definition_capabilities,
        d.tags        AS definition_tags,
        (SELECT COUNT(*)        FROM agent_executions e WHERE e.agent_instance_id = i.id) AS execution_count,
        (SELECT MAX(created_at) FROM agent_executions e WHERE e.agent_instance_id = i.id) AS last_execution_at,
        (SELECT COALESCE(SUM(cost_cents), 0) FROM agent_executions e
           WHERE e.agent_instance_id = i.id
             AND e.created_at > datetime('now', '-1 day')) AS cost_cents_24h
      FROM agent_instances i
      LEFT JOIN agent_definitions d ON d.id = i.agent_definition_id
      WHERE ${where}
      ORDER BY i.created_at DESC${limitClause}
    `).all(...params) as any[];

    const items = rows.map((r) => ({
      ...this.rowToInstance(r),
      definitionName: r.definition_name ?? null,
      definitionHumanName: r.definition_human_name ?? null,
      definitionDescription: r.definition_description ?? null,
      definitionCategory: r.definition_category ?? null,
      definitionIcon: r.definition_icon ?? null,
      definitionModelTier: r.definition_model_tier ?? null,
      definitionCapabilities: r.definition_capabilities
        ? safeJsonParse<Partial<AgentCapabilities>>(r.definition_capabilities, {})
        : undefined,
      definitionTags: safeJsonParse<string[]>(r.definition_tags, []),
      executionCount: Number(r.execution_count ?? 0),
      lastExecutionAt: r.last_execution_at ?? null,
      costCents24h: Number(r.cost_cents_24h ?? 0),
    }));

    // Without a limit every matching row is present, so items.length is the
    // total. With one, count separately or the caller cannot page.
    const total = paginate
      ? Number(
          (db.prepare(`SELECT COUNT(*) AS c FROM agent_instances i WHERE ${where}`).get(...params) as any)
            ?.c ?? items.length,
        )
      : items.length;

    return { items, total };
  }

  /** Return the current durable runtime state for an instance. */
  async getInstanceRuntime(id: string, tenantId: string): Promise<AgentInstance | null> {
    const row = getDb()
      .prepare('SELECT * FROM agent_instances WHERE id = ? AND tenant_id = ?')
      .get(id, tenantId) as any;
    return row ? this.rowToInstance(row) : null;
  }

  /** Update runtime policy without changing the agent definition. */
  async updateInstanceRuntime(
    id: string,
    tenantId: string,
    input: AgentInstanceRuntimeUpdate,
  ): Promise<AgentInstance | null> {
    const current = await this.getInstanceRuntime(id, tenantId);
    if (!current) return null;

    const runtimeMode = input.runtimeMode ?? current.runtimeMode;
    const lifecyclePolicy = normalizedLifecyclePolicy(
      runtimeMode,
      input.lifecyclePolicy ?? (runtimeMode === current.runtimeMode ? current.lifecyclePolicy : undefined),
    );
    const accessScope = input.accessScope ?? current.accessScope;
    const now = new Date().toISOString();

    getDb().prepare(
      'UPDATE agent_instances SET runtime_mode = ?, access_scope = ?, lifecycle_policy = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
    ).run(
      runtimeMode,
      accessScope,
      JSON.stringify(lifecyclePolicy),
      now,
      id,
      tenantId,
    );
    return this.getInstanceRuntime(id, tenantId);
  }

  /** Persist a runtime lifecycle transition and keep legacy status in sync. */
  async transitionInstanceLifecycle(
    id: string,
    tenantId: string,
    target: AgentLifecycleState,
  ): Promise<AgentInstance | null> {
    const current = await this.getInstanceRuntime(id, tenantId);
    if (!current) return null;
    if (current.lifecycleState === target) return current;
    if (!canTransitionInstanceLifecycle(current.lifecycleState, target)) {
      throw new Error(`Invalid agent lifecycle transition: ${current.lifecycleState} -> ${target}`);
    }

    const now = new Date().toISOString();
    const legacyStatus = ['paused', 'draining', 'stopped', 'retired'].includes(target)
      ? 'paused'
      : 'active';
    const activity = target === 'running' ? now : current.lastActivityAt;

    const result = getDb().prepare(
      'UPDATE agent_instances SET lifecycle_state = ?, status = ?, last_activity_at = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND lifecycle_state = ?',
    ).run(target, legacyStatus, activity, now, now, id, tenantId, current.lifecycleState);
    if (result.changes === 0) {
      const latest = await this.getInstanceRuntime(id, tenantId);
      if (latest?.lifecycleState === target) return latest;
      throw new Error('Agent lifecycle changed concurrently; retry with the current state');
    }

    logger.info(
      { id, tenantId, from: current.lifecycleState, to: target },
      'Agent instance lifecycle transitioned',
    );
    return this.getInstanceRuntime(id, tenantId);
  }

  /** Renew an explicit wake lease only while the persisted instance is ready/active. */
  async renewInstanceIdleLease(id: string, tenantId: string): Promise<AgentInstance | null> {
    const now = new Date().toISOString();
    const result = getDb().prepare(
      "UPDATE agent_instances SET last_activity_at = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'ready' AND status = 'active'",
    ).run(now, now, now, id, tenantId);
    if (result.changes === 0) return null;
    const latest = await this.getInstanceRuntime(id, tenantId);
    return latest?.lifecycleState === 'ready' && latest.status === 'active' ? latest : null;
  }

  /** Touch an instance when work arrives or a heartbeat is received. */
  async touchInstance(id: string, tenantId: string): Promise<AgentInstance | null> {
    const current = await this.getInstanceRuntime(id, tenantId);
    if (!current) return null;
    const now = new Date().toISOString();
    getDb().prepare(
      'UPDATE agent_instances SET last_activity_at = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
    ).run(now, now, now, id, tenantId);
    return this.getInstanceRuntime(id, tenantId);
  }

  /**
   * Set an instance's lifecycle status.
   *
   * 'paused' is honoured with no further wiring because the two places that
   * consume instances — the runtime context loader and the dispatch candidate
   * query — already filter on `status = 'active'`. Pausing therefore stops
   * both scheduled and dispatched work while preserving the instance id, so
   * resuming does not invalidate anything holding that id.
   */
  async setInstanceStatus(id: string, tenantId: string, status: 'active' | 'paused'): Promise<AgentInstance | null> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM agent_instances WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any;
    if (!row) return null;

    const currentState = (row.lifecycle_state ?? (status === 'active' ? 'ready' : 'paused')) as AgentLifecycleState;
    const targetState: AgentLifecycleState = status === 'active' ? 'ready' : 'paused';
    if (currentState !== targetState && !canTransitionInstanceLifecycle(currentState, targetState)) return null;

    const now = new Date().toISOString();
    db.prepare(
      'UPDATE agent_instances SET status = ?, lifecycle_state = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
    ).run(status, targetState, now, now, id, tenantId);

    logger.info({ id, tenantId, status, lifecycleState: targetState }, 'Agent instance status changed');
    return this.getInstance(id);
  }

  /**
   * Per-definition cost and usage rollup over a time window.
   *
   * Aggregates `agent_executions` up through `agent_instances` to the parent
   * definition, so a definition deployed as several instances reports one
   * combined figure. Costs are stored in cents; `costUsd` is the divided value
   * callers actually want to display.
   */
  async getCostAnalytics(
    tenantId: string,
    opts: { from?: string; to?: string } = {},
  ): Promise<{
    from: string;
    to: string;
    totals: { executions: number; inputTokens: number; outputTokens: number; costUsd: number; errorCount: number };
    items: Array<{
      agentDefinitionId: string | null;
      agentName: string | null;
      instanceCount: number;
      executions: number;
      successCount: number;
      errorCount: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      avgDurationMs: number;
      lastExecutionAt: string | null;
    }>;
  }> {
    const db = getDb();
    const to = opts.to ?? new Date().toISOString();
    const from = opts.from ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    const rows = db.prepare(`
      SELECT
        i.agent_definition_id                         AS agent_definition_id,
        d.name                                        AS agent_name,
        COUNT(DISTINCT i.id)                          AS instance_count,
        COUNT(e.id)                                   AS executions,
        SUM(CASE WHEN e.status = 'success' THEN 1 ELSE 0 END) AS success_count,
        SUM(CASE WHEN e.status != 'success' THEN 1 ELSE 0 END) AS error_count,
        COALESCE(SUM(e.input_tokens), 0)              AS input_tokens,
        COALESCE(SUM(e.output_tokens), 0)             AS output_tokens,
        COALESCE(SUM(e.cost_cents), 0)                AS cost_cents,
        COALESCE(AVG(e.duration_ms), 0)               AS avg_duration_ms,
        MAX(e.created_at)                             AS last_execution_at
      FROM agent_executions e
      JOIN agent_instances i   ON i.id = e.agent_instance_id
      LEFT JOIN agent_definitions d ON d.id = i.agent_definition_id
      WHERE e.tenant_id = ?
        AND e.created_at >= ?
        AND e.created_at <= ?
      GROUP BY i.agent_definition_id
      ORDER BY cost_cents DESC
    `).all(tenantId, from, to) as any[];

    const items = rows.map((r) => ({
      agentDefinitionId: r.agent_definition_id ?? null,
      agentName: r.agent_name ?? null,
      instanceCount: Number(r.instance_count ?? 0),
      executions: Number(r.executions ?? 0),
      successCount: Number(r.success_count ?? 0),
      errorCount: Number(r.error_count ?? 0),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      totalTokens: Number(r.input_tokens ?? 0) + Number(r.output_tokens ?? 0),
      costUsd: Number(r.cost_cents ?? 0) / 100,
      avgDurationMs: Math.round(Number(r.avg_duration_ms ?? 0)),
      lastExecutionAt: r.last_execution_at ?? null,
    }));

    return {
      from,
      to,
      totals: {
        executions: items.reduce((s, i) => s + i.executions, 0),
        inputTokens: items.reduce((s, i) => s + i.inputTokens, 0),
        outputTokens: items.reduce((s, i) => s + i.outputTokens, 0),
        costUsd: items.reduce((s, i) => s + i.costUsd, 0),
        errorCount: items.reduce((s, i) => s + i.errorCount, 0),
      },
      items,
    };
  }

  /**
   * Per-turn step trace for an instance's runs.
   *
   * `session_steps` is written on every agent turn (allowed vs blocked tool
   * calls, token and cost deltas, budget status) but had no read path over
   * HTTP, so the detail needed to explain *why* a run behaved as it did was
   * being recorded and discarded. Scoped through agent_sessions so a tenant
   * cannot read another tenant's steps.
   */
  async listSessionSteps(
    instanceId: string,
    tenantId: string,
    opts: { conversationId?: string; limit?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const db = getDb();
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);

    const conditions = ['s.agent_instance_id = ?', 's.tenant_id = ?'];
    const params: unknown[] = [instanceId, tenantId];
    if (opts.conversationId) {
      conditions.push('st.conversation_id = ?');
      params.push(opts.conversationId);
    }

    // agent_sessions has no `conversation_id` column — its primary key *is* the
    // conversation id (agent-session.store.ts deletes by `id` using the
    // conversationId). Joining on s.id is what scopes these steps to a tenant.
    const rows = db.prepare(`
      SELECT st.*
      FROM session_steps st
      JOIN agent_sessions s ON s.id = st.conversation_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY st.conversation_id ASC, st.turn ASC
      LIMIT ?
    `).all(...params, limit) as any[];

    return rows.map((r) => ({
      conversationId: r.conversation_id,
      turn: Number(r.turn ?? 0),
      status: r.status ?? null,
      budgetStatus: r.budget_status ?? null,
      allowedToolCalls: safeJsonParse(r.allowed_tool_calls, []),
      blockedToolCalls: safeJsonParse(r.blocked_tool_calls, []),
      toolResults: safeJsonParse(r.tool_results, []),
      tokenDelta: Number(r.token_delta ?? 0),
      costDelta: Number(r.cost_delta ?? 0),
      createdAt: r.created_at ?? null,
    }));
  }

  async deleteInstance(id: string, tenantId: string): Promise<boolean> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM agent_instances WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any;
    if (!row) return false;
    db.prepare('DELETE FROM agent_instances WHERE id = ?').run(id);
    logger.info({ id, tenantId }, 'Agent instance deleted');
    return true;
  }

  // ── Agent Executions ──────────────────────────────────────────────────────

  async recordExecution(input: {
    agentInstanceId: string;
    tenantId: string;
    input?: string;
    output?: string;
    toolsUsed?: string[];
    modelUsed?: string;
    inputTokens?: number;
    outputTokens?: number;
    costCents?: number;
    durationMs?: number;
    status?: string;
    error?: string;
    /** Scheduled-occurrence idempotency key. Duplicates are rejected by the DB. */
    occurrenceKey?: string;
  }): Promise<AgentExecution> {
    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO agent_executions (
        id, agent_instance_id, tenant_id, input, output, tools_used,
        model_used, input_tokens, output_tokens, cost_cents,
        duration_ms, status, error, occurrence_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.agentInstanceId,
      input.tenantId,
      input.input ?? null,
      input.output ?? null,
      JSON.stringify(input.toolsUsed ?? []),
      input.modelUsed ?? null,
      input.inputTokens ?? 0,
      input.outputTokens ?? 0,
      input.costCents ?? 0,
      input.durationMs ?? 0,
      input.status ?? 'success',
      input.error ?? null,
      input.occurrenceKey ?? null,
      now,
    );

    return {
      id,
      agentInstanceId: input.agentInstanceId,
      tenantId: input.tenantId,
      input: input.input ?? null,
      output: input.output ?? null,
      toolsUsed: input.toolsUsed ?? [],
      modelUsed: input.modelUsed ?? null,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      costCents: input.costCents ?? 0,
      durationMs: input.durationMs ?? 0,
      status: input.status ?? 'success',
      error: input.error ?? null,
      createdAt: now,
      occurrenceKey: input.occurrenceKey ?? null,
    };
  }

  async listExecutions(agentInstanceId: string, tenantId: string, limit = 50): Promise<AgentExecution[]> {
    const db = getDb();
    const rows = db.prepare(
      'SELECT * FROM agent_executions WHERE agent_instance_id = ? AND tenant_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(agentInstanceId, tenantId, limit) as any[];
    return rows.map((r) => this.rowToExecution(r));
  }

  async getExecutionStats(agentInstanceId: string, tenantId: string): Promise<{
    totalExecutions: number;
    successCount: number;
    errorCount: number;
    totalTokens: number;
    totalCostCents: number;
    avgDurationMs: number;
  }> {
    const db = getDb();
    const row = db.prepare(`
      SELECT
        COUNT(*) as totalExecutions,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as successCount,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errorCount,
        SUM(input_tokens + output_tokens) as totalTokens,
        SUM(cost_cents) as totalCostCents,
        AVG(duration_ms) as avgDurationMs
      FROM agent_executions
      WHERE agent_instance_id = ? AND tenant_id = ?
    `).get(agentInstanceId, tenantId) as any;

    return {
      totalExecutions: row?.totalExecutions ?? 0,
      successCount: row?.successCount ?? 0,
      errorCount: row?.errorCount ?? 0,
      totalTokens: row?.totalTokens ?? 0,
      totalCostCents: row?.totalCostCents ?? 0,
      avgDurationMs: Math.round(row?.avgDurationMs ?? 0),
    };
  }

  // ── Marketplace ───────────────────────────────────────────────────────────

  async createListing(tenantId: string, input: AgentListingCreate): Promise<AgentListing | null> {
    const db = getDb();
    const definition = await this.getDefinition(input.agentDefinitionId);
    if (!definition || definition.tenantId !== tenantId) return null;

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO agent_listings (
        id, agent_definition_id, publisher_tenant_id, title, description,
        long_description, category, tags, icon, screenshots,
        rating, rating_count, install_count, price_cents, status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 'draft', ?, ?)
    `).run(
      id,
      input.agentDefinitionId,
      tenantId,
      input.title,
      input.description ?? null,
      input.longDescription ?? null,
      input.category ?? null,
      JSON.stringify(input.tags ?? []),
      input.icon ?? null,
      JSON.stringify(input.screenshots ?? []),
      input.priceCents ?? 0,
      now,
      now,
    );

    logger.info({ id, tenantId, title: input.title }, 'Agent listing created');
    return this.getListing(id);
  }

  async getListing(id: string): Promise<AgentListing | null> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM agent_listings WHERE id = ?').get(id) as any;
    if (!row) return null;
    return this.rowToListing(row);
  }

  async publishListing(id: string, tenantId: string): Promise<AgentListing | null> {
    const db = getDb();
    const existing = await this.getListing(id);
    if (!existing || existing.publisherTenantId !== tenantId) return null;

    const now = new Date().toISOString();
    db.prepare("UPDATE agent_listings SET status = 'published', updated_at = ? WHERE id = ?").run(now, id);

    // Also publish the underlying definition
    db.prepare("UPDATE agent_definitions SET visibility = 'public', published_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, existing.agentDefinitionId);

    logger.info({ id, tenantId }, 'Agent listing published');
    return this.getListing(id);
  }

  async deprecateListing(id: string, tenantId: string): Promise<AgentListing | null> {
    const db = getDb();
    const existing = await this.getListing(id);
    if (!existing || existing.publisherTenantId !== tenantId) return null;

    const now = new Date().toISOString();
    db.prepare("UPDATE agent_listings SET status = 'deprecated', updated_at = ? WHERE id = ?").run(now, id);
    logger.info({ id, tenantId }, 'Agent listing deprecated');
    return this.getListing(id);
  }

  async deleteListing(id: string, tenantId: string): Promise<boolean> {
    const db = getDb();
    const existing = await this.getListing(id);
    if (!existing || existing.publisherTenantId !== tenantId) return false;
    db.prepare('DELETE FROM agent_listings WHERE id = ?').run(id);
    logger.info({ id, tenantId }, 'Agent listing deleted');
    return true;
  }

  async browseMarketplace(query: MarketplaceQuery): Promise<{ items: AgentListing[]; total: number }> {
    const db = getDb();
    const conditions = ["status = 'published'"];
    const params: unknown[] = [];

    if (query.category) {
      conditions.push('category = ?');
      params.push(query.category);
    }
    if (query.tag) {
      conditions.push("tags LIKE ?");
      params.push(`%${query.tag}%`);
    }
    if (query.search) {
      conditions.push("(title LIKE ? OR description LIKE ?)");
      params.push(`%${query.search}%`, `%${query.search}%`);
    }

    const where = conditions.join(' AND ');
    const offset = (query.page - 1) * query.limit;

    const countRow = db.prepare(`SELECT COUNT(*) as total FROM agent_listings WHERE ${where}`).get(...params) as any;
    const total = countRow?.total ?? 0;

    let orderBy = 'rating DESC, install_count DESC';
    if (query.sort === 'installs') orderBy = 'install_count DESC';
    if (query.sort === 'newest') orderBy = 'created_at DESC';
    if (query.sort === 'price') orderBy = 'price_cents ASC, rating DESC';

    const rows = db.prepare(
      `SELECT * FROM agent_listings WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
    ).all(...params, query.limit, offset) as any[];

    return {
      items: rows.map((r) => this.rowToListing(r)),
      total,
    };
  }

  async installFromMarketplace(listingId: string, tenantId: string): Promise<{ instance: AgentInstance; listing: AgentListing } | null> {
    const listing = await this.getListing(listingId);
    if (!listing || listing.status !== 'published') return null;

    const db = getDb();
    type Outcome =
      | { kind: 'existing'; instanceId: string }
      | { kind: 'created'; instanceId: string }
      | { kind: 'missing' };

    let outcome: Outcome;
    try {
      // Atomic cross-tenant install: synchronous statements only, NO await/promise
      // inside the transaction so concurrent Promise.all installs serialize and
      // a failed install INSERT rolls back the definition + instance copies.
      outcome = db.transaction((): Outcome => {
        const existing = db.prepare(
          'SELECT agent_instance_id FROM agent_installs WHERE listing_id = ? AND tenant_id = ?'
        ).get(listingId, tenantId) as any;
        if (existing) {
          return { kind: 'existing', instanceId: existing.agent_instance_id };
        }

        const srcRow = db.prepare(
          'SELECT id, tenant_id, name FROM agent_definitions WHERE id = ?'
        ).get(listing.agentDefinitionId) as any;
        // Missing source: the listing outlived its definition — refuse cleanly.
        if (!srcRow) return { kind: 'missing' };

        // Same-tenant installs reuse the source; cross-tenant installs copy it
        // into a PRIVATE definition owned by the installer. Explicit field copy:
        // never secrets, never IDs/tenant, never the publisher's visibility.
        let definitionId = srcRow.id as string;
        if (srcRow.tenant_id !== tenantId) {
          const rows = db.prepare(
            'SELECT name FROM agent_definitions WHERE tenant_id = ?'
          ).all(tenantId) as Array<{ name: string }>;
          const taken = new Set(rows.map((r) => r.name.toLowerCase()));
          let candidate = srcRow.name as string;
          let n = 2;
          while (taken.has(candidate.toLowerCase())) {
            candidate = `${srcRow.name} (${n})`;
            n += 1;
          }
          const newDefId = crypto.randomUUID();
          const nowDef = new Date().toISOString();
          const inserted = db.prepare(`
            INSERT INTO agent_definitions (
              id, tenant_id, name, description, version, system_prompt, personality,
              preferred_model, model_tier, allowed_tools, custom_tools, workflow, triggers,
              visibility, tags, category, icon, skills, human_name, skill_nudge_interval,
              verify_on_stop, plan_mode, history_compaction, godmode_wrap, capabilities,
              compaction_threshold, compaction_keep_recent, created_at, updated_at
            )
            SELECT ?, ?, ?, description, version, system_prompt, personality,
              preferred_model, model_tier, allowed_tools, custom_tools, workflow, triggers,
              'private', tags, category, icon, skills, human_name, skill_nudge_interval,
              verify_on_stop, plan_mode, history_compaction, godmode_wrap, capabilities,
              compaction_threshold, compaction_keep_recent, ?, ?
            FROM agent_definitions WHERE id = ?
          `).run(newDefId, tenantId, candidate, nowDef, nowDef, srcRow.id);
          if (inserted.changes === 0) return { kind: 'missing' };
          definitionId = newDefId;
        }

        // Same fields as createInstance: active status, empty config override.
        const newInstanceId = crypto.randomUUID();
        const nowInst = new Date().toISOString();
        db.prepare(`
          INSERT INTO agent_instances (id, agent_definition_id, tenant_id, status, config_override, created_at, updated_at)
          VALUES (?, ?, ?, 'active', '{}', ?, ?)
        `).run(newInstanceId, definitionId, tenantId, nowInst, nowInst);

        const installId = crypto.randomUUID();
        db.prepare(`
          INSERT INTO agent_installs (id, listing_id, tenant_id, agent_instance_id, installed_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(installId, listingId, tenantId, newInstanceId, new Date().toISOString());

        db.prepare('UPDATE agent_listings SET install_count = install_count + 1, updated_at = ? WHERE id = ?')
          .run(new Date().toISOString(), listingId);

        return { kind: 'created', instanceId: newInstanceId };
      });
    } catch (err: any) {
      // Lost a concurrent race: the winner's install row is already committed.
      const msg = String(err?.message ?? '');
      if (msg.includes('UNIQUE constraint failed') && msg.includes('agent_installs')) {
        const winner = db.prepare(
          'SELECT agent_instance_id FROM agent_installs WHERE listing_id = ? AND tenant_id = ?'
        ).get(listingId, tenantId) as any;
        if (winner) {
          const instance = await this.getInstance(winner.agent_instance_id);
          if (instance) {
            const currentListing = await this.getListing(listingId);
            return { instance, listing: currentListing! };
          }
        }
      }
      throw err;
    }

    if (outcome.kind === 'missing') return null;
    const instance = await this.getInstance(outcome.instanceId);
    if (!instance) return null;
    logger.info({ listingId, tenantId, instanceId: instance.id }, 'Agent installed from marketplace');
    const updatedListing = await this.getListing(listingId);
    return { instance, listing: updatedListing! };
  }

  async rateListing(listingId: string, tenantId: string, input: AgentRatingCreate): Promise<void> {
    const listing = await this.getListing(listingId);
    if (!listing) return;

    const db = getDb();

    const id = crypto.randomUUID();
    db.prepare(`
      INSERT INTO agent_ratings (id, listing_id, tenant_id, rating, review, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(listing_id, tenant_id) DO UPDATE SET rating = ?, review = ?, created_at = ?
    `).run(id, listingId, tenantId, input.rating, input.review ?? null, new Date().toISOString(),
      input.rating, input.review ?? null, new Date().toISOString());

    const avgRow = db.prepare(
      'SELECT AVG(rating) as avg_rating, COUNT(*) as count FROM agent_ratings WHERE listing_id = ?'
    ).get(listingId) as any;

    db.prepare('UPDATE agent_listings SET rating = ?, rating_count = ?, updated_at = ? WHERE listing_id = ?')
      .run(Math.round((avgRow?.avg_rating ?? 0) * 10) / 10, avgRow?.count ?? 0, new Date().toISOString(), listingId);
  }

  // ── Agent Evaluations ─────────────────────────────────────────────────────

  async createEvaluation(tenantId: string, input: {
    agentInstanceId: string;
    executionId: string;
    toolSuccessRate?: number;
    budgetAdherence?: number;
    turnEfficiency?: number;
    score?: number;
    breakdown?: Record<string, unknown>;
    status?: string;
  }): Promise<AgentEvaluation> {
    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO agent_evaluations (
        id, agent_instance_id, tenant_id, execution_id, status,
        tool_success_rate, budget_adherence, turn_efficiency, score,
        breakdown, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.agentInstanceId,
      tenantId,
      input.executionId,
      input.status ?? 'completed',
      input.toolSuccessRate ?? 0,
      input.budgetAdherence ?? 0,
      input.turnEfficiency ?? 0,
      input.score ?? 0,
      JSON.stringify(input.breakdown ?? {}),
      now,
    );

    const row = db.prepare('SELECT * FROM agent_evaluations WHERE id = ?').get(id) as any;
    return this.rowToEvaluation(row);
  }

  async listEvaluations(agentInstanceId: string, tenantId: string, limit = 50): Promise<AgentEvaluation[]> {
    const db = getDb();
    const rows = db.prepare(
      'SELECT * FROM agent_evaluations WHERE agent_instance_id = ? AND tenant_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(agentInstanceId, tenantId, limit) as any[];
    return rows.map((r) => this.rowToEvaluation(r));
  }

  async getEvaluation(id: string, tenantId: string): Promise<AgentEvaluation | null> {
    const db = getDb();
    const row = db.prepare('SELECT * FROM agent_evaluations WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any;
    if (!row) return null;
    return this.rowToEvaluation(row);
  }

  async deleteEvaluation(id: string, tenantId: string): Promise<boolean> {
    const db = getDb();
    const existing = db.prepare('SELECT id FROM agent_evaluations WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any;
    if (!existing) return false;
    db.prepare('DELETE FROM agent_evaluations WHERE id = ?').run(id);
    return true;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private rowToDefinition(row: any): AgentDefinition {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      name: row.name,
      description: row.description,
      humanName: row.human_name ?? null,
      version: row.version,
      systemPrompt: row.system_prompt,
      personality: row.personality,
      preferredModel: row.preferred_model,
      modelTier: row.model_tier,
      allowedTools: JSON.parse(row.allowed_tools || '[]'),
      customTools: JSON.parse(row.custom_tools || '[]'),
      workflow: row.workflow ? JSON.parse(row.workflow) : null,
      triggers: JSON.parse(row.triggers || '[]'),
      visibility: row.visibility,
      tags: JSON.parse(row.tags || '[]'),
      category: row.category,
      icon: row.icon,
      skills: row.skills ? JSON.parse(row.skills) : [],
      skillNudgeInterval: row.skill_nudge_interval ?? undefined,
      verifyOnStop: row.verify_on_stop ? true : false,
      planMode: row.plan_mode ? true : false,
      historyCompaction: row.history_compaction ? true : false,
      compactionThreshold: row.compaction_threshold ?? undefined,
      compactionKeepRecent: row.compaction_keep_recent ?? undefined,
      godmodeWrap: row.godmode_wrap ? true : false,
      capabilities: row.capabilities ? safeJsonParse<Partial<AgentCapabilities>>(row.capabilities, {}) : undefined,
      publishedAt: row.published_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToInstance(row: any): AgentInstance {
    const runtimeMode = (row.runtime_mode ?? 'persistent') as AgentRuntimeMode;
    const lifecyclePolicy = safeJsonParse<AgentLifecyclePolicy>(
      row.lifecycle_policy,
      normalizedLifecyclePolicy(runtimeMode),
    );
    return {
      id: row.id,
      agentDefinitionId: row.agent_definition_id,
      tenantId: row.tenant_id,
      status: row.status,
      configOverride: JSON.parse(row.config_override || '{}'),
      runtimeMode,
      accessScope: (row.access_scope ?? 'shared') as AgentAccessScope,
      lifecycleState: (row.lifecycle_state ?? (row.status === 'paused' ? 'paused' : 'ready')) as AgentLifecycleState,
      lifecyclePolicy,
      lastActivityAt: row.last_activity_at ?? null,
      lastHeartbeatAt: row.last_heartbeat_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToExecution(row: any): AgentExecution {
    return {
      id: row.id,
      agentInstanceId: row.agent_instance_id,
      tenantId: row.tenant_id,
      input: row.input,
      output: row.output,
      toolsUsed: JSON.parse(row.tools_used || '[]'),
      modelUsed: row.model_used,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      costCents: row.cost_cents,
      durationMs: row.duration_ms,
      status: row.status,
      error: row.error,
      createdAt: row.created_at,
      occurrenceKey: row.occurrence_key ?? null,
    };
  }

  private rowToEvaluation(row: any): AgentEvaluation {
    return {
      id: row.id,
      agentInstanceId: row.agent_instance_id,
      tenantId: row.tenant_id,
      executionId: row.execution_id,
      status: row.status,
      toolSuccessRate: Number(row.tool_success_rate ?? 0),
      budgetAdherence: Number(row.budget_adherence ?? 0),
      turnEfficiency: Number(row.turn_efficiency ?? 0),
      score: Number(row.score ?? 0),
      breakdown: row.breakdown ? JSON.parse(row.breakdown) : {},
      createdAt: row.created_at,
    };
  }

  private rowToListing(row: any): AgentListing {
    return {
      id: row.id,
      agentDefinitionId: row.agent_definition_id,
      publisherTenantId: row.publisher_tenant_id,
      title: row.title,
      description: row.description,
      longDescription: row.long_description,
      category: row.category,
      tags: JSON.parse(row.tags || '[]'),
      icon: row.icon,
      screenshots: JSON.parse(row.screenshots || '[]'),
      rating: row.rating,
      ratingCount: row.rating_count,
      installCount: row.install_count,
      priceCents: row.price_cents,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

export const agentRegistryService = new AgentRegistryService();

// Module-level delegates for the evaluation methods. The barrel (index.ts)
// re-exports these names because agent.routes.ts imports them from the package
// root. They simply forward to the singleton instance.
export const createEvaluation = (tenantId: string, input: Parameters<AgentRegistryService['createEvaluation']>[1]) =>
  agentRegistryService.createEvaluation(tenantId, input);
export const listEvaluations = (agentInstanceId: string, tenantId: string, limit?: number) =>
  agentRegistryService.listEvaluations(agentInstanceId, tenantId, limit);
export const getEvaluation = (id: string, tenantId: string) =>
  agentRegistryService.getEvaluation(id, tenantId);
export const deleteEvaluation = (id: string, tenantId: string) =>
  agentRegistryService.deleteEvaluation(id, tenantId);
export const getDefinitionByName = (tenantId: string, ref: string) =>
  agentRegistryService.getDefinitionByName(tenantId, ref);
