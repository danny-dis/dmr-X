# Changelog

> **Counts current as of v0.5.24:** 46 concrete adapters ship in `services/adapters` (more providers are reachable through the generic OpenAI and Anthropic adapters), the provider catalog lists 145 templates, and the schema ships 86 SQL migrations. Older entries referencing "18 adapters" or "45 SQL migrations" reflect earlier releases. The full provider catalog lives in `docs/reference/AI_PROVIDER_REFERENCE.md`.

## v0.5.24 — Default ports 47113/47114/47115 (2026-12-06)

### Changed
- The gateway now listens on port 47113 by default instead of 3000. MCP/A2A stays on 47114 and godmode on 47115, so the three local services sit in one block and cannot collide. The single source of truth is `DEFAULT_GATEWAY_PORT` in `packages/utils/src/paths.ts`, and the gateway now resolves its listen port through the same helper companion services use. SDKs, the CLI defaults, the UI dev proxy, Dockerfiles, compose files, `.env.example`, and CI/release smoke steps all follow the new default. Setting `PORT` explicitly still overrides it, so existing deployments with `PORT=3000` in their environment are unaffected.

### Fixed
- Usage-bookkeeping catch blocks in the fallback executor recognized deadline expiry by comparing the clock, which races when the deadline timer fires a millisecond early. They now also recognize the deadline error by instance, which removes a flaky resolve-instead-of-timeout outcome caught by CI.

## v0.5.23 — Prune and architecture gates (2026-12-06)

### Fixed
- Release smoke steps now pass the explicit CORS origin and production keys the gateway requires at boot, so the unpacked binary and both containers actually reach `/livez`.
- Node container image includes the full builder install tree, so `@opentelemetry/api` resolves at boot (the gateway now also declares it as a direct dependency).
- Install scripts download from the correct repository (`danny-dis/dmr-X`), fail on HTTP errors, and extract the release archive correctly. Both scripts previously pointed at a wrong repository slug and the shell installer stripped the binary out of the archive entirely.

### Changed
- Prune roughly ninety superseded one-off scripts from finished campaigns. Still-useful manual checks move to `scripts/probes/`; release, backup, load-test, and catalog tooling stays in place.
- Delete three packages and one service with no importers anywhere in the repo: `agent-pc`, `secrets`, `plugin-loader`, and `plugin-loader-bootstrap` (the last two were a dead duplicate pair; the gateway is the plugin entrypoint now).
- Move the Bun peer SSRF probe into the native test suite so CI runs it.
- Documentation restructured into guides, architecture, and reference folders with dated material archived by kind. The README was rewritten from scratch against the current code.

### Verification and releases
- Third deslop pass: Ivory Deslop layering rules expanded (no dist imports, no cross-service deep imports) with zero violations; deslop-please-ts field leaks cleared by giving `BaseAdapter` narrow config accessors, shrinking the baseline allowlist from 33 entries to 31.
- The release workflow now publishes the draft automatically after the verified-draft read-back passes, instead of leaving verified releases in draft.

## v0.5.22 — Consolidation & Green CI (2026-12-05)

### Fixed
- Consolidate all branches, worktrees and stashes into a single `main` tree; remove merged duplicate code (A2A declarations, duplicate routes/exports and migration numbering) while preserving every feature.
- Honor godmode wrap caller deadlines on every attempt instead of a fixed attempt timeout that overrode the shared deadline.
- Retention: provider failures after completed tool steps now produce a runtime-owned interrupted receipt (no evidence loss); receptionist receipts unchanged.
- Bind session-share grants to the session incarnation so stale grants fail closed after delete/recreate or ownership change.
- Correct the 24-hour rate-limit hit prune window (numeric-separator typo made it ~10 days).
- Restore the provider runtime ownership serializer dropped in a merge; discovery failures no longer demote serving providers, and discovery uses the runtime-selected (OAuth) credential.
- Anthropic streaming now walks the planned fallback chain, commits one envelope from the surviving attempt, sanitizes error detail, and aborts upstream on disconnect.
- MCP tool refresh retains existing discovery on fetch failure; SSE sessions clean up on request/socket close.
- Cross-owner A2A continuations answer `TASK_NOT_FOUND` exactly like missing tasks; restore A2A dispatch controller registration and cancel ownership threading.

### Security
- Migrate Zod 3 consumers to Zod 4.6.7 (patched range for the constrained-collection memory advisory); update react-router and vite; `bun audit --audit-level=high` clean.
- Redact hardcoded API-key literals from salvaged stash scripts to environment lookups.

### Verification and releases
- Full unit, native Bun, MCP-isolated and UI suites green; lint, typecheck, build, catalog-sync and Python release-preflight tests green.
- Bound Vitest workers per project for stable full-suite runs on all platforms.

## v0.5.21 — Release Stability and Compatibility (2026-10-13)

### Fixed
- Preserve Gemini's opaque tool-call thought signatures in both streaming and non-streaming responses and replay them without altering the supplied history.
- Supply Google's documented compatibility marker only for the first unsigned tool call in imported Google history; leave other providers unchanged.
- Give Gemini tool calls collision-resistant IDs and correctly encode credentials in native API URLs.
- Advertise the working RPC endpoint in both legacy and current A2A card URLs, avoiding 404s for clients that follow the legacy preferred-transport URL.
- Prevent MCP input validation from looping forever on non-global or zero-width custom regular expressions; enforce configured prompt length and preserve Unicode match progress.
- Correct the four blocking lint errors without weakening compression's protection of structured data or code.

### Security
- Pin patched `proxy-addr` 2.0.8, `source-map-js` 1.2.2 and MCP client 2.2.0 resolutions, with the lockfile regenerated by the pinned Bun version.
- Repair the private-key header scan so leading hyphens are treated as a search pattern rather than command options.

### Verification and releases
- Restore the MCP input-validator suite previously quarantined for a hang; add native Bun coverage for regex progress, Unicode and prompt-length handling.
- Bound test workers using supported Vitest settings and include UI and release-preflight tests in CI.
- Distinguish catalog discovery from real provider readiness in E2E tests and report unavailable-provider cases as explicit skips.
- Require a real version tag pointing to an exact successful main-branch CI run before building a release.
- Package source commit/version metadata with all five archives; verify checksums and smoke-test the unpacked Linux binary and both containers.
- Sign immutable container digests and produce an SBOM before creating a draft release. Final publication remains a separate verification step.
- Repair container installation of the vendored dependency patch, musl target selection, SQL asset version drift and writable non-root data directories.

### Scope and upgrade notes
- This release also includes the intervening main-branch routing, quota/accounting, context-recovery, runtime and UI work since v0.5.20. Back up persistent data before upgrading; retain the old binary and backup for rollback.
- Unmerged session-sharing, named-team and consumer-onboarding prototypes are not included or certified as production-ready features.

## v0.5.20 — CI Pipeline Green & E2E Resilience (2026-09-05)

### CI Pipeline Fixes
- **Type errors resolved** — fixed `AgentExecution` import, skill-capture null guard, `Briefcase` import, jobs mutation return types.
- **A2A agent card test** — fixed `url` field to use bare origin (`resolvedUrl` not `rpcUrl`).
- **Usage-tracker dates** — migrated `createdAt` from custom `YYYY-MM-DD HH:MM:SS` format to ISO 8601 UTC. Test expectations updated to match.
- **getLatestExecution → listExecutions(..., 1)** — fixed in `agent-chat.routes.ts` (method didn't exist).
- **Security audit** — bumped `vitest`, `browserslist`, `fast-uri`, and other deps to close CVEs.

### E2E Test Resilience
- **Provider integration tests gated on `hasProviders`** — tests self-skip when CI has no `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, or `POLLINATIONS_ENABLED` set. Previously these returned HTTP 503 and failed CI.
- **Model-list assertion gated** — `providers.test.ts` now skips (rather than fails) when no providers are registered.
- **Agent integration tests gated** — all Codex/OpenCode chat-completion tests skip cleanly in CI without keys.

### Verification
- **Unit tests:** 1,425 passing ✓
- **Typecheck:** passing ✓
- **Security audit:** passing ✓
- **E2E:** 27 passed (provider-integration tests gated/skipped in CI without keys) ✓

### Known Limitations
- Provider integration tests (Codex, OpenCode, Pollinations, Google Gemini, OpenRouter) only execute when real API keys are present in the environment. CI cannot exercise them without secrets. They remain valid for local testing with credentials.

## v0.5.12 — Godmode Relay & DB Singleton (2026-07-23)

### Features
- **Godmode relay mode** — G0DM0D3 can now relay LLM calls through DMR-X itself (`llmBaseUrl`/`llmApiKey`), eliminating the OpenRouter key requirement. The `GODMODE_RELAY=1` env var signals the child it's running as an internal proxy.
- **DB globalThis singleton** — `@dmr-x/db` stores the sql.js handle on `globalThis` so multiple bun workspace copies share one in-memory database (fixes gateway/server-manager visibility gap).
- **Provider key seeding** — `seedEnvKeysToProviderKeys()` upserts a Default key row for every provider whose catalog `envKey` is set in `.env` on boot. Idempotent; survives DB wipes.
- **Meta-model godmode flag** — `auto-free` now routes through the G0DM0D3 godmode proxy for persona wrapping; `auto-eco` is free-only.
- **Model discovery enrichment** — discovered models are enriched with catalog data (costs, context, capabilities) and a new `POST /admin/providers/:id/discover` endpoint.
- **Batch free verification** — `POST /admin/providers/:id/verify-free-batch` probes each model with a minimal chat completion to classify free/paid.
- **DMRX_FREE_PROVIDERS auto-classification** — models for providers listed in `DMRX_FREE_PROVIDERS` are classified as free at boot.

### Fixes
- Agent chat evaluation logic removed; `runtime` and `conversationId` added to agent context.
- Godmode routes now accept `llmBaseUrl`/`llmApiKey` on install/start and auto-initialize the proxy.
- `server-manager` constructs the return object directly (sql.js read-back inconsistency fix).
- Version bumped all workspace packages to 0.5.12.

## v0.5.10 — Current (2026-07-14)

### Features
- **One-command demo + agent install** — `dmrx` now performs a one-command self-install of the DMR-X gateway and G0DM0D3 agent; the MCP proxy validates input schemas before forwarding.
- **Agent + tool platform positioning** — docs reflect DMR-X as a unified agent/tool routing platform with a dedicated free-tier routing section.
- **MCP proxy hardening** — schema passthrough, per-server allowlist, and live hot-reload wiring; deduped shared packages/types.

### Fixes
- **Provider health checks** — hardened health probes, fixed model-insert SQL, generation probe used for periodic health.
- **Real adapters wired** — image/rerank routing, streaming fallback, `gitlawb` catalog.
- **Subagent tool schemas** — real tool schemas now passed into subagent requests (fixes `tools: undefined`).
- **Security hardening** — data-at-rest encryption, signed audit trail, mTLS + SIEM.
- Bumped all workspace packages to `0.5.10`; updated the Helm `appVersion`.

## v0.5.7 (2026-07-06)

### Features
- **Agent import** — import agents from a GitHub repo, a ZIP archive, or a pasted `.md` file (`POST /v1/agents/import`).
- **9-dimension model taxonomy** — providers/models are classified along a 9-dimension taxonomy with live reconciliation against MCP tools.
- **Modernized benchmarking** — benchmark infrastructure reworked to industry standards, with new SLOs for benchmark execution latency, judge quality, and error budgets (`docs/architecture/SLO.md`).
- **Admin surface expansion** — organizations/members, benchmarks (leaderboard/battles/tournaments), credits wallet, dashboards, routing analytics, free-tier & cost dashboards, alerts, memory + vector search, sandbox jobs, worker-pool control, federation, MCP control plane (RBAC/federation/A2A/aggregation), and fusion panels.
- **New endpoints** — `/v1/moderations`, `/v1/messages/count_tokens`, `/v1/compression/*`, `/v1/godmode/*` sub-routes, and an expanded agents/conversations/marketplace surface. See the `README.md` API reference.

### Fixes
- Corrected migration-count assertions in the SQLite test; fixed the worker de-duplication test.
- Bumped all workspace packages to `0.5.7`; updated the Helm `appVersion`.

> Per-commit history lives in git (`git log`); this file summarizes notable releases.

## v0.5.0 — Stable Release (2026-06-25)

### Bug Fixes
- **Pipeline fallback chain** — candidates from the same provider are no longer excluded from fallback chains when all candidates share a `providerId`. Tests updated to use distinct provider IDs.
- **Provider-prefix + meta-model routing** — `parseModelTarget` now recognizes a provider prefix when the model part is a meta-model alias (e.g. `pollinations/auto-smart`), not just when it matches an exact candidate model ID.
- **Migration count assertion** — updated `sqlite-client.test.ts` to match the then-current 21 migrations (the schema has since grown to 45; see note at top).

### Version
- All 22 workspace packages bumped to `0.5.0`.
- Helm chart `appVersion` set to `0.5.0`.
- OTel tracer version bumped to `0.5.0`.

## v0.4.0 — Follow-up (2026-06-20)

### Security
- **fastify 4 → 5 upgrade** — bumped `fastify` 4.29.1 → 5.8.5 to close the Content-Type tab-character bypass CVE present in 4.x. The plugin stack is aligned to its fastify-5-compatible majors: `@fastify/compress` 9, `@fastify/cors` 11, `@fastify/multipart` 10, `@fastify/rate-limit` 11, `@fastify/static` 9. Code adjustments: `setErrorHandler` error param is now `unknown` (cast to `any` for the existing access pattern, same as elsewhere in the file); `reply.code()` → `reply.status()` (1 site in `setNotFoundHandler`); `maxParamLength` moved under `routerOptions` to silence the FSTDEP022 deprecation (top-level key will be removed in v6); `request.body` is now `unknown` but the existing Zod-`safeParse` pattern is forward-compatible so no route body access needed changing. `scripts/dev/server-original.ts` (a historical reference snapshot, not on any build path) was kept internally consistent. Verification: `npx tsc --noEmit` clean across the whole tree, `bun run test` → **1216 passed / 38 skipped**, gateway boots and reaches `DMR-X Gateway running` on `0.0.0.0:3099` with 82 adapters registered (historical count; the gateway now registers 57+ — see note at top).

### In Progress
- **request_logs writes** — durable per-request audit log table (`request_logs`) is now being populated by the gateway's `onResponse` hook (CRIT-6). The `request_logs` table captures `request_id`, `tenant_id`, `task_profile`, `routing_plan` (JSON with primary + top-3 candidates), `selected_provider`, `selected_model`, `fallback_used`, `latency_ms`, `time_to_first_token_ms`, `tokens_input`, `tokens_output`, `estimated_cost`, `error_code`, and `error_message`. Coverage: `tests/unit/request-logs-writes.test.ts` (11 tests) — the bandit reward-updater at `services/router/src/bandit/reward-updater.ts:198` will now see real rows.
- **OpenTelemetry spans** — `services/telemetry/src/tracer.ts` defines the gateway's `tracer: Tracer` (name `dmr-x-gateway`, version `0.4.0`), obtained from the OTel global provider. Spans are written via the `OTLPTraceExporter` configured by `TelemetryService.start()`. WIP: route handlers, the router pipeline, and adapter execution are not yet wrapped in `tracer.startActiveSpan(...)` calls — that integration is the next step.

## v0.2.0 — Production Ready (2026-06-15)

### Deployment infrastructure
- **Hardened Dockerfile** — multi-stage build with non-root user, tini as PID 1, HEALTHCHECK, OCI labels. Single-arch binary variant (distroless static) for the smallest possible image.
- **Production docker-compose** (`docker-compose.prod.yml`) — full stack with the gateway, Prometheus, Alertmanager, Grafana, Loki, Promtail, and a cron-driven SQLite backup service. Healthchecks, restart policies, resource limits, and secrets-via-env all wired up.
- **CI workflow** (`.github/workflows/ci.yml`) — parallel jobs for typecheck, unit tests, build, security audit, and a smoke-test E2E. Concurrency cancel-on-push to save minutes.
- **Release workflow** (`.github/workflows/release.yml`) — multi-arch binaries (linux/darwin/windows × amd64/arm64), multi-arch container image, cosign keyless signing, CycloneDX SBOM, GitHub release with auto-generated notes from CHANGELOG.
- **Grafana provisioning** — datasources and dashboards auto-imported on container start. No manual UI import step.
- **Alertmanager routing** — page / ticket / info severities with PagerDuty + Slack integration skeletons, inhibition rules to suppress noise.

### Operations
- **Operational runbook** (`docs/guides/RUNBOOK.md`) — diagnose / mitigate / recover / postmortem procedures for every page-severity alert. Includes deployment, escalation, and useful commands.
- **SQLite backup tooling** (`scripts/backup/`) — online `sqlite3 .backup` snapshots, integrity-checked, optionally uploaded to S3, with rotation. Restore procedure documented.
- **k6 load test suite** (`scripts/loadtest/`) — smoke, baseline, stress, and streaming tests. Thresholds for SLO breach detection. Output JSON for trend tracking.
- **SLO definitions** (`docs/architecture/SLO.md`) — 99.9% availability, latency budgets per endpoint, burn-rate alerts. Includes the Google SRE workbook-style multi-window alerts.

### Security
- **SECURITY.md** — supported versions, disclosure process, residual vulnerability tracking table with mitigations for each.
- **LICENSES.md** — accepted/disallowed dependency licenses, SBOM generation, manual license-check procedure.
- **Banned-pattern CI gate** — fails the build on hardcoded secrets (`AKIA…`, `ghp_…`, PEM keys, `sk-…`) and `@ts-nocheck`.
- **FTS5-tolerant migration runner** — `packages/db/src/client.ts` now handles SQLite builds without FTS5 (some sql.js WASM distributions) by splitting migration 012 and skipping the FTS5 virtual table. Conversation search degrades gracefully; the rest of the schema still applies.

### Verification
- `bun run test:unit` — 524 passed, 19 e2e skipped, 0 failed
- `bun x tsc --noEmit` — all 23 packages / services / apps clean
- `bun run build` — 23/23 tasks built successfully
- `bun audit` — 8 residual (documented in SECURITY.md, 4 patched via overrides, 2 false-positives on stale DB, 2 mitigated by config)

## v0.1.1 — Finish-Up (2026-06-15)

### Production Hardening
- **Response compression** — `@fastify/compress` registered in the gateway with gzip / deflate / brotli encodings. Configurable via `DMRX_COMPRESS_THRESHOLD` (default 1024 bytes; 0 disables). SSE streams are skipped automatically by the plugin. Closes the deferred item from the v0.1.0 production-readiness audit.

### Observability
- **Prometheus alert rules** — `monitoring/prometheus-alerts.yml` ships 11 alert rules across 4 groups: availability, latency, cost, and gateway health. 5 page-severity, 5 ticket-severity, plus the dashboard-health `up` alert.
- **Grafana dashboard** — `monitoring/grafana-dashboard.json` is a 10-panel importable dashboard with template variables for `provider` and `modality`. Stat row has threshold coloring for healthy providers, RPS, error rate, and cost/min.
- **Monitoring README** — `monitoring/README.md` documents the metric reference, alert summary table, scrape config, and recommended deployment.

### Testing
- **Workspace split** — `vitest.workspace.ts` splits the suite into `unit` and `e2e` projects. New scripts: `bun run test:unit` and `bun run test:e2e`. The `e2e` project is configured for `singleFork`, 30s timeouts, and `bail: 1` so a broken gateway fails fast.
- **3 new compression tests** — covers large-response compression, sub-threshold pass-through, and missing `accept-encoding` pass-through.

### Versioning
- All 5 workspace packages bumped to `0.1.1`.

> _These legacy "Unreleased" sections were shipped in v0.1.x / v0.3.0 and are kept for historical context._

## Unreleased — Production Readiness (2026-06-12)

### Bug Fixes

- **`MemoryCache.hSet` LRU eviction** — previously the 3rd `hSet` into a 3-slot cache silently evicted an entry, leaving size=2. Now `hSet` evicts *before* inserting (matching `set()`'s pattern). Fixes the regression tests at `tests/unit/memory-cache.test.ts:223-265`.
- **Telemetry build-blocker** — `@opentelemetry/exporter-prometheus@0.52.0` exports a `PrometheusExporter` whose internal `MetricReader` is nominally distinct from the one in `@opentelemetry/sdk-metrics@1.25.0`. The constructor signature was failing structural type-checking, breaking `bun run build`. Now the cast is documented and explicit.
- **MCP server TypeScript errors** — `services/mcp-server/src/prompts.ts` and `resources.ts` failed to compile against `@modelcontextprotocol/sdk@1.12.1` (Zod type mismatch on prompt args, `ResourceTemplate` moved to a top-level export). The `registerPrompt()` wrapper around `server.prompt()` papers over the Zod 3.23 vs SDK mismatch in one place.
- **mcp-config test type error** — `resolveConfig<McpConfigFile>(...)` was passing a number where `T` is constrained to `McpConfigFile`; the type parameter is now `string`.

### Server Hardening

- **Body limit** — `bodyLimit: 10 MB` (env: `DMRX_BODY_LIMIT`). Rejects 100MB JSON bodies before they hit the parser.
- **Request timeout** — `requestTimeout: 60 s` (env: `DMRX_REQUEST_TIMEOUT`). Fastify's default 5 min is too generous for an LLM gateway.
- **Keep-alive timeout** — `keepAliveTimeout: 65 s` (env: `DMRX_KEEPALIVE_TIMEOUT`).
- **Connection timeout** — `connectionTimeout: 10 s` (env: `DMRX_CONNECTION_TIMEOUT`). Slow-loris defense.
- **`maxParamLength: 200`** (env: `DMRX_MAX_PARAM_LENGTH`).
- **`trustProxy: 'loopback'`** (env: `DMRX_TRUST_PROXY`). Accepts `true` / `false` / `loopback` / `linklocal` / `uniquelocal` / CIDR / IP list. Set to `true` if behind nginx/Cloudflare.

All six are validated by `validateStartupConfig()` in `apps/gateway/src/main.ts` on boot.

### Observability

- **Deepened `/healthz`** — now reports `db_read`, `db_write`, `candidates`, `memory` (vs `DMRX_MEMORY_LIMIT`, default 1.5 GB), and `uptime`. Returns 503 if any check fails.
- **Request ID in error responses** — 5xx errors now include `error.request_id` so users can quote it in support tickets. The same ID is on the `x-request-id` response header on success.
- **Telemetry wired into the request flow** — `onResponse` hook calls `telemetry.recordRequest` / `recordLatency` / `recordError` / `recordTokens` when route handlers populate `request.metrics`. The chat route now does this automatically; other routes can opt in by setting `(request as any).metrics = { providerId, modelId, modality, tokens?, errorCode? }`.
- **Prometheus endpoint documented** — `:9464/metrics` (separate port, started by `TelemetryService`). The 7 metric series are now listed in `docs/guides/DEPLOYMENT.md` with a sample scrape config.

### Documentation

- `docs/CONFIGURATION.md` — new "Server Limits" table with all 7 new env vars.
- `docs/guides/DEPLOYMENT.md` — Metrics section with Prometheus scrape config, `docker-compose.yml` port mapping, `trustProxy` note in the nginx example, new Server Hardening checklist.
- `.env.example` — all 7 new env vars documented with format hints.

### Testing

- 2 previously-failing `memory-cache.test.ts` regression tests now pass.
- New `tests/unit/server-hardening.test.ts` — 25 tests covering body limit, request timeout, max param length, request ID generation/honoring, trust proxy (`loopback` vs `true`), 5xx error `request_id`, 4xx error omission, and the new `/healthz` shape.
- New `tests/unit/telemetry-integration.test.ts` — 7 tests verifying the `onResponse` hook calls `recordRequest` / `recordLatency` / `recordTokens` / `recordError` with correct args.
- Total: **521/540 tests pass** (was 487/508; +34 tests, 0 failing).

### Known Limitations

- **gzip compression** — `@fastify/compress` was identified as a desired dependency but install was deferred (requires explicit user approval for new dependencies). Without it, large JSON responses aren't gzipped. Workaround: terminate at a reverse proxy that compresses (nginx `gzip on;`).
- **Compression is the only deferred item from the production-readiness audit.** All other identified gaps are addressed.

## Unreleased — Top-3 Improvement Sprint (2026-06-10)

### Adapters
- Re-exported the remaining adapter classes from `services/adapters/src/index.ts`:
  `KokoroAdapter` (audio_tts), `PiperAdapter` (audio_tts), and `TeiAdapter`
  (embedding + reranking). All three were already implemented on disk but
  missing from the public surface.
- Audited `services/adapters/src` against the docs and the README.
  Confirmed 18 concrete adapter implementations present at the time (not 10 as the
  docs/README previously claimed).

### Documentation
- `docs/reference/AI_PROVIDER_REFERENCE.md`: updated header to reflect the actual
  adapter inventory (18 adapters + `GenericOpenAIAdapter` at the time) with a
  cross-reference to `services/adapters/src/index.ts`.
- `README.md`: corrected the "70+ providers" line to enumerate the real
  18 adapters at the time, and updated the architecture diagram's provider block.
- `docs/archive/agents checklist.md`: added **Phase 8 — Top-3 Improvement
  Sprint** tracking 16 new sub-tasks across three workstreams
  (adapter surface reconciliation, Intelligence Hierarchy Workers
  layer, bandit learning from real outcomes).

## v0.3.0 — Documentation Overhaul & Gemini API (2026-06-01)

### Documentation
- Rewrote `README.md` with accurate Bun-first quickstart, architecture diagram, full API endpoint reference, meta-model aliases, and distribution section.
- Rewrote `docs/architecture/ARCHITECTURE.md` with accurate technology stack (SQLite, Bun, Fastify — no Redis/Postgres), detailed request flow diagram, package boundaries, adapter architecture, router pipeline stages, and security model.
- Rewrote `CLAUDE.md` as proper Claude Code project instructions (coding conventions, common gotchas, key files, architecture rules).
- Rewrote `docs/guides/DEPLOYMENT.md` with Bun, Docker, binary, and reverse proxy configurations plus production checklist.
- Rewrote `docs/CONFIGURATION.md` with complete environment variable reference, all provider keys, and security notes.
- Created `docs/guides/DISTRIBUTION.md` — binary packaging, install scripts, CI/CD release workflow.
  - Created `docs/MCP.md` — MCP server setup, tools documented (8 at the time; the server now exposes 40+), client integration examples.
- Created `docs/guides/TESTING.md` — test suites, running tests, type checking, known issues.
- Created `CONTRIBUTING.md` — contribution guidelines, branch naming, PR checklist.
- Moved historical audit reports to `docs/archive/` (PHASE1_AUDIT, QA_SECURITY_REPORT, REFACTOR_REPORT, agents checklist).
- Updated `docs/CHANGELOG.md` (this file).

### API
- Added Google Gemini native endpoint (`POST /v1/gemini/generateContent`) with streaming, tools, and thought tokens.
- Added meta-model aliases: `auto`, `auto-fast`, `auto-smart`, `auto-agentic`, `auto-coding` for dynamic provider routing.
- Added OAuth provider authentication endpoints for Google, GitHub, HuggingFace, MiniMax.

### Routing
- Fixed `getCandidates()` to map `context_window` for meta-model resolution (auto-agentic/auto-coding always got 0 candidates).
- Router now throws 503 instead of silently falling back to paid models when meta-model resolution fails.
- Router direct model selection — matches `request.model` to candidate `modelId`.

### Adapters
- Added `PollinationsAdapter` for keyless image generation.
- Dynamic model loading with 5 bug fixes: activation, refresh, routing, consecutive_failures, hasKey.
- Startup sweep now covers ALL providers including keyless providers.

### UI
- Consolidated 20 routes into 10 tabbed pages.
- Settings page with 11 sections using left-nav pattern.
- ProviderKeys page rewritten with inline key editing, test, and save.
- Overview page fully dynamic — all data from API hooks, no hardcoded values.
- Deleted 85 stale `.js`/`.js.map` build artifacts from UI source.

### Infrastructure
- Cross-compile outputs use platform-specific names (`dmrx-linux`, `dmrx-darwin`, `dmrx-windows`).
- CI/CD release workflow triggers on `v*` tags, builds all platforms, publishes GitHub Release.
- Install scripts for Linux/macOS (`.tar.gz`) and Windows (`.zip`).

### Bug Fixes
- `billing_records` table now has `ON DELETE CASCADE` (was the only FK table without it).
- HTTP 204 No Content no longer crashes `res.json()` in request helper.
- Local mode admin auth — admin routes open when `LOCAL_MODE=true` OR no admin key set.
- Adapter UUID/name mismatch — router passes DB UUIDs, registry resolves to names.

## v0.2.0 — Production Hardening (2026-05-30)

### Security
- API keys encrypted at rest (AES-256-GCM via `@dmr-x/utils` crypto module).
- MCP server requires authentication (`DMRX_MCP_API_KEY`).
- Prototype pollution protection on settings endpoint (Zod schema validation).
- CORS uses explicit origin allowlist, never wildcard.
- CSP, X-Frame-Options, HSTS, and other security headers added.
- 500+ error responses sanitized — no internal details leak to clients.
- Timing-safe comparisons for API key verification.

### Infrastructure
- Migrated primary runtime from Node.js to Bun.
- Dockerfile uses `oven/bun:1-alpine` with multi-stage build and resource limits.
- SQLite via `sql.js` with debounced saves and shutdown flush.
- Removed Redis/Postgres dependencies — zero external infrastructure required.

### Adapters
- 18 provider adapters: OpenAI, Anthropic, Ollama, Replicate, Stability, ElevenLabs, Deepgram, Cohere, Jina, GenericOpenAI, plus ComfyUI, Fal, Veo, Runway, Kokoro, Piper, Tei (see `services/adapters/src/index.ts` for the canonical list).
- Unified adapter registry with health checking and automatic failure tracking.
- GenericOpenAIAdapter for any OpenAI-compatible provider.

### Gateway
- Anthropic Messages API endpoint (`POST /v1/messages`) alongside OpenAI format.
- Admin routes for provider management, tenant keys, and settings.
- Agentic chat with approval gates (`POST /v1/agentic/chat`).
- Tool execution and multi-turn tool loops.
- Rate limiting, request ID middleware, and SPA fallback for UI.

### MCP
- MCP server with stdio, SSE, and streamable HTTP transports.
- Tools: `dmrx_chat`, `dmrx_generate_image`, `dmrx_embed`, `dmrx_transcribe`, `dmrx_speak`, `dmrx_rerank`, `dmrx_models`, `dmrx_status`.

### Testing
- 262+ unit tests passing.
- Opt-in E2E connectivity tests (`DMRX_RUN_E2E=true`).
- QA/security audit completed — 142 findings cataloged, all CRIT+HIGH resolved.

### Documentation
- Rewrote README, architecture, configuration, and deployment docs.
- Added AI provider reference catalogs (100+ providers documented).
- Added BSL-1.1 license with CLA.

## v0.1.0 — Refactor Baseline

- Removed generated TypeScript artifacts from source folders.
- Removed orphaned prototype UI source.
- Tightened test discovery and generated-file ignores.
- Fixed unused imports and locals reported by TypeScript.
- Simplified MCP server tool registration types.
- Rewrote environment documentation and production setup docs.
