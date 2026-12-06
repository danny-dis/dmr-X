# DMR-X next-release engineering plan

## Authority and baseline

Expanded on 2026-11-03 at the user's request: audit and qualify ALL advertised features, fix defects, improve the whole beginner experience, preserve every existing capability, and deploy a verified local candidate. KISS/YAGNI: reuse working code and existing components; add abstractions only for a demonstrated shared requirement. No removal of supported functionality. Paid inference, external publishing, destructive data restoration and unrelated changes are not implicitly authorized.

Candidate: `C:/Users/pc/Documents/projects/DMR-X-release-20261103`, branch `release/readiness-20261103`, baseline `f018fff3d0ebb7800148adacb6886404f1512af7`. The live stack remains in `DMR-X-main`. The original dirty `DMR-X` checkout, stashes and prior worktrees remain preserved. The previous reliability plan is retained verbatim in Git at the baseline; its remaining gates continue here, not discarded. Acceptance contract: `docs/guides/CONSTRAINTS.md`. Single authoritative checklist: `docs/archive/plans/release-readiness-2026-11/todo.md`.

Evidence and worker briefs: `C:/Users/pc/AppData/Local/hermes/profiles/qore/workspaces/dmrx-release-20261103`. Worker outputs are unverified until parent review.

## Ownership

- Sol (`gpt-6.1-sol`): provider/model catalog, adapters/modalities, routing, economics, privacy, quotas/credentials, cache, policies, benchmark, prompts and workers.
- Terra (`gpt-6.1-terra`): MCP/A2A, AaaS lifecycle, agent registry/runtime, tools/sandboxes, memory, schedules/jobs, federation, OAuth/security, server management, plugins and G0DM0D3.
- Luna (`gpt-6-luna`): every UI route/action, reusable design/accessibility/responsive/error states, beginner CLI/SDK/docs journeys and UI/API contract matching.
- Qore parent: exhaustive inventory reconciliation, toolchain/CI/build, DB/migrations, telemetry/operations, independent reviews, integration, paced free-only live qualification, performance, deployment/rollback.

First worker wave is bounded read-only discovery with incremental evidence. Subsequent repair assignments own explicit nonoverlapping paths, regression commands and symbol-impact receipts. Shared gateway/core/config files are parent-controlled. Never run competing edits/builds on them.

## Existing unfinished work is mandatory scope

The user explicitly requires finishing all existing unfinished DMR-X work. A dedicated completion worker inventories every project worktree/branch/stash, loose source/test change, unfinished checklist, prior repair report and unmerged commit. Each item receives a stable ID, source evidence, current status, reuse/integration path and acceptance. Content comparisons determine already-landed or superseded work; neither age nor an old green report closes an item. Preserve all originals. Integrate verified work in dependency order, with conflict review and fresh tests; do not cherry-pick entire historical branches blindly. Missing credentials/services or external dependencies remain explicit blockers, never silently removed from scope.

## Coverage contract

Inventory README claims, all tracked workspaces, gateway route registrations, UI routes/actions, MCP tools, CLI commands, SDK surfaces, examples and infrastructure. Record each feature with implementation paths, exposure, tests, fresh observations, owner and state: not checked / source reviewed / fixture verified / live verified / blocked. An inventory row or passing health check is not completion. Reconcile counts programmatically; no silent dropped module or untested feature. Inspect prior repair branches for reusable verified patches, never blindly merge historical work.

## Ordered implementation

1. Preserve source and establish a clean isolated candidate. Pin actual Bun/Node versions, dependency lock, compiled provenance and resource baseline. Serialize heavy index/build/test jobs on this 2-core host. Install with frozen lock and disabled lifecycle scripts first; inspect any required scripts before enabling.
2. Research version-matched official contracts and establish full feature inventory. Refresh candidate GitNexus index; upstream impact before every symbol edit. Warn HIGH/CRITICAL and never treat absent symbols as low risk.
3. Run real lint, all owning type configs, workspace builds, native/unit/MCP/UI suites, migration integrity, SDK checks, dependency/security checks and catalog generation. Save failure baseline and actual assertion statuses. Do not silence errors, skip tests, loosen budgets or substitute bundle success for semantic compilation.
4. Fix thin complete user journeys in risk order: trustworthy free-only routing and streams; authenticated/scoped MCP first tool; AaaS create/deploy/run/files/cancel/recover; onboarding/provider setup/playground; remaining feature-specific defects. Reproduce -> regression RED -> smallest repair -> GREEN -> independent review. Reuse existing formatting/forms/transport/validation policies instead of duplicating them.
5. Qualify production-auth and intentional local modes in isolated state. Tenant isolation, credential redaction, SSRF/Origin/path boundaries, bounded queues/requests, exact-once accounting, shared quota scope, cancellation and restart recovery are blocking gates.
6. Run real free-model campaigns only after credential-record plus model admission is verified throughout fallback/auxiliary turns. Use copied state if live policy cannot prove it. Pace requests, honor Retry-After and stop repeated failure signatures. Never rotate keys to evade shared project/organization limits. Record actual provider/model/output/latency/terminal state and every failed attempt. Initial campaign cap: 30 physical inference attempts, concurrency one; expand only after diagnosing that cohort.
7. Browser-test EVERY UI route, all modes, keyboard/focus/labels, mobile/desktop layout, empty/error/loading/offline states and main action flows. Use fixtures for destructive/fault scenarios and live candidate for accepted journeys. Reuse design tokens/components, retain advanced controls while making first-run paths clear. Zero serious/critical axe findings on core journeys, with manual checks retained. Separate measured browser performance from targets.
8. Measure baseline and repaired latency percentiles, memory trend, queue/retry behavior, bundle sizes and a bounded soak. Report correctness, upstream capacity and hardware limits separately. Keep existing SLO targets; no unsupported scalability or uptime claims. Prove bounded overload behavior before adding distributed infrastructure.
9. Verify clean install, migration compatibility, restart, backup/rollback, production build and exact-source independent review. Run GitNexus detect-changes before any commit. Remote CI is a separate gate from local tests. Deploy only reviewed artifacts with preserved settings/data and rollback; read back actual listeners, served assets and original user journeys. Keep unresolved blockers explicit; no production-ready label until all gates pass.

## Research applied

- MCP versioned transports/security: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports and https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices . Discover actual SDK/protocol first; validate Origin, authentication and scoped state, preserve compatible clients rather than forcing an unrelated protocol migration.
- Gemini quotas: https://ai.google.dev/gemini-api/docs/rate-limits . Limits are project-scoped, not per key; model/tier capacity must be observed, not inferred from key count.
- Groq quotas: https://console.groq.com/docs/rate-limits . Organization scope, multidimensional limits and Retry-After govern pacing.
- Accessibility: https://www.w3.org/WAI/WCAG22/quickref/ . Names/roles, keyboard/focus, contrast, responsive/reflow and status/error announcements guide component changes.
- Overload: https://sre.google/sre-book/handling-overload/ and https://sre.google/sre-book/addressing-cascading-failures/ . Bound admission/retries, retain cancellation capacity, reject excess work honestly instead of cascading failures.

Each concrete repair must cite the applicable current contract and tests, not merely this reading list.
