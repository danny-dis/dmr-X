import { agentRegistryService, type AgentDefinition, type AgentExecution, type AgentInstance } from '@dmr-x/agent-registry';
import { billingService } from '@dmr-x/billing';
import { normalizeAllowedTools } from '@dmr-x/core';
import { getDb } from '@dmr-x/db';
import { agentMemoryManager } from '@dmr-x/memory';
import { logger } from '@dmr-x/utils';
import { skillLoader } from './skill-loader.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentExecutionContext {
  instanceId: string;
  definition: AgentDefinition;
  instance: AgentInstance;
  requestId: string;
  tenantId: string;
}

export interface AgentTurnResult {
  content: string;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    result?: unknown;
    error?: string;
  }>;
  model: string;
  inputTokens: number;
  outputTokens: number;
  finishReason: string;
}

export interface AgentChatOptions {
  maxSteps?: number;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

// ---------------------------------------------------------------------------
// Runtime Service
// ---------------------------------------------------------------------------

export class AgentRuntimeService {
  /**
   * Load an agent execution context from a deployed instance.
   *
   * `instanceOrNameRef` may also be a definition NAME (e.g. `__receptionist`):
   * the tenant's active instance of that definition is used, deploying one on
   * first use so a seeded system agent is reachable without a manual deploy
   * step. Definition ids are not accepted here — ids already resolve via the
   * instance path above.
   */
  async loadContext(instanceId: string, tenantId: string): Promise<AgentExecutionContext | null> {
    let instance = await agentRegistryService.getInstance(instanceId);
    if (!instance && !/^[0-9a-f-]{36}$/i.test(instanceId)) {
      instance = await this.resolveInstanceByName(instanceId, tenantId);
    }
    if (!instance || instance.tenantId !== tenantId || instance.status !== 'active') {
      return null;
    }

    // A hosted instance is a durable identity, not a resident process. Paused,
    // stopped, draining, and retired identities reject new work. A ready
    // identity is woken into running for the duration of this request; it
    // returns to ready after the request completes.
    if (instance.runtimeMode === 'ephemeral' && this.isInstanceExpired(instance)) {
      await agentRegistryService.transitionInstanceLifecycle(instance.id, tenantId, 'stopped').catch(() => undefined);
      return null;
    }
    if (instance.runtimeMode === 'ephemeral' && instance.lifecyclePolicy.maxBudgetCents != null) {
      const usage = getDb().prepare(
        'SELECT COALESCE(SUM(cost_cents), 0) AS spent FROM agent_executions WHERE agent_instance_id = ? AND tenant_id = ?',
      ).get(instance.id, tenantId) as { spent: number };
      if (Number(usage.spent) >= instance.lifecyclePolicy.maxBudgetCents) {
        await agentRegistryService.transitionInstanceLifecycle(instance.id, tenantId, 'stopped').catch(() => undefined);
        return null;
      }
    }
    if (!['ready', 'running'].includes(instance.lifecycleState)) {
      return null;
    }

    // Validate the definition and run permission before mutating lifecycle.
    // An orphan or revoked share must not wake an instance it cannot run.
    const definition = await agentRegistryService.getDefinition(instance.agentDefinitionId);
    if (!definition) return null;
    if (definition.tenantId !== tenantId &&
        !await agentRegistryService.canAccessDefinition(definition.id, tenantId, 'run')) return null;

    if (instance.lifecycleState === 'ready') {
      const running = await agentRegistryService.transitionInstanceLifecycle(
        instance.id,
        tenantId,
        'running',
      );
      if (!running) return null;
      instance = running;
    } else {
      await agentRegistryService.touchInstance(instance.id, tenantId);
      const refreshed = await agentRegistryService.getInstance(instance.id);
      if (refreshed) instance = refreshed;
    }

    return {
      instanceId: instance.id,
      definition,
      instance,
      requestId: `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      tenantId,
    };
  }

  /**
   * Find the tenant's active instance of a definition by name; auto-deploy one
   * if the definition exists but was never deployed. Returns null when the
   * name matches nothing.
   */
  private async resolveInstanceByName(
    nameRef: string,
    tenantId: string,
  ): Promise<AgentInstance | null> {
    const definition = await agentRegistryService.getDefinitionByName(tenantId, nameRef);
    if (!definition) return null;

    const { items } = await agentRegistryService.listInstances(tenantId, {
      status: 'active',
      accessScope: 'shared',
    });
    const existing = items.find(
      (i) =>
        i.agentDefinitionId === definition.id &&
        !['paused', 'draining', 'stopped', 'retired'].includes(i.lifecycleState),
    );
    if (existing) return existing;

    // ponytail: linear scan of active instances per lookup — fine at hundreds
    // of agents; add a SQL find-by-definition query if dispatch latency matters.
    logger.info({ tenantId, definition: definition.name }, 'Auto-deploying agent instance for chat');
    return agentRegistryService.createInstance(tenantId, {
      agentDefinitionId: definition.id,
      configOverride: {},
      runtimeMode: 'persistent',
      accessScope: 'shared',
    });
  }

  /** Check the persisted TTL/idle policy for ephemeral instances. */
  private isInstanceExpired(instance: AgentInstance): boolean {
    if (instance.runtimeMode !== 'ephemeral') return false;
    const now = Date.now();
    const createdAt = Date.parse(instance.createdAt);
    const lastActivity = Date.parse(instance.lastActivityAt ?? instance.createdAt);
    const { maxTtlMs, idleTimeoutMs } = instance.lifecyclePolicy;
    if (maxTtlMs != null && Number.isFinite(createdAt) && now - createdAt >= maxTtlMs) return true;
    if (idleTimeoutMs != null && Number.isFinite(lastActivity) && now - lastActivity >= idleTimeoutMs) return true;
    return false;
  }

  /** Return a durable instance to ready state after a request finishes. */
  async markInstanceReady(instanceId: string, tenantId: string): Promise<void> {
    const instance = await agentRegistryService.getInstance(instanceId);
    if (!instance || instance.tenantId !== tenantId) return;
    if (instance.lifecycleState === 'running') {
      await agentRegistryService.transitionInstanceLifecycle(instanceId, tenantId, 'ready');
    }
  }

  /** Wake a paused/stopped hosted instance. */
  async wakeInstance(instanceId: string, tenantId: string): Promise<AgentInstance | null> {
    let current = await agentRegistryService.getInstance(instanceId);
    if (!current || current.tenantId !== tenantId) return null;
    if (current.lifecycleState === 'retired') return null;
    // An explicit wake renews the idle lease, never the original absolute TTL.
    if (current.runtimeMode === 'ephemeral') {
      const createdAt = Date.parse(current.createdAt);
      const { maxTtlMs } = current.lifecyclePolicy;
      if (maxTtlMs != null && Number.isFinite(createdAt) && Date.now() - createdAt >= maxTtlMs) return null;
    }
    if (!['ready', 'stopped', 'paused'].includes(current.lifecycleState)) return current;
    if (current.lifecycleState === 'stopped' || current.lifecycleState === 'paused') {
      current = await agentRegistryService.transitionInstanceLifecycle(instanceId, tenantId, 'ready');
      if (!current) return null;
    }
    if (current.status === 'paused') {
      current = await agentRegistryService.setInstanceStatus(instanceId, tenantId, 'active');
      if (!current) return null;
    }
    if (current.lifecycleState !== 'ready' || current.status !== 'active') return null;
    return agentRegistryService.renewInstanceIdleLease(instanceId, tenantId);
  }

  /** Park an instance. Its identity and sessions remain durable in SQLite. */
  async sleepInstance(instanceId: string, tenantId: string): Promise<AgentInstance | null> {
    const current = await agentRegistryService.getInstance(instanceId);
    if (!current || current.tenantId !== tenantId) return null;
    if (current.lifecycleState === 'running') {
      return agentRegistryService.transitionInstanceLifecycle(instanceId, tenantId, 'paused');
    }
    if (current.lifecycleState === 'ready') {
      return agentRegistryService.transitionInstanceLifecycle(instanceId, tenantId, 'paused');
    }
    return current;
  }

  /** Permanently retire an instance while retaining its audit/history rows. */
  async retireInstance(instanceId: string, tenantId: string): Promise<AgentInstance | null> {
    const current = await agentRegistryService.getInstance(instanceId);
    if (!current || current.tenantId !== tenantId) return null;
    if (current.lifecycleState === 'retired') return current;
    if (current.lifecycleState === 'running') {
      await agentRegistryService.transitionInstanceLifecycle(instanceId, tenantId, 'stopped');
    }
    const latest = await agentRegistryService.getInstance(instanceId);
    if (!latest || latest.lifecycleState === 'retired') return latest;
    return agentRegistryService.transitionInstanceLifecycle(instanceId, tenantId, 'retired');
  }

  /**
   * Build the system prompt for an agent, incorporating its definition.   *
   * Skills use PROGRESSIVE DISCLOSURE (borrowed from Vercel EVE): each
   * declared skill's *description* is always advertised as a one-line hint,
   * but only the bodies of skills in `loadedSkillIds` are inlined into the
   * prompt. The model calls the `load_skill` tool to add a skill's body to
   * `loadedSkillIds` mid-run. This avoids bloating every turn with every
   * skill's full content.
   */
  async buildSystemPrompt(
    definition: AgentDefinition,
    turn?: number,
    loadedSkillIds: string[] = [],
    executionTenantId: string = definition.tenantId,
  ): Promise<string> {
    const parts: string[] = [];

    // 1. Identity block
    if (definition.humanName) {
      parts.push(`You are ${definition.humanName} (also known as ${definition.name}).`);
    } else {
      parts.push(`You are ${definition.name}.`);
    }

    // 2. Personality
    if (definition.personality) {
      parts.push(`Personality: ${definition.personality}`);
    }

    // 3. Configured system prompt
    if (definition.systemPrompt) {
      parts.push(definition.systemPrompt);
    }

    // 4. Skills — progressive disclosure
    //
    // Two sources, in priority order:
    //   (a) skills the agent DECLARES in definition.skills, and
    //   (b) skills DISCOVERED in the tenant's skills table.
    //
    // (b) exists because a declared-only model meant an agent with an empty
    // `skills` array was told nothing existed — which is every agent on a fresh
    // install. `load_skill` was never restricted to the declared list, so the
    // bodies were always reachable; only discovery was missing. An agent cannot
    // ask for a procedure it was never told about.
    const skillIds: string[] = (definition.skills ?? []).filter(Boolean);
    const declaredAdverts = skillIds.length > 0
      ? skillLoader.advertise(definition.tenantId, skillIds)
      : [];

    // Discovered skills fill in whatever the agent did not declare. Declared
    // entries win on name collision so an explicit assignment is never
    // shadowed by the tenant-wide list.
    const declaredNames = new Set(declaredAdverts.map((a) => a.name.toLowerCase()));
    const discovered = skillLoader
      .discover(executionTenantId)
      .filter((a) => !declaredNames.has(a.name.toLowerCase()));

    const allAdverts = [...declaredAdverts, ...discovered];
    if (allAdverts.length > 0) {
      // 4a. Advertise every reachable skill as a one-line hint.
      const advertSection = skillLoader.advertismentSection(allAdverts);
      if (advertSection) parts.push(advertSection);

      // 4b. Inline ONLY the bodies of skills that have been explicitly loaded.
      // Loaded skills are matched against everything advertised, not just the
      // declared set, or a discovered skill could be loaded via load_skill and
      // then silently dropped from the prompt on the following turn.
      const loadableRefs = [...skillIds, ...discovered.map((a) => a.name)];
      const loaded = loadableRefs.filter((ref) =>
        loadedSkillIds.includes(ref) || loadedSkillIds.includes(ref.toLowerCase()),
      );
      if (loaded.length > 0) {
        const skillBlocks = skillLoader.resolveBody
          ? loaded
              .map((id) => {
                const declared = skillIds.includes(id) || declaredNames.has(id.toLowerCase());
                const s = skillLoader.resolveBody(declared ? definition.tenantId : executionTenantId, id);
                return s ? `## Skill: ${s.name}\n${s.description ? s.description + '\n' : ''}${s.content}` : null;
              })
              .filter(Boolean as unknown as (x: string | null) => x is string)
          : [];
        if (skillBlocks.length > 0) {
          parts.push(`Loaded skills:\n\n${skillBlocks.join('\n\n')}`);
        }
      }
    }

    // 4.5. Skill Capture nudge (opt-in; purely instructional, non-fatal)
    if (definition.skillNudgeInterval && definition.skillNudgeInterval > 0) {
      const ownedSkillNames = this.resolveSkills(definition.tenantId, definition.skills ?? [])
        .map((s) => s.name);
      const ownedList = ownedSkillNames.length > 0 ? ownedSkillNames.join(', ') : 'none yet';
      parts.push(
        `Skill Capture: Every ${definition.skillNudgeInterval} turns, consider whether anything reusable was ` +
        `learned that is worth capturing as a skill, or refining an existing one. ` +
        `Skills you currently possess: ${ownedList}. ` +
        `You may create new skills via the skill_create tool or refine existing (non-pinned) ones via skill_patch.`,
      );

      // STRONG/ACTIONABLE nudge — only on hard turn counter multiples of the interval.
      // When `turn` is undefined (e.g. single-shot dispatch), never show this.
      if (
        turn !== undefined &&
        turn > 0 &&
        turn % definition.skillNudgeInterval === 0
      ) {
        parts.push(
          `SKILL-CAPTURE TURN: now is the moment to act. If anything reusable was learned this session, call ` +
          `skill_create to capture it, or skill_patch to refine an existing (non-pinned) skill. ` +
          `If nothing is worth saving, continue normally.`,
        );
      }
    }

    // 4.75. Relevant memory (non-fatal; fallback to nothing on any failure)
    try {
      const memories = await agentMemoryManager.prefetchForPrompt(
              executionTenantId,
        definition.id ?? definition.name,
      );
      if (memories && memories.trim().length > 0) {
        // Cap injected memory to avoid silently ballooning the context window.
        // A large memory store could push the prompt near its limit with no
        // guardrail; truncate and note how many memories were omitted.
        const maxChars = 2000;
        const truncated = memories.length > maxChars
          ? memories.slice(0, maxChars) + `\n[truncated ${memories.length - maxChars} chars of memory]`
          : memories;
        parts.push(`Relevant memory:\n\n${truncated}`);
      }
    } catch {
      // Memory prefetch is best-effort; never block the run on it.
    }

    // 5. Tool constraints
    // NOTE: empty/absent allowedTools now means "full standard set" (Phase 2c
    // tools-always-on): the gateway passes every registered tool via the API
    // `tools` array. Emitting a "no tools" line here would contradict that, so
    // the constraint block is only emitted for an explicit non-empty list.
    // normalizeAllowedTools also coerces the unbracketed `tools:` frontmatter
    // string shape (bare string vs string[]) so imported agents don't crash.
    const toolNames = normalizeAllowedTools(definition.allowedTools);
    if (toolNames.length > 0) {
      parts.push(`You have access to these tools: ${toolNames.join(', ')}. Only use the tools listed here.`);
    }

    // 6. Verify-on-stop self-check nudge (opt-in)
    if (definition.verifyOnStop) {
      parts.push(
        'Before finishing, perform a self-check: verify your final answer is correct, complete, and free ' +
        'of errors or unresolved steps. If something is wrong, fix it before responding.',
      );
    }

    return parts.join('\n\n');
  }

  /**
   * Resolve an agent's linked skills by id or name, scoped to its tenant.
   * Thin wrapper over the shared SkillLoader (progressive disclosure).
   */
  private resolveSkills(tenantId: string, skillRefs: string[]): { name: string; description: string; content: string }[] {
    return skillRefs.map((ref) => skillLoader.resolveBody(tenantId, ref)).filter(Boolean) as {
      name: string;
      description: string;
      content: string;
    }[];
  }

  /**
   * Determine which model to use for this agent.
   */
  resolveModel(definition: AgentDefinition): string {
    if (definition.preferredModel) {
      return definition.preferredModel;
    }

    // Fallback based on model tier
    switch (definition.modelTier) {
      case 'premium': return 'auto-smart';
      case 'budget': return 'auto-fast';
      default: return 'auto';
    }
  }

  /**
   * Whether the current request targets an exact provider/model beyond the
   * agent's resolved alias. If so, the agent layer must NOT silently retry
   * with a different model, because the caller explicitly demanded this model.
   */
  isExplicitlyPinned(bodyModel: string, resolvedModel: string): boolean {
    const trimmed = bodyModel.trim();
    if (trimmed !== resolvedModel && trimmed.length > 0) return true;
    return trimmed.includes('/');
  }

  /**
   * Heuristic retry classification for provider/model errors raised by
   * `router.route(...)`. Retryable errors are transient/overloaded/5xx-ish
   * upstream failures. Non-retryable errors include context/protocol/budget
   * refusals and explicit provider-model pins handled elsewhere.
   */
  classifyProviderError(error: unknown): { retryable: boolean; reason: string } {
    const message = error instanceof Error ? error.message : String(error);

    if (/context length|token limit|too many tokens|prompt too long/i.test(message)) {
      return { retryable: false, reason: 'context_length_exceeded' };
    }
    if (/budget|quota exceeded|insufficient quota|billing|payment/i.test(message)) {
      return { retryable: false, reason: 'quota_or_budget_failure' };
    }
    if (/invalid request|bad request|unsupported|invalid api key|auth|401|403/i.test(message)) {
      return { retryable: false, reason: 'auth_or_request_invalid' };
    }
    if (/timed out|timeout|503|502|500|rate limit|overloaded|unavailable|temporarily/i.test(message)) {
      return { retryable: true, reason: 'provider_502_or_overload' };
    }
    if (error instanceof Error && error.name === 'ProviderUnavailableError') {
      return { retryable: true, reason: 'provider_unavailable' };
    }

    // Conservative default: do not retry unknown error shapes, because they
    // may reflect prompt/guardrail/tool-block rejections that should bubble
    // through unchanged.
    return { retryable: false, reason: 'unknown_error_shape' };
  }

  /**
   * Ask the router to resolve a fallback alias for the current agent model.
   * This intentionally reuses `resolveModel()` as the selector heuristic
   * because it is already the shared source-of-truth for agent model naming.
   * It returns `null` when no fallback should be attempted.
   */
  resolveFallbackModel(definition: AgentDefinition, currentModel: string): string | null {
    if (!currentModel || currentModel === 'auto') {
      // Already a generic alias: try the next tier down to avoid retrying the
      // same meta-model against the same primary candidate set when the
      // primary is likely unhealthy.
      if (definition.modelTier === 'premium') return 'auto';
      if (definition.modelTier === 'auto') return 'auto-fast';
      return null;
    }

    if (currentModel === 'auto-smart') return 'auto';
    if (currentModel === 'auto') return 'auto-fast';
    if (currentModel === 'auto-fast') return null;

    // Unknown alias/prefix convention; do not guess another provider/model
    // string — safer to fall through by returning null and letting the error
    // surface naturally.
    return null;
  }

  /**
   * Record an execution result for tracking and billing.
   * Calculates actual cost from model pricing via the billing service.
   */
  async recordExecution(
    context: AgentExecutionContext,
    input: string,
    output: string,
    toolsUsed: string[],
    modelUsed: string,
    inputTokens: number,
    outputTokens: number,
    durationMs: number,
    status: 'success' | 'error' = 'success',
    error?: string,
    providerId?: string,
  ): Promise<void> {
    // Calculate cost from model pricing
    let costCents = 0;
    if (inputTokens > 0 || outputTokens > 0) {
      const resolvedProvider = providerId ?? this.extractProvider(modelUsed);
      const resolvedModel = this.extractModel(modelUsed);

      if (resolvedProvider && resolvedModel) {
        try {
          const pricing = resolvedProvider ? await billingService.getModelPricing(resolvedProvider, resolvedModel) : null;
          if (pricing) {
            costCents = billingService.calculateCost(inputTokens, outputTokens, pricing);
          }
        } catch (err) {
          logger.warn({ modelUsed, error: err }, 'Failed to calculate agent execution cost');
        }
      }
    }

    await agentRegistryService.recordExecution({
      agentInstanceId: context.instanceId,
      tenantId: context.tenantId,
      input,
      output,
      toolsUsed,
      modelUsed,
      inputTokens,
      outputTokens,
      costCents,
      durationMs,
      status,
      error,
    });
  }

  /**
   * Create an execution record and return it (with id).
   * Used by the chat runtime to link evaluations to the execution they score.
   */
  async createExecution(
    context: AgentExecutionContext,
    input: string,
    output: string,
    toolsUsed: string[],
    modelUsed: string,
    inputTokens: number,
    outputTokens: number,
    durationMs: number,
    status: 'success' | 'error' = 'success',
    error?: string,
  ): Promise<AgentExecution | null> {
    let costCents = 0;
    if (inputTokens > 0 || outputTokens > 0) {
      const resolvedProvider = this.extractProvider(modelUsed);
      const resolvedModel = this.extractModel(modelUsed);
      try {
        const pricing = resolvedProvider ? await billingService.getModelPricing(resolvedProvider, resolvedModel) : null;
        if (pricing) {
          costCents = billingService.calculateCost(inputTokens, outputTokens, pricing);
        }
      } catch (err) {
        logger.warn({ modelUsed, error: err }, 'Failed to calculate agent execution cost');
      }
    }
    return agentRegistryService.recordExecution({
      agentInstanceId: context.instanceId,
      tenantId: context.tenantId,
      input,
      output,
      toolsUsed,
      modelUsed,
      inputTokens,
      outputTokens,
      costCents,
      durationMs,
      status,
      error,
    });
  }

  /**
   * Extract provider ID from a model string like "openai/gpt-4o" or "gpt-4o".
   */
  private extractProvider(model: string): string | null {
    if (model.includes('/')) {
      return model.split('/')[0];
    }
    // Common model-to-provider mappings
    if (model.startsWith('gpt-') || model.startsWith('o1') || model.startsWith('o3')) return 'openai';
    if (model.startsWith('claude-')) return 'anthropic';
    if (model.startsWith('gemini-')) return 'google';
    if (model.startsWith('deepseek-')) return 'deepseek';
    return null;
  }

  /**
   * Extract model ID from a model string like "openai/gpt-4o" or "gpt-4o".
   */
  extractModel(model: string): string {
    if (model.includes('/')) {
      return model.split('/').slice(1).join('/');
    }
    return model;
  }

  /** Summarize a completed execution into a lightweight evaluation record. */
  async evaluateExecution(context: AgentExecutionContext, execution: {
    id: string;
    output: string | null;
    toolsUsed: string[];
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    status: string;
    error: string | null;
  }, steps: Array<{ tool_calls: any[]; tool_results: any[] }>, maxSteps: number): Promise<{
    toolSuccessRate: number;
    budgetAdherence: number;
    turnEfficiency: number;
    score: number;
    breakdown: Record<string, unknown>;
  } | null> {
    const toolCalls = steps.flatMap((s) => s.tool_calls ?? []);
    const toolResults = steps.flatMap((s) => s.tool_results ?? []);
    const successfulToolResults = toolResults.filter((tr) => !tr.error);
    const toolSuccessRate = toolCalls.length > 0 ? successfulToolResults.length / toolCalls.length : 1;
    const budgetAdherence =
      execution.status === 'success' && maxSteps > 0
        ? Math.max(0, 1 - steps.length / maxSteps)
        : 0;
    const turnEfficiency = maxSteps > 0 ? Math.max(0, 1 - steps.length / maxSteps) : 0;
    const score = Number(
      (
        toolSuccessRate * 0.5 +
        budgetAdherence * 0.25 +
        turnEfficiency * 0.25
      ).toFixed(4),
    );

    const evaluation = {
      toolSuccessRate: Number(toolSuccessRate.toFixed(4)),
      budgetAdherence: Number(budgetAdherence.toFixed(4)),
      turnEfficiency: Number(turnEfficiency.toFixed(4)),
      score: Number(score.toFixed(4)),
      breakdown: {
        steps,
        toolCallCount: toolCalls.length,
        toolResultCount: toolResults.length,
        successfulToolResults: successfulToolResults.length,
        maxSteps,
      },
    };

    // Persist the evaluation so it appears in the evaluations endpoint.
    try {
      await agentRegistryService.createEvaluation(context.tenantId, {
        agentInstanceId: context.instanceId,
        executionId: execution.id,
        toolSuccessRate: evaluation.toolSuccessRate,
        budgetAdherence: evaluation.budgetAdherence,
        turnEfficiency: evaluation.turnEfficiency,
        score: evaluation.score,
        breakdown: evaluation.breakdown,
        status: execution.status === 'success' ? 'success' : 'error',
      });
    } catch (err) {
      logger.warn({ executionId: execution.id, error: err }, 'failed_to_persist_evaluation');
    }

    return evaluation;
  }

}

export const agentRuntimeService = new AgentRuntimeService();
