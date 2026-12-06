# The receptionist: multi-agent job delegation for DMR-X

> Status: **design, not implemented**. Written 2026-08-04.
> Nothing in this document exists in the codebase yet unless explicitly
> marked "EXISTS TODAY".

## 0. Positioning: the four doors

DMR-X is the endpoint an external agent calls for work it cannot do itself. External agents use four entry points:

| Door | What an outside agent gets | State today |
|---|---|---|
| **Inference** | Any model, in *its own* wire format (OpenAI / Anthropic / Gemini) | **Shipped.** The original product |
| **Tools** | ~45 MCP tools without wiring up 45 integrations | **Shipped.** `services/mcp-server` |
| **Skills** | Reusable instruction bundles it can load into its own context | **Half-built.** Real internally, not exposed outward — see below |
| **Labour** | Delegate a whole job; DMR-X picks who does it | **Designed only.** This document |

These are parts of one offering. An agent that reaches its own limits calls DMR-X for a larger model, tools, instructions, or a specialist agent.

### The skills gap

Corrected 2026-08-04 after reading the code: an earlier draft of this section said no skill tools existed over MCP.

What exists: `dmrx_list_skills` (`tools.ts:405`, implemented
`server.ts:4491`) and `dmrx_import_repo`. Backed by real gateway routes in
`apps/gateway/src/routes/skill.routes.ts`: full CRUD plus import.

What is broken:

1. `dmrx_list_skills` maps its results to `{ id, name }` only
   (`server.ts:4527-4530`), discarding description and tags that the
   gateway already returned. A caller sees a list of bare names and cannot
   tell what any skill does.
2. There is no `dmrx_get_skill`. Even having chosen a name, a caller cannot
   fetch the skill body, even though `GET /v1/skills/:id` exists and works
   (`skill.routes.ts:68`).

The gateway side is complete. The MCP side truncates the payload and omits the fetch, so closing the gap is a small change against endpoints that already work. A skill is a fetchable instruction bundle that the caller loads into its own context (Anthropic's Agent Skills).

Do this before the Receptionist phases. It is days of work, it does not depend on §3 to §12, and it makes the one-stop shop claim accurate.

## 1. The vision

DMR-X should behave like a room full of the freelancers a company needs.

- A company deploys DMR-X and defines its agents in the UI.
- Any person, or any tool such as someone's Claude Code, sends DMR-X a job: "build me this game" or "ship this service".
- DMR-X figures out internally who is best suited, assigns the work,
  lets those agents collaborate and re-delegate among themselves, and
  hands back a delivered result.
- Because the agent definitions are shared and versioned, the same job
  produces consistent, reproducible results for everyone in the org.

Interactions are jobs with outcomes. Most of this design follows from that choice.

## 2. What already exists vs. what's missing

### Exists today (real, working)

| Capability | Where |
|---|---|
| Agent definitions: prompt, model policy, `allowedTools[]`, skills, triggers | `services/agent-registry/src/agent-schema.ts` |
| Instance deployment + CRUD + marketplace + import | `services/agent-registry/src/agent-registry.service.ts` |
| Real multi-turn tool-calling loop (the live one) | `apps/gateway/src/routes/agent-chat-loop.ts` |
| Durable, crash-safe, resumable sessions in SQLite | `services/agent-runtime/src/agent-session.store.ts` |
| Human-in-the-loop approval gate, checkpoint/resume | `agent-chat-loop.ts` |
| Point-to-point delegation to a **named** subagent | `services/agent-runtime/src/agent-delegate.ts` |
| External tool surface over MCP | `services/mcp-server/src/server.ts`, `tools.ts` |
| Per-execution scoring (tool success, budget, turn efficiency) | `evaluateExecution` |

Agents run, call tools, persist, resume, and can hand off.

### Missing: the four real gaps

1. Capability routing exists in a basic form, but only for one agent. Corrected 2026-08-04 after reading the code: `POST /agentic/dispatch`
   (`apps/gateway/src/routes/agent-dispatch.routes.ts:103`) already accepts a
   free-text `task` plus optional `category`/`tags`, selects an agent, and
   can `run` it. "Hand DMR-X a task, it picks who does it" is real today for a single agent.

   The missing pieces are above that level. The endpoint picks one agent for one task. There is no decomposition into a task graph, no multi-agent
   collaboration, no shared context, no integrate/verify step. §5.3's matcher
   should upgrade this endpoint's selection logic. §5.3 stages 1/2/4 (structured prefilter,
   deterministic single-candidate path, fail-loudly on zero) are the concrete
   improvements it needs.

2. Delegation is single-shot and context-free by design.
   `agent-delegate.ts` deliberately hides the parent conversation from the child and gives the child no tools. That was a reasonable safety and token choice for one-off lookups, but it makes collaboration impossible: no passing context, no returning partial work, and no re-delegating a sub-piece.

3. The MCP door does not reach the agent layer at all.
   Verified against `services/mcp-server/src/tools.ts`: the only agent-facing
   MCP tools are `dmrx_import_repo` (pull agents/skills from GitHub) and
   `dmrx_list_skills`. Both are inbound. They populate DMR-X or read its catalogue. Neither invokes anything. There is no `dmrx_run_agent`, no
   `dmrx_dispatch_task`, no job intake.

   The agent layer is reachable over raw HTTP only:
   `POST /v1/agents/:instanceId/chat` for a named agent,
   `POST /agentic/dispatch` for auto-selection. An external Claude Code
   speaking MCP gets inference and tools, and cannot see that DMR-X has agents at all.

   Two thin MCP tools wrapping endpoints that already work, `dmrx_run_agent` and `dmrx_dispatch_task`, would open the labour door before any Receptionist phase ships. Do this with the skill tools in §0.

4. Reproducibility is per-run, not per-outcome. Agent definitions are versioned and model policy is pinned per agent.
   But `evaluateExecution` scores a single execution, and there is no acceptance-criteria/verification loop attached to a job. Making results consistent and reproducible across everyone requires acceptance criteria on the job.

### Also worth fixing while we're here

`packages/utils/src/tool-orchestrator.ts` (`executeToolLoop`) is dead code. Nothing calls it. The live loop is `agent-chat-loop.ts`. Its test file only covers string helpers, so coverage looks better than it is. Do not use it for the Receptionist. Either delete it or fold its ideas into `agent-chat-loop.ts`, so there is exactly one tool loop.

## 3. Architecture

```
  external caller (Claude Code / UI / API)
              │  dmrx_delegate_job("build a 2D platformer …")
              ▼
    ┌───────────────────────┐
    │    THE RECEPTIONIST   │   meta-agent, hub-and-spoke coordinator
    │  intake → decompose   │
    │  → match → assign     │
    │  → integrate → verify │
    └───────────┬───────────┘
                │ reads
        ┌───────▼────────┐
        │ CapabilityIndex │  ← derived from agent definitions
        └───────┬────────┘
                │ assigns tasks
   ┌────────────┼────────────┬─────────────┐
   ▼            ▼            ▼             ▼
 gamedev-   backend-      qa-agent     art-agent
 agent      agent
   └────────────┴────────────┴─────────────┘
                │ all read/write
        ┌───────▼────────┐
        │  JOB WORKSPACE │  shared files + job board + artifacts
        └────────────────┘
```

### 3.1 Key architectural decision: hub-and-spoke

Agents do not freely call each other. They may request a specialist. The Receptionist decides and dispatches.

Rationale:

- Termination. A mesh of agents that can each delegate has no natural
  bound. A hub gives one place to enforce depth, budget, and wall-clock.
- Reproducibility. The org promise is "same job, same result for
  everyone." That requires one recorded decision log per job. A mesh
  produces a different emergent call graph every run.
- Cost. Every hop is an LLM call. A hub can dedupe and batch; a mesh
  multiplies.
- Debuggability. When a job goes wrong you read one coordinator
  transcript, not N interleaved ones.

Trade-off accepted: the Receptionist is a throughput bottleneck and a single point of failure. Making it thin mitigates this. It decomposes and routes work; it does not do domain work. Job state is persisted, so a crashed Receptionist can resume. The session store already supports this.

## 4. Data model

### 4.1 Capability declaration (extends the agent schema)

Added to the agent definition in `services/agent-registry/src/agent-schema.ts`:

```ts
capabilities: {
  domains:      string[]   // ["game-dev", "gameplay-programming"]
  deliverables: string[]   // ["source-code", "design-doc", "test-suite"]
  languages:    string[]   // ["typescript", "gdscript"]
  seniority:    "junior" | "mid" | "senior" | "principal"
  summary:      string     // one paragraph, human-written, used for LLM ranking
  accepts:      string[]   // task kinds it will take: ["implement","review"]
  escalatesTo?: string[]   // agent names it may request as specialists
}
```

`domains` / `deliverables` / `accepts` come from a controlled vocabulary (a seeded table, extensible in the UI). Free-text tags do not match reliably across an org: two teams will write `"gamedev"` and `"game_dev"` and the router silently misses. Enforce the vocabulary at write time.

Align this with the A2A Agent Card spec. `agent-schema.ts:26-27` already
defines an `a2a` trigger carrying an `agentCardUrl`, so the concept is
present. Make `capabilities` serialise to a valid A2A Agent Card and serve it at `/.well-known/agent.json` per agent. The two standards have different roles:

- MCP: how an agent reaches tools. Already used.
- A2A: how an agent is discovered and invoked by other agents.

This lets a Claude Code agent read the card, see what this DMR-X can do, and delegate without a bespoke protocol. `dmrx_list_capabilities` (§8) becomes a thin MCP-side view over the same card data.

### 4.2 The job: a new first-class entity

An execution is one agent's one run. A job is the delivered outcome and may span many executions.

```
jobs
  id, tenant_id, submitted_by, source ('mcp'|'ui'|'api')
  brief                TEXT     -- the raw ask
  acceptance_criteria  JSON     -- extracted at intake, see §6
  status               'intake'|'planning'|'running'|'blocked'
                       |'verifying'|'delivered'|'failed'|'cancelled'
  budget_usd, budget_tokens, deadline_at, max_depth
  spent_usd, spent_tokens
  plan                 JSON     -- task graph, §5.2
  result               JSON     -- artifacts + summary
  decision_log         JSON     -- why each agent was chosen, §7
  created_at, updated_at

job_tasks
  id, job_id, parent_task_id, seq
  title, description, deliverable, acceptance
  assigned_agent_def_id, assigned_agent_version   -- PINNED, §7
  assigned_instance_id, session_id                -- links to existing runtime
  status, depends_on JSON, attempt, output JSON
```

`job_tasks.session_id` points at the existing durable session store, so every task inherits crash-safety, approval gates, and resume.

### 4.3 Job workspace: how agents share context

This addresses gap #2 without passing parent transcripts to children. The current design hides transcripts from children to limit token growth and prompt-injection surface.

Two shared channels, both scoped to `job_id`:

1. Shared filesystem scope. Existing per-conversation workspace in
   `apps/gateway/src/routes/tools.routes.ts`, re-keyed to the job instead of
   the conversation. Agents on the same job read each other's files.
2. The job board holds structured shared memory instead of a prose transcript:
   ```ts
   { taskId, agent, status, summary, artifacts[], openQuestions[], forNext[] }
   ```
   An agent writes it on task completion. The next agent reads it as part of its system prompt. It is bounded and structured, so it cannot grow without limit or smuggle instructions as a raw transcript can.

A child therefore sees its task brief, the job board entries it depends on, and the shared files. It never sees the raw parent conversation.

## 5. The receptionist

A regular DMR-X agent definition (`__receptionist`, system-owned,
non-deletable) running on the existing `agent-chat-loop.ts`. It is distinguished only by its tool set, so no new execution engine is needed.

### 5.1 Its tools (new, gateway-side)

| Tool | Purpose |
|---|---|
| `job_decompose` | Persist a task graph onto the job |
| `find_agents` | Capability match → ranked shortlist (§5.3) |
| `assign_task` | Dispatch a task to an agent, returns handle |
| `read_job_board` | Read task outputs so far |
| `request_verification` | Send deliverable to a verifier agent |
| `deliver_job` | Close the job with a result |
| `escalate_to_human` | Block the job pending human input |

### 5.2 Flow

```
intake     → parse brief; extract acceptance criteria; ask clarifying
             questions ONLY if the job is un-actionable (see note)
planning   → job_decompose into a task DAG with explicit deliverables
matching   → find_agents per task, pick, record WHY in decision_log
running    → assign_task; tasks with satisfied deps run in parallel
             (capped); agents write to job board + workspace
integrate  → read_job_board; detect conflicts/gaps; re-assign or re-plan
verifying  → request_verification against acceptance criteria
delivering → deliver_job with artifacts + summary
```

Clarifying questions: for MCP/API callers there is often no human to ask. The default is assume-and-record: the Receptionist states its assumptions in `decision_log` and proceeds, blocking via `escalate_to_human` only when the job is genuinely ambiguous at the outcome level.
UI callers get the interactive path.

### 5.3 Capability matching: a hybrid approach

Pure embedding search is fragile for "who is best suited"; pure LLM ranking
over every agent in the org does not scale and is not stable run-to-run.

```
stage 1  structured prefilter   — domain ∩ deliverable ∩ accepts, tenant +
                                  permission scoped. Cheap SQL. → candidates
stage 2  if 1 candidate         → assign. No LLM call. (deterministic path)
stage 3  if 2..N candidates     → rank the shortlist. Two signals combined:
                                  (a) LLM judgement over `capabilities.summary`
                                  (b) BANDIT score from past outcomes on
                                      similar tasks — reuse the EXISTING
                                      bandit in services/router, which already
                                      does exactly this for provider selection
stage 4  if 0 candidates        → widen (drop deliverable, then domain);
                                  still 0 → escalate_to_human / fail loudly.
                                  NEVER silently fall back to a generic agent
```

Stage 4 does not fall back silently. Routing a game-dev task to a generic agent would break consistent and reproducible results. The existing router follows the same principle: it throws an error rather than quietly downgrading.

Stage 3's shortlist is capped (~8) and the ranking prompt is pinned. The bandit arm is the agent. The reward is the job outcome (§6 criteria met, cost, turns). Routing therefore improves over time. See §7 for the reasoning.

`services/router` already ships a bandit for provider choice. Reusing it
means agent selection gets exploration/exploitation, decay, and cold-start
handling that are already written and already tested. Do not write a second one.

### 5.4 Specialist requests (bounded upward delegation)

A worker agent gets one new tool, `request_specialist(reason, capability)`.
It does not dispatch. It returns control to the Receptionist, which
decides whether to spawn a sub-task. Bounded by `job.max_depth`.

## 6. Acceptance criteria & verification

At intake the Receptionist converts the brief into explicit, checkable
criteria stored on the job:

```json
[ { "id":"ac1", "text":"Game runs in browser without errors",
    "check":"agent", "verifier":"qa-agent" },
  { "id":"ac2", "text":"Unit tests pass",
    "check":"command", "command":"bun run test" } ]
```

Two check kinds:
- `command`: deterministic, run in the existing sandbox. This is preferred.
- `agent`: a verifier agent judges. Use this only where no command exists.

A job cannot reach `delivered` with unmet criteria; it goes `failed` with the
unmet list. Partial work is still returned: a failed job hands back its artifacts and a gap report.

## 7. Auditability over frozen reproducibility, and a system that improves

Explicit owner decision (2026-08-04): getting better results matters more than identical results. A system frozen for reproducibility's sake cannot learn from outcomes. The goal is not bit-identical reruns.

The org promise reduces to three points:

- Consistent quality rather than identical output: the same job should meet the same acceptance criteria (§6) every time, by whichever path works best.
- Full auditability: you can always see what happened and why.
- Reproduction on demand: you can pin and replay a specific run when debugging without freezing the whole system.

This uses bandit and eval-driven routing with recorded decisions.

### 7.1 What still gets recorded

1. Version pinning at dispatch. `job_tasks` records
   `assigned_agent_version`, not just the def id. Editing an agent tomorrow
   does not retroactively rewrite what a past job did.
2. Model pinning. Resolve `auto`/`auto-smart` to a concrete model at
   assign time and record it.
3. Decision log. Every routing choice records candidates considered, the
   bandit scores, the pick, and the reason.
4. Replay. `POST /jobs/:id/replay` re-runs the recorded plan and
   assignments rather than re-deciding. This separates "the plan was wrong" from "the agents were flaky". Replay is a debug tool, not the default execution mode.

### 7.2 What makes it improve

5. Outcome feedback to the bandit. Job completion emits a reward (criteria
   met, cost, turns, human thumbs) against the chosen agent for that task
   kind. §5.3 stage 3 consumes it. DMR-X routing improves as it is used.
6. Golden jobs: the safety net that makes learning safe. A curated eval
   set of jobs with known-good acceptance criteria, run on a schedule
   (the existing `agent-scheduler` already does cron) and on every agent-def
   change. Track pass rate and cost over time.

   The golden set replaces frozen reproducibility. Routing can drift because the golden set shows when quality regresses. Without it, improvement cannot be checked. Build this in the same phase as the bandit, not later.
7. Per-tenant learning scope. A tenant's outcomes train that tenant's
   routing. No cross-tenant leakage of what worked.

### 7.3 Guardrails on the learning

- Shadow-first. New agents get exploration traffic, not the critical path,
  until they have enough samples.
- Pinned-agent escape hatch. A job may specify `pin_agents: true` to force
  the recorded or declared assignment. Use this for compliance-sensitive work that needs identical handling. Off by default.
- Regression gate. If the golden-set pass rate drops beyond a threshold,
  freeze bandit updates and alert rather than compounding a bad signal.

## 8. External surface (MCP): the Claude Code path

New tools in `services/mcp-server/src/tools.ts`:

| Tool | Behaviour |
|---|---|
| `dmrx_delegate_job` | Submit brief (+ optional criteria, budget). Returns `job_id` immediately. **Async** — these run for minutes to hours; a blocking tool call would time out. |
| `dmrx_job_status` | Status, current tasks, spend, blockers |
| `dmrx_job_result` | Artifacts + summary + unmet criteria |
| `dmrx_job_cancel` | Cancel, return partial work |
| `dmrx_list_capabilities` | What this DMR-X can actually do — lets a caller decide *whether* to delegate |

`dmrx_list_capabilities` lets an external agent ask what is available before committing a job.

## 9. Safety, cost, failure

- Budget. Job-level `budget_usd` rolled up across all tasks. Existing
  stop conditions are per-execution; add a job-level rollup that halts and
  reports rather than overrunning.
- Depth. `max_depth` caps specialist chains. Default 3.
- Wall-clock. Deadline per job; a blown deadline means partial delivery.
- Concurrency. Reuse `agent-concurrency.middleware.ts`; add a per-job cap
  so one job cannot starve a tenant.
- Permissions. A job runs with the submitter's scope. An agent must not
  gain reach by being delegated to. Enforce this in `find_agents` when filtering the candidate set.
- Prompt injection. Job board entries are structured and rendered as
  data, never concatenated as instructions. Untrusted content from tools
  (fetched pages, imported repos) stays out of the board's instruction path.
- Loops. Cycle detection on the task DAG at `job_decompose` time.

## 10. Implementation phases

Each phase is independently useful and independently shippable.

| Phase | Scope | Touches |
|---|---|---|
| **P0** | Capability schema + controlled vocabulary + migration + UI fields + `find_agents` matcher with tests | `agent-schema.ts`, `packages/db/src/migrations/071_agent_capabilities.sql` (verify the number first), agent editor UI |
| **P1** | Receptionist agent def + `find_agents`/`assign_task` tools; **single**-agent routing. Replaces name-based delegation with capability-based. Already valuable alone. | `tools.routes.ts`, new `services/agent-runtime/src/receptionist.ts` |
| **P2** | `jobs`/`job_tasks` tables + job workspace + job board + sequential multi-task execution | migration `070_jobs.sql`, `tools.routes.ts`, job store |
| **P3** | MCP job tools — the external Claude Code path | `services/mcp-server/src/tools.ts`, `server.ts` |
| **P4** | Acceptance criteria + verification loop + honest partial delivery | Receptionist, sandbox |
| **P5** | Parallel fan-out via isolated task workspaces + merge, `request_specialist`, replay | Receptionist |
| **P6** | **Learning loop** — bandit-scored routing (reuse `services/router` bandit) + golden-job eval set. Ship both together; the eval set is what makes drift safe (§7.2) | `services/router`, scheduler |
| **P7** | **Channel adapters** — `services/channels/` + Slack driver, then Discord, then Telegram (§12) | new `services/channels/` |

P4 is a prerequisite for P6: the bandit needs a reward signal, and acceptance
criteria are that signal. Do not attempt the learning loop before verification exists. The bandit would have no reward signal.

Do this cleanup in P1: delete or consolidate
`packages/utils/src/tool-orchestrator.ts` so there is one tool loop.

### Before starting P0: verify

- `apps/gateway/src/routes/agent-dispatch.routes.ts` already exists.
  Read it first; it may already host part of this surface, and P1 might be
  an extension rather than a new file.
- Migration numbering: check the database, not only the directory.
  Migrations are keyed by version number. A number already recorded in an
  existing database is treated as applied and the file is silently skipped,
  even if it is an entirely different migration.

  The tree's highest file was `063_api_key_role.sql`, so the jobs migration was written as 064. A live database already had version 64 applied from a `064_api_key_lookup_hash.sql` that is no longer in the tree. The migration never ran, and every job route failed with `no such table: jobs`. A fresh database did not reproduce the failure, so testing missed it. It shipped as `070_jobs.sql`.

  P0's capability migration should take 071 or later. Before adding one,
  check both the directory and `schema_migrations` in a real database.
- Run `gitnexus_impact` on `agent-delegate.ts` and `agent-schema.ts` before editing: both are load-bearing.

## 11. Resolved decisions

Each decision is stated below.

1. Receptionist model tier: a fixed strong model.
   Standard orchestrator-worker practice (Anthropic's multi-agent research
   system, LangGraph supervisor, OpenAI Agents SDK): the coordinator gets the
   strong model, workers are tiered by task. A cheap orchestrator writes bad
   plans, and a bad plan costs more downstream than the model saving: the coordinator's tokens are a small fraction of total job spend.

2. Cross-tenant marketplace agents: opt-in allowlist, pinned version, and reduced scope. The private-package-registry model. A tenant explicitly
   allowlists a marketplace agent; it is pinned to a version (no silent
   upstream updates); it runs with narrower permissions than first-party agents by default and never inherits the submitter's full scope.

3. Conflicting outputs: isolate, then merge. Each task gets an isolated
   workspace (git-worktree style branch off the job workspace); the
   Receptionist merges at integrate. Isolation avoids locking, contention, and deadlock, and parallel work stays parallel. True merge conflicts fall back to Receptionist-
   mediated re-assignment with both versions in context.

4. Streaming: an async job with polling, a webhook callback, and SSE for the UI.
   Long-running jobs must not block a tool call. `dmrx_delegate_job` returns
   immediately; callers poll `dmrx_job_status`, register a completion webhook,
   or (UI) subscribe to SSE. Emit MCP progress notifications during the job so an MCP client shows live progress without polling: this is the protocol's intended mechanism.

5. Learning: on by default, per-tenant, and gated by golden jobs.
   Owner decision: better results beat identical results. Reuse the existing
   `services/router` bandit. Auditability and on-demand replay are preserved
   (§7.1); the golden-job eval set (§7.2) is what makes drift safe. Jobs
   needing fixed handling set `pin_agents: true`.

### Also adopted

- Observability: OpenTelemetry GenAI semantic conventions. Emit spans per job / task / LLM call / tool call using the standard attribute names rather than a bespoke schema. This is an emerging standard. Any OTel-compatible backend works without custom exporters.
- Discovery: A2A Agent Cards at `/.well-known/agent.json` (§4.1), with MCP for tool access. Do not invent a third protocol.

## 12. Chat platforms: Slack, Discord, Telegram

Both modes work. You can talk to the Receptionist to delegate a job, or talk to an individual agent directly.

Nothing exists today. The current Slack and Discord hits in the repo are Alertmanager notification routes and MCP catalog entries. They are not an agent chat surface. Three existing pieces do most of the work:

| Already exists | Why it matters here |
|---|---|
| Durable, resumable sessions keyed by id | A platform **thread maps 1:1 to a session** — persistent, resumable conversation per thread, free |
| Human-in-the-loop approval gate (`awaiting_approval` → `/resume`) | Renders natively as Slack Block Kit buttons / Discord components / Telegram inline keyboards. This is the standout fit — approve-a-tool-call becomes a button in chat |
| `webhook` + `event` triggers in `agent-schema.ts` | The inbound hook already has a home; no new trigger concept needed |

### 12.1 Architecture: one adapter layer, three thin drivers

```
Slack Events API ─┐
Discord Interactions ─┼─→ ChannelAdapter ─→ normalized ChannelMessage
Telegram Bot API ─┘         │
                            ├─ identity map: platform user → DMR-X user
                            ├─ thread map:   platform thread → session_id
                            ├─ target resolve: Receptionist or named agent
                            └─→ existing /v1/agents/:id/chat  OR  job intake
```

`services/channels/` with `slack.ts`, `discord.ts`, `telegram.ts` behind one
interface. Platform differences (Slack Block Kit vs Discord components vs
Telegram inline keyboards) live only in a `render()` method per driver.

### 12.2 Addressing: both modes

- Receptionist (default): message the bot, or `/dmrx build me a 2D
  platformer`. Full job pipeline; progress posts back into the thread.
- Individual agent: `@dmrx-backend`, or `/dmrx-agent backend <task>`,
  or bind a channel to one agent (`#design-team` → `design-agent`). Direct
  chat, no job machinery.
- Thread continuity: replying in a thread resumes that session, which is how the session store models a conversation.

### 12.3 Per-platform notes

- Slack: Events API and slash commands. Use the Assistant / AI app surface (native side-panel threads, status hints) rather than a plain bot. Socket Mode for dev, HTTP endpoint in production. Block Kit for approvals.
- Discord: Interactions endpoint with signature verification; register application commands. Must ACK within 3 seconds. Defer immediately, then follow up. Threads per job. Buttons for approvals.
- Telegram: Bot API webhook, the simplest of the three. Inline keyboards for approvals. No native threading, so keep a session per chat (plus per topic in forum groups).

### 12.4 Practical problems

- Identity mapping is the security boundary. A Slack user must map to a DMR-X user so jobs run with their scope (§9). An unmapped user is refused. Do not fall back to a default identity. Design this first.
- Ack deadlines. Discord 3s, Slack 3s. Every platform needs ack-then-follow-up, and jobs are async (§11.4).
- Streaming into chat means editing a message rather than appending. Throttle edits because rate limits are strict. Update every ~1 to 2s or on tool boundaries.
- Untrusted channel content. Anyone in a public channel can type anything. Channel input is untrusted data, never instructions. This is the same rule as the job board (§9). The bot must not act on messages it merely observes.
- Noise. Long jobs must post progress into a thread, never the channel.

### 12.5 Effort

Slack first (richest surface, clearest business case), then Discord (shared component model), Telegram last (simplest, add when asked). The adapter layer takes most of the work. Each driver after the first is small.
