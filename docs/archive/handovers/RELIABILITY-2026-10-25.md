# Reliability wrap-up — 2026-10-25

## What is complete in this local commit

This follows checkpoint `66a6bcf480f663b4b62729110f3469f50ffc00f1` on `reliability/free-tier-20261024`.

Only two independently reviewed repairs and their regression tests are selected:

- **Safer HTTP error handling.** Unexpected JSON objects in a provider's error message no longer crash native Error construction. Status, response/body, headers and credential-pool evidence remain intact. The one-line message guard is in `packages/utils/src/http-errors.ts`; its regressions are in `tests/unit/http-nested-message-regressions.test.ts`.
- **Cancellation stops unread stream output.** An already queued parsed token/tool/DONE suffix cannot leak after cancellation. The OpenAI SSE iterator closes its owned reader and preserves the approved AbortError behavior. Source is `services/adapters/src/stream-normalizer.ts`; native regressions are in `tests/native/openai-sse-reader-release.test.ts`.

No gateway/registry/agent feature composition, cold-start proposal, UI/compression changes, migration edits, research notes or private evidence are included. No production-readiness claim follows from this commit.

## Evidence already exercised

Private evidence root: `C:/Users/pc/Documents/projects/DMR-X-reliability-evidence-20261024`.

- HTTP source RED: 20 failed / 21 passed; guard GREEN: 41 passed. Its expanded recovery run passed 342 tests across 16 files. Later compiled controls passed 31 named checks, including owned loopback HTTP 401/403/429/503 and preserved retry/metadata behavior. These scopes overlap; do not add their counts.
- Approved stream-cancellation repair: focused native 6/6, explicit semantic checks and lint passed. Its broader source-alias run passed 390 tests across 21 files. Compiled controls passed. See `r3-approved-repair-20261024/STATUS.md` and its sealed receipts.
- Resumption completed all 294 discovered unit files in bounded serial batches: **3,239 passed / 17 failed / 1 skipped**, 3,257 cases. Failures were 16 cold-start assertions and one quota-readiness assertion. This was the pre-cold-repair baseline, not acceptance of the later mixed working tree.
- The skipped official A2A SDK1.1.1 test passed separately against local fixtures, including discovery, task, stream and get. The default skip was not retroactively relabelled.
- Later mixed-source native directory passed 428 tests. Gateway build and isolated MCP checks passed. The UI run hit its 300-second process fuse; it is not a completed UI pass.

Review approvals and the selected-index export/commit receipts are retained privately. Gates on the mixed checkout are not proof that excluded files belong in a commit. The exact selected export must qualify independently before committing. No speedup in product throughput or latency was measured.

## Preserved but unfinished — not included

### Cold start

The reviewed helper repair is applied only in the isolated working tree. Its owning build, fixture semantics and lint passed; lint has three warnings. Separate protocol tests passed 25/25, and real Windows Job tests passed 9/9. These cover actual descendants, leader exit, cancellation/deadline cleanup and explicit no-launch CANCEL/EOF receipts.

The first helper acceptance attempt passed 35/45. An independently reviewed fixture-only correction retained every assertion/deadline and real owned command child; its paired projection passed 42/42 on repaired source and failed 35/42 on frozen original helper logic. That projection is not canonical acceptance or Bun application qualification.

After applying the fixture correction, the final canonical helper/adoption run passed **44/45**, with the clone queued-opposite-kind held-work barrier still failing. Production was not changed to hide it. Cold-start source/tests therefore remain uncommitted, along with all scratch/evidence. Actual pinned-checkout installability, public-helper native startup cancellation/lease integration, caller-wide deadlines and full lifecycle ownership remain unqualified.

### Gateway discovery

Current mixed source consumes persisted routing policy, and optional model listing failure republishes existing candidates instead of demoting serving health. Readiness still truthfully reports discovery failure. Exact current v2 source has scoped independent approval and passing focused/native/build/type/lint receipts.

It depends on a larger uncommitted gateway/registry/agent composition that is not qualified as an independently exportable finished slice. Preserve it; do not reapply the older rejected index or silently include its feature fragments in this commit.

### Other release blockers

- Quota-readiness sibling cooldown needs authoritative account/project ownership and exhaustion-domain evidence. One unannotated 403 or distinct key fingerprints cannot establish that contract. Keep the failing test and shared-pool/independent-account controls; no assertion was weakened.
- Native Node Request/clone abort forwarding can still be lost across garbage collection. Upstream Undici PR6070 was freshly checked open/unmerged. No private runtime patch, global shim or release workaround was installed.
- Dependency/advisory and security compatibility decisions, migration/rollback, complete UI/full-product acceptance, actual loaded-artifact identity, bounded free-only live qualification and sustained recovery/resource testing remain open. No paid inference or quota bypass was used.

## Preservation and stopping point

Original main/release-next worktrees and all five stashes were preserved. Unselected candidate files remain in place and are hash-checked around the local commit. Git staging is explicit; no blanket add, cleanup, reset or stash consumption is authorized.

The user requested a local commit of completed work and a wrap-up, with no new work. Stop after verifying the selected commit. Nothing is pushed, merged, tagged, deployed or restarted. The repository intentionally remains dirty because unfinished authored work is preserved.

Current resumption evidence and detailed receipts: `resume-20261025/STATUS.md`, `baseline-readback.json`, `sdk-readback.json`, `cold-final-checks.json`, `post-cold-queue.json`, and the local-commit receipt files.
