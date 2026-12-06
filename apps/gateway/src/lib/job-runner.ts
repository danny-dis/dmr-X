import {
  jobStore,
  buildPlanPrompt,
  parsePlanResponse,
  materializePlan,
  runJobPass,
  type AgentSummary,
  type JobRunResult,
  type JobTask,
  type PlannedTask,
  type TaskExecutionResult,
  type TaskExecutor,
} from '@dmr-x/agent-runtime';
import { logger } from '@dmr-x/utils';

// ---------------------------------------------------------------------------
// Job runner
//
// Gateway-side glue between a stored job and the work that fulfils it:
//
//   planJob   brief -> LLM -> parsed plan -> real tasks
//   createTaskExecutor  a TaskExecutor that runs one task by calling an agent
//   driveJob  repeats runJobPass until the job stops making progress
//
// The orchestrator lives in services/ and may not import from apps/, so it
// takes an injected executor. This file supplies the real one. It reaches the
// gateway over HTTP rather than importing the chat loop directly, which is the
// pattern agent-scheduler.ts already uses for scheduled runs.
// ---------------------------------------------------------------------------

/** A hung agent call must not hang a job forever. */
const DEFAULT_CALL_TIMEOUT_MS = 300_000;

/** Upper bound on passes so a mis-planned job cannot loop indefinitely. */
const DEFAULT_MAX_PASSES = 20;

/**
 * Total time driveJob may spend *sleeping* on scheduled task retries within a
 * single run. Retries exist for transient upstream failures (provider 500s,
 * rate limits), which clear in seconds to a couple of minutes — so a bounded
 * wait recovers the job, while the bound stops one job holding a queue slot
 * forever when a provider is genuinely down.
 */
const DEFAULT_MAX_RETRY_WAIT_MS = 10 * 60_000;

/** How many agents may be offered to the planner in one prompt. */
const PLANNING_AGENT_LIMIT = 60;

/**
 * Models the planner will try, best first.
 *
 * Decomposition is the highest-leverage call in a job: a bad plan is paid for
 * by every agent that then executes it, so the coordinator gets the strongest
 * model rather than the cheapest. 'auto-smart' ranks candidates purely on
 * quality; the lower tiers exist because a planning failure blocks the job
 * entirely, and a plan from a weaker model beats no plan at all.
 *
 * DMRX_PLANNER_MODEL pins a specific model and disables the ladder.
 */
const PLANNER_MODEL_LADDER = ['auto-smart', 'auto-reasoning', 'auto'] as const;

export interface GatewayCallOptions {
  gatewayUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
}

interface ResolvedGateway {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
}

function resolveGateway(opts: GatewayCallOptions = {}): ResolvedGateway {
  const url = opts.gatewayUrl ?? process.env.DMRX_GATEWAY_URL ?? 'http://localhost:47113';
  const key = opts.apiKey ?? process.env.DMRX_INTERNAL_API_KEY;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers['authorization'] = `Bearer ${key}`;
  return { url, headers, timeoutMs: opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS };
}

interface GatewayResponse {
  ok: boolean;
  status: number;
  body: any;
}

/** Transport-level retries. See callGateway for why these happen at all. */
const TRANSPORT_RETRIES = 2;
const TRANSPORT_RETRY_DELAY_MS = 1_500;

/**
 * Call the gateway. Never throws — transport failures come back as ok:false.
 *
 * Connection-level failures are retried, HTTP errors are not. These calls go
 * to the gateway's own port, and sql.js is synchronous WebAssembly on the one
 * JS thread: while a query runs, nothing else is serviced, so a self-call can
 * have its socket closed under load. Retrying a dropped connection is safe;
 * retrying a 4xx or 5xx would just repeat work the server already rejected or
 * already performed.
 *
 * `extraHeaders` are merged over gw.headers (per-call overrides such as
 * x-quality-target, which the chat route reads from the header only).
 */
async function callGateway(
  gw: ResolvedGateway,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<GatewayResponse> {
  let lastMessage = 'request failed';
  const headers = { ...gw.headers, ...extraHeaders };

  for (let attempt = 0; attempt <= TRANSPORT_RETRIES; attempt++) {
    try {
      const res = await fetch(`${gw.url}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(gw.timeoutMs),
      });
      let parsed: any = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      return { ok: res.ok, status: res.status, body: parsed };
    } catch (error) {
      lastMessage = error instanceof Error ? error.message : String(error);
      // A timeout means the work may still be running server-side; repeating it
      // would double-charge the caller. Only reconnect on a dropped socket.
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      if (isTimeout || attempt === TRANSPORT_RETRIES) break;
      logger.warn({ path, attempt: attempt + 1, err: lastMessage }, 'job-runner: retrying gateway call');
      await new Promise((r) => setTimeout(r, TRANSPORT_RETRY_DELAY_MS * (attempt + 1)));
    }
  }

  return { ok: false, status: 0, body: { error: { message: lastMessage } } };
}

/** Pull assistant text out of whichever response shape the gateway returned. */
function extractText(body: any): string {
  return (
    body?.content ??
    body?.output ??
    body?.result ??
    body?.choices?.[0]?.message?.content ??
    ''
  );
}

/**
 * Planner-scoped completion text extraction.
 *
 * The shared extractText above short-circuits on `??`: an empty-string
 * top-level `content`/`output`/`result` (envelope/proxy shapes) shadows the
 * real plan in `choices[0].message.content`, and a content-parts array is
 * returned raw so `.trim()` throws. Walk candidates in priority order and
 * return the first non-blank string after normalising parts → text; fall back
 * to the first stringified candidate so a genuinely empty body still reads as
 * empty rather than inventing a plan.
 *
 * Deliberately planner-only: extractText is also used by createTaskExecutor
 * (HIGH blast radius) and must not change behaviour for agent chat summaries.
 */
function extractPlannerText(body: any): string {
  const candidates: unknown[] = [
    body?.choices?.[0]?.message?.content,
    body?.content,
    body?.output,
    body?.result,
    body?.choices?.[0]?.text,
  ];

  const normalize = (value: unknown): string => {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      // Anthropic-style content parts: [{ type: 'text', text: '...' }, ...]
      return value
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object') {
            const record = part as Record<string, unknown>;
            if (typeof record.text === 'string') return record.text;
            if (typeof record.content === 'string') return record.content;
          }
          return '';
        })
        .join('');
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record.text === 'string') return record.text;
      if (typeof record.content === 'string') return record.content;
    }
    return '';
  };

  let firstString = '';
  for (const candidate of candidates) {
    const text = normalize(candidate);
    if (text.trim() !== '') return text;
    if (firstString === '' && typeof candidate === 'string') firstString = text;
  }
  return firstString;
}

function buildTaskMessage(task: JobTask, boardContext: string): string {
  const parts = [`Task: ${task.title}`, `Job: ${task.jobId}`];
  if (task.description) parts.push(`\nDescription:\n${task.description}`);
  if (task.deliverable) parts.push(`\nDeliverable:\n${task.deliverable}`);
  if (task.acceptance) parts.push(`\nAcceptance criteria:\n${task.acceptance}`);
  // boardContext is already a fenced untrusted-data block. Append it verbatim;
  // reformatting or unwrapping it would break the fence it relies on.
  if (boardContext) parts.push(`\n${boardContext}`);
  return parts.join('\n');
}

/**
 * Build the executor the orchestrator calls for each task. It resolves an
 * agent (using the task's assignment, or asking /agentic/dispatch to pick one),
 * sends the task plus its dependency context, and reports the outcome.
 *
 * It never throws: every failure is returned as ok:false so the orchestrator
 * can record a failed task rather than stranding it.
 */
export function createTaskExecutor(opts: GatewayCallOptions = {}): TaskExecutor {
  const gw = resolveGateway(opts);

  return async ({ task, boardContext }): Promise<TaskExecutionResult> => {
    const failure = (error: string, agentName = 'unassigned'): TaskExecutionResult => ({
      ok: false,
      agentName,
      summary: '',
      error,
    });

    try {
      let instanceId = task.assignedInstanceId ?? null;

      // No agent assigned at plan time: let DMR-X choose one for this task.
      if (!instanceId) {
        const dispatch = await callGateway(gw, 'POST', '/v1/agentic/dispatch', {
          task: [task.title, task.description].filter(Boolean).join('\n'),
          run: false,
        });
        if (!dispatch.ok) {
          return failure(`agent selection failed: ${dispatch.status} ${JSON.stringify(dispatch.body)}`);
        }
        instanceId =
          dispatch.body?.instanceId ??
          dispatch.body?.instance?.id ??
          dispatch.body?.selected?.instanceId ??
          dispatch.body?.selected?.id ??
          null;
      }

      if (!instanceId) return failure('no agent available for task');

      const chat = await callGateway(
        gw,
        'POST',
        `/v1/agents/${encodeURIComponent(instanceId)}/chat`,
        { messages: [{ role: 'user', content: buildTaskMessage(task, boardContext) }], stream: false },
      );

      if (!chat.ok) {
        return failure(`agent call failed: ${chat.status} ${JSON.stringify(chat.body)}`, instanceId);
      }

      // HTTP success only confirms transport. Explicit operation states must
      // be completed; status-absent responses retain legacy compatibility.
      const status = chat.body?.status;
      let operationError = status !== undefined && (typeof status !== 'string' || status !== 'completed')
        ? `agent operation did not complete: ${typeof status === 'string' ? status : JSON.stringify(status)}`
        : undefined;
      // Only the legacy top-level result operation envelope is supported here.
      // Historical tool results and artifact metadata can contain recovered errors.
      const resultEnvelope = chat.body?.result;
      const resultError = resultEnvelope !== null && typeof resultEnvelope === 'object' && !Array.isArray(resultEnvelope)
        ? resultEnvelope.error
        : undefined;
      const responseError = chat.body?.error ?? resultError;
      if (responseError != null) {
        // HTTP-decoded JSON cannot contain cycles or functions. Serialize any
        // non-string diagnostic, rather than coercing objects with a toString key.
        const message = responseError.message ?? responseError;
        const detail = typeof message === 'string' ? message : JSON.stringify(message);
        operationError = `${operationError ?? 'agent operation failed'}: ${detail}`;
      }
      const usage = chat.body?.usage ?? {};
      // Prefer the run totals the chat route reports. `usage` is the final
      // step only, so billing a multi-step run from it undercounts everything
      // before the last turn. Keep partial text and measured spend on failures.
      return {
        ok: operationError === undefined,
        ...(operationError === undefined ? {} : { error: operationError }),
        agentName: chat.body?.agentName ?? instanceId,
        summary: extractText(chat.body),
        artifacts: [],
        openQuestions: [],
        forNext: [],
        costUsd: Number(chat.body?.costUsd ?? usage.cost ?? usage.total_cost ?? 0) || 0,
        tokens:
          Number(chat.body?.totalTokens ?? usage.total_tokens ?? usage.totalTokens ?? 0) || 0,
      };
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };
}

export type PlanJobResult = { ok: true; taskCount: number } | { ok: false; error: string };

/**
 * Turn a job's brief into tasks. Asks a model to decompose it, parses the
 * response, and persists the plan — but only if the plan is sound, since
 * materializePlan throws rather than writing a cyclic or dangling graph.
 *
 * A job is planned once. Planning twice would duplicate every task.
 */
export async function planJob(
  tenantId: string,
  jobId: string,
  opts: GatewayCallOptions & { model?: string } = {},
): Promise<PlanJobResult> {
  const gw = resolveGateway(opts);

  const job = jobStore.getJob(tenantId, jobId);
  if (!job) return { ok: false, error: 'job not found' };
  if (jobStore.listTasks(tenantId, jobId).length > 0) {
    return { ok: false, error: 'job already planned' };
  }

  if (job.status === 'planning') return { ok: false, error: 'job already planning' };
  if (!['intake', 'failed'].includes(job.status)) return { ok: false, error: `job is ${job.status} and cannot be planned` };
  // Claim before the first async gap. The single gateway JS thread cannot
  // admit another planner for this job while fetching roster/model data.
  const claimed = jobStore.updateJobStatus(tenantId, jobId, 'planning');
  if (!claimed || claimed.status !== 'planning') return { ok: false, error: 'job planning was not admitted' };
  const failPlanning = () => {
    if (jobStore.getJob(tenantId, jobId)?.status === 'planning' && jobStore.listTasks(tenantId, jobId).length === 0) {
      jobStore.updateJobStatus(tenantId, jobId, 'failed');
    }
  };

  // Cap the roster. Every agent listed here is serialised into the planning
  // prompt, so an unbounded tenant (a bulk import can create hundreds) would
  // send a vast prompt on every plan and pay for it in tokens each time.
  const instances = await callGateway(
    gw,
    'GET',
    `/v1/agents/instances?status=active&limit=${PLANNING_AGENT_LIMIT}`,
  );
  const agents: AgentSummary[] = (instances.body?.items ?? [])
    .slice(0, PLANNING_AGENT_LIMIT)
    .map((item: any) => ({
      instanceId: item.id,
      name: item.definitionHumanName ?? item.definitionName ?? item.id,
      description: item.definitionDescription ?? undefined,
      category: item.definitionCategory ?? undefined,
    }));

  const totalAgents = Number(instances.body?.total ?? agents.length);
  if (totalAgents > agents.length) {
    logger.warn(
      { tenantId, jobId, totalAgents, offered: agents.length },
      'job-runner: agent roster truncated for planning prompt',
    );
  }

  const prompt = buildPlanPrompt(job, agents);

  // Try each tier in turn. A model can fail here by erroring, by returning
  // nothing, or by returning prose instead of JSON -- all three block the job
  // equally, so all three fall through to the next tier rather than only
  // transport errors doing so.
  const models = opts.model
    ? [opts.model]
    : process.env.DMRX_PLANNER_MODEL
      ? [process.env.DMRX_PLANNER_MODEL]
      : [...PLANNER_MODEL_LADDER];

  let plan: PlannedTask[] | null = null;
  let lastError = 'no planner model produced a usable plan';

  for (const model of models) {
    // quality_target is a body field the chat route's Zod schema strips —
    // the route only reads the x-quality-target header (default 'balanced').
    // Sending frontier in the body alone silently planned at balanced quality.
    const completion = await callGateway(
      gw,
      'POST',
      '/v1/chat/completions',
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: false,
        // The planning prompt embeds the full agent roster and is complex
        // enough to trip Router.route's decomposition heuristic. Composite
        // fan-out was returning HTTP 200 with empty content (planner 422).
        // Explicit decompose:false keeps this on the single-pass path.
        decompose: false,
        // Kept for any future body-aware path; the header below is what
        // chat.routes.ts actually honors today.
        quality_target: 'frontier',
      },
      { 'x-quality-target': 'frontier' },
    );

    const resolved = completion.body?.model;
    const finish = completion.body?.choices?.[0]?.finish_reason;

    if (!completion.ok) {
      lastError = `planning call failed: ${completion.status}`;
      logger.warn({ tenantId, jobId, model, status: completion.status }, 'job-runner: planner call failed');
      continue;
    }

    const raw = extractPlannerText(completion.body);

    // An empty response and an unparseable one have different causes -- a
    // provider error or a truncated generation, versus a model ignoring the
    // requested format -- so they are reported separately rather than both
    // surfacing as "could not parse plan".
    if (!raw.trim()) {
      lastError = 'planner returned an empty response';
      logger.warn({ tenantId, jobId, model, resolved, finish }, 'job-runner: planner returned nothing');
      continue;
    }

    const attempt = parsePlanResponse(raw);
    if (attempt.ok) {
      plan = attempt.tasks;
      logger.info({ tenantId, jobId, model, resolved, tasks: plan.length }, 'job-runner: plan accepted');
      break;
    }

    // Carry a snippet of what came back; "unparseable" alone says nothing
    // about how to fix it.
    const snippet = raw.slice(0, 300).replace(/\s+/g, ' ');
    lastError = `could not parse plan: ${attempt.error} (model said: ${snippet})`;
    logger.warn(
      { tenantId, jobId, model, resolved, finish, length: raw.length, snippet },
      'job-runner: planner response could not be parsed, trying next tier',
    );
  }

  if (!plan) {
    failPlanning();
    return { ok: false, error: lastError };
  }

  const parsed = { ok: true as const, tasks: plan };

  try {
    const created = materializePlan(tenantId, jobId, parsed.tasks);
    // A materialized draft is not running: only explicit enqueue may start it.
    return { ok: true, taskCount: created.length };
  } catch (error) {
    failPlanning();
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run passes until the job stops progressing. Each pass runs every currently
 * unblocked task, so a chain of N dependent tasks needs N passes.
 *
 * Three stop conditions matter: a pass that reports 'running' while having run
 * nothing made no progress and would spin forever, maxPasses bounds a plan
 * that somehow keeps producing work, and a 'blocked' state that is only
 * waiting on a scheduled retry is slept through rather than returned.
 *
 * That last case is why a transient provider failure used to kill a job
 * outright: runTask parks a retryable failure as 'pending' with a future
 * `retryAfter`, readyTasks correctly skips it, so the scheduler reports
 * 'blocked' — and returning there stranded the job. Nothing re-queues a
 * blocked job, so its scheduled retry never fired even though the job had
 * budget, attempts remaining, and a healthy gateway. Waiting for the earliest
 * retryAfter and running another pass is what actually makes maxRetries mean
 * something.
 */
export async function driveJob(
  tenantId: string,
  jobId: string,
  executor: TaskExecutor,
  opts: { maxPasses?: number; maxRetryWaitMs?: number } = {},
): Promise<JobRunResult> {
  const maxPasses = opts.maxPasses ?? DEFAULT_MAX_PASSES;
  const maxRetryWaitMs = opts.maxRetryWaitMs ?? DEFAULT_MAX_RETRY_WAIT_MS;
  let retryWaitBudgetMs = maxRetryWaitMs;
  let last: JobRunResult = { state: 'empty', ranTaskIds: [] };

  for (let pass = 0; pass < maxPasses; pass++) {
    last = await runJobPass(tenantId, jobId, executor);

    if (last.state === 'blocked') {
      // Only a retry-scheduled block is recoverable. A real deadlock (cycle,
      // dangling dep, cancelled dependency) has no retryAfter to wait for and
      // must still be returned to the caller.
      const waitMs = msUntilNextRetry(tenantId, jobId);
      if (waitMs === null) return last;

      if (waitMs > retryWaitBudgetMs) {
        logger.warn(
          { jobId, waitMs, retryWaitBudgetMs },
          'job-runner: next retry is beyond the wait budget, leaving job blocked',
        );
        return { ...last, reason: `${last.reason ?? 'blocked'} (retry exceeds wait budget)` };
      }

      logger.info({ jobId, pass, waitMs }, 'job-runner: waiting for scheduled task retry');
      await new Promise((r) => setTimeout(r, waitMs));
      retryWaitBudgetMs -= waitMs;
      continue;
    }

    if (last.state !== 'running') return last;

    if (last.ranTaskIds.length === 0) {
      logger.warn({ jobId, pass }, 'job-runner: pass made no progress, stopping');
      return { ...last, reason: 'no progress' };
    }
  }

  logger.warn({ jobId, maxPasses }, 'job-runner: max passes reached');
  return { ...last, reason: 'max passes reached' };
}

/**
 * Milliseconds until the earliest scheduled retry among a job's pending
 * tasks, or null when no task is waiting on one (a genuine deadlock).
 *
 * A retryAfter already in the past returns 0 — the task is due now, so the
 * next pass should run immediately rather than sleeping.
 */
function msUntilNextRetry(tenantId: string, jobId: string): number | null {
  const now = Date.now();
  let earliest: number | null = null;

  for (const task of jobStore.listTasks(tenantId, jobId)) {
    if (task.status !== 'pending' || !task.retryAfter) continue;
    const at = new Date(task.retryAfter).getTime();
    if (Number.isNaN(at)) continue;
    if (earliest === null || at < earliest) earliest = at;
  }

  if (earliest === null) return null;
  // +250ms so the pass lands just after the backoff window, not exactly on it.
  return Math.max(0, earliest - now + 250);
}
