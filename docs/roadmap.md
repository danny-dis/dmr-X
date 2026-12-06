# Roadmap

Status as of v0.5.22 (December 2026). Most of the original roadmap shipped in the v0.5.12 remediation pass and the work since. The full historical tables, including every closed item with its target version, are in [the archived August roadmap](archive/plans/ROADMAP-2026-08.md) and [its status companion](archive/plans/ROADMAP-STATUS-2026-08.md). This page only tracks what is still open.

Day to day tracking lives in the root [TODO.md](../TODO.md). It holds the working list agents update as they pick items up. When an item here is finished, mark it done there and in the changelog, and remove it from this page.

## Open items

Skill capture automation. The agent runtime can suggest capturing a repeated sequence as a skill, but detecting those sequences automatically after a session is still pending. This is the one item carried over from the old low-priority list that nobody has picked up.

Core types extraction for SDKs. Python and Go SDKs ship today. Publishing MIT-licensed core types as separate packages (`@dmr-x/core-types`, `dmrx-core`, and a Go module) is still planned, not done. Guardrails in the SDKs (input moderation hooks, PII detection, output validation) and enterprise features (SSO and RBAC propagation, admin SDK methods, audit) are undecided. Nobody has scoped them yet, so treat them as ideas rather than commitments.

Cluster routing writes nothing. The router constructs and initializes a `ClusterScorer`, but nothing calls it while selecting a provider. Setting `DMRX_CLUSTER_ROUTING_ENABLED` loads the ONNX embeddings and logs that cluster routing is on, yet selection behavior does not change. Either wire the scorer into the pipeline or remove the flag and the scorer together. Leaving both in place is the worst option, because the log line claims routing is active when it is not.

Federation stops at registration. Peers can register and exchange presence, but `FederationRouter.routeRequest` has no callers, so cross-instance request routing does not happen. The gateway still enforces its own tenant boundaries, which is the safe failure mode. Wiring request routing across instances needs an ownership design first, not just a call site.

Benchmark alerts. Burn-rate SLO alerts exist in `monitoring/prometheus-alerts.yml`. There is no equivalent alert on benchmark failure rate, so a degrading benchmark run pages nobody. This is the old O16 item in a smaller form.

Horizontal scaling. The gateway still runs as a single process over a SQLite file that sql.js rewrites whole. That was accepted for the single-binary deployment model and remains the plan unless a multi-replica deployment shows up. Listed as v2.0 work in the archived roadmap.

Provider pruning. Dead `model_profiles` rows accumulate in the vault as providers retire models. They have not caused failures yet, so pruning was deferred during the August hardening pass. Revisit if auto-routing wraps start degrading on stale fallbacks.

## Deliberate non-work

The CSP keeps `script-src 'unsafe-inline'`. That is intentional for the OAuth flows in the UI and is documented in the security audit history in the archive. Revisit only alongside an OAuth flow redesign.

## Shipped since the old roadmap

The production hardening and security items in the August tables (persistence retention, graceful shutdown, streaming error handling, request deadlines, backpressure, tenant code-execution paths, godmode clone-on-boot, secret logging) all shipped in v0.5.12. The five test failures listed as Unfixed there pass today. Later releases kept that base current: v0.5.21 fixed Gemini signature handling and the MCP validator hang, and v0.5.22 consolidated every branch into one tree. The changelog in [CHANGELOG.md](CHANGELOG.md) is the release-by-release record. If an item in the archived tables reads Planned or Unfixed there but shipped later, the changelog wins.
