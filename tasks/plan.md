# DMR-X reliability qualification

Authorized: repair and test DMR-X toward product readiness, including sustained free-tier testing and local deployment. Preserve original work, secrets and provider restrictions. This candidate starts at b65ce6e plus the hash-preserved release-next loose source. Original main and release-next remain intact. Task checklist: tasks/todo.md.

## Decisions
- Use an isolated durable worktree, own dependencies and copied SQLite state. No blind historical merges or deletion of branches/stashes.
- Start with existing repaired candidate, not stale root. Reproduce current defects before changing code. GitNexus upstream impact before every symbol edit; warn on high/critical. Unindexed means unknown, never low.
- One heavy compiler/test/indexer at a time on this host; measure resources. Stop only task-owned processes.
- Free-only inference must remain free through selection, retry and fallback. Unknown price is not zero. Credentials can share project/account quota; no entitlement bypass or manufactured capacity.
- Use bounded attempts, caller cancellation/deadlines, Retry-After and paced tests. Never replay after visible output. HTTP200 with SSE error, empty/truncated response or missing terminal contract is failure.
- External provider availability is best effort. Separate gateway correctness, useful completion rate, provider capacity, latency and deployment provenance.
- Back up database into task-owned state before migration/deployment. Exercise rollback/restart recovery. Do not claim production readiness from focused tests or a short soak.

## Sequence
1. Source preservation, official standards research, toolchain/install and current-source baseline.
2. Provider activation/credentials/quota/stream fixes with RED/GREEN and independent review.
3. Full source integration qualification: unit/native/MCP/UI/type/lint/build/audit; fix failures rather than suppress checks. Existing optional feature gaps remain explicit release blockers or honestly documented scope.
4. Local isolated production candidate, authenticated free-only chat/stream/tools/client matrix, same-PID activation and controlled failure/recovery fixtures.
5. Paced sustained live soak with JSONL receipts, latency percentiles, complete-stream validation, resource trend and retry/cost evidence. Keep running only within explicit request/duration bounds; observe provider backoff.
6. Independent exact-source review, install/rollback and release artifact gates. No release-ready claim until every blocking gate is verified. Publish/merge only qualified scope; no destructive cleanup.

## Research anchors
- https://sre.google/sre-book/handling-overload/
- https://sre.google/sre-book/addressing-cascading-failures/
- https://ai.google.dev/gemini-api/docs/rate-limits
- https://platform.claude.com/docs/en/api/errors
- https://platform.claude.com/docs/en/build-with-claude/streaming

## Evidence
C:/Users/pc/Documents/projects/DMR-X-reliability-evidence-20261024. All new evidence must state command, exact source/version, actual exit, assertions executed/failed/skipped and provenance. Historical results are leads, not fresh passes.
