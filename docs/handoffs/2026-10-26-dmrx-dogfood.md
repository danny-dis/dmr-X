# DMR-X dogfooding repairs — next-session handover

Snapshot date: 2026-10-26, EAST. The user requested a report, commits of completed work, and handover. Repair execution is paused; do not start new campaigns merely because an old task was active.

## Start here: choose the correct checkout

- Repair checkout: `C:/Users/pc/Documents/projects/DMR-X-dogfood-20261026`
- Repair branch: `reliability/human-dogfood-20261026-060139`
- Latest VERIFIED PRODUCT commit: `d69f3544d6b463c252c3621ab35a1da56b2df63f`
- Product parent: `453f68e152eddebd4ca26c77057f9b17fc6c1588`
- Product tree: `f11a5e5d67d26564f030c98d0255ab503eb9b140`
- This handover and the adjacent repair-plan snapshot are committed in a documentation-only child of that product commit. A newer HEAD for that documentation does not imply newer tested product code.
- The default session directory `C:/Users/pc/Documents/projects/DMR-X` is a DIFFERENT checkout on `preserve/main-wip-20261025`, with unrelated work. Do not reset, switch, stash, stage or commit its contents.
- Nothing in this repair lane has been pushed, merged into main, released, or deployed to the canonical running stack.

Evidence root, abbreviated E below:
`C:/Users/pc/Documents/dmrx-human-dogfood/20261026-060139/`

Read the adjacent `2026-10-26-dmrx-repair-plan.md` for the full ordered acceptance criteria. It is a durable copy of the otherwise ignored `.hermes/plans/dmrx-remaining-fixes-20261026.md`.

## Completed and locally committed

1. `9cc9ffc54d8d81d34afc7636eeb6a6e8fcd18f5c` — fresh cross-turn filesystem reads, bounded MCP dispatch defaults and authenticated cancellation admission. Preserve write-side-effect deduplication; fresh reads must not replay writes.
2. `f03db97a15e58a84bda1cd1d1c5131f9c65bbdec` — safe fallback recovery/diagnostics, terminal deadlines and validation evidence, prevention of later hedge/probe dispatch after terminal settlement, and binding-aware reset hints. This is not blanket completion of the remaining request-health/Retry-After backlog.
3. `03a1c8e5be13b0ba811076794d22d9a35c0aa150` — named MCP tools bind to the exact authorized existing native agent instance instead of generic assistant dispatch. Provider-compatible bounded names and collision controls passed; GET-only planning and 4096/six-turn budgeting retained.
4. `453f68e152eddebd4ca26c77057f9b17fc6c1588` — native cancellation reaches Router/adapters/transport; already-started cleanup retains caller admission, undispatched waits cancel promptly, later tool/model activity is suppressed, and measured earlier usage is preserved.
5. `d69f3544d6b463c252c3621ab35a1da56b2df63f` — known-model BUFFERED output budgets are prepared before quota admission and revalidated without growth at physical dispatch. Omission uses `min(4096, selected model output cap)`, explicit limits retain the caller ceiling, and every fallback starts from the original caller request. Inadequate physical-output reservations reject/release before HTTP; reported measured usage is not clamped.

Latest product commit was independently reviewed and read back by parent/tree/exact fourteen-path set. The repair checkout was clean, original stashes preserved, and all approved raw working bytes retained. This is local source qualification, not deployment or whole-project certification.

## Verified results for the latest product checkpoint

Evidence: E/model-caps-primary-integration/.

- Six owning builds passed: core, quota, adapters, router, gateway and MCP.
- Strict fixture typing covers five intended Node/Vitest fixtures, 68 Node declaration files and zero Bun declaration files.
- Source groups24+26+456+46 contain **552 distinct source cases**, counted from reporter assertion rows while retaining parameterized-case multiplicity. This is a selected regression campaign, not every repository test.
- The same50 focused cap/budget cases passed against emitted code. The independent review observed147 protected generated modules and zero protected source fallbacks.
- An additional15 ownership and8 HTTP cancellation controls passed against selected compiled boundaries; these are not a fully compiled deployment claim.
- Nine Bun-native cases passed.
- All1,192 declared generated outputs match the reviewed producer. All1,706 gated inputs matched the selected Git index; nineteen UTF-8 text EOL-only differences were recorded separately.
- Actual Router/QuotaService/Anthropic localhost replay reserved4096 BEFORE HTTP `max_tokens=4096`, settled reported synthetic completion4096 and left904 of5000 provider output capacity. This is real product code over an owned scripted HTTP provider, NOT external model inference.
- `detect-changes.log` reports fourteen files/fourteen symbols/seven quota flows, HIGH risk. Upstream impact, exact-source review and affected tests were performed; risk is not a defect count.

Decisive receipts: `commit.json`, `precommit-verification.json`, `gates.json`, `compiled-binding.json`, `selected-index.json`, `HANDOVER.md`; independent verdict E/model-caps-budget-independent-review/review.json.

No measured speedup is claimed. Pre-admission preparation and dispatch revalidation add reasoned metadata-read/shallow-copy overhead.

## First unfinished item: ordinary streaming — preserve, do NOT merge yet

### Reproduced baseline defect

On exact d69f354, the registered `POST /v1/chat/completions` streaming route bypassed the buffered executor's preparation:

- Known cap257, omitted caller: HTTP wire4096, provider reservation1000, tenant total-token hold308.
- Known cap8192, caller32000: wire32000, provider reservation32000, tenant hold8249.
- Caller128: wire128 and provider reservation128.

All three short synthetic responses completed with `owned stream answer`, one `[DONE]`, stop, and reported input3/output4. These successful terminals do NOT prove cap safety or worst-case accounting. Diagnosis's three passing tests asserted defective forwarding, not a passing safety contract.

Evidence: E/ordinary-stream-cap-diagnosis/REPORT.md, findings.json and wire-admission-v2.jsonl; parent corroboration E/ordinary-stream-parent-check/diagnosis-verification.json. Initial supervisor capacity-pool lookup failures remain preserved.

### Frozen candidate

- Checkout: `C:/Users/pc/Documents/projects/DMR-X-stream-caps-20261026`
- Branch: `fix/ordinary-stream-output-caps-20261026`
- Base: d69f354. Its uncommitted source changes are deliberately NOT in the verified repair branch.
- Changes: `apps/gateway/src/routes/chat.routes.ts`, `services/router/src/inference-accounting.ts`, new `tests/unit/ordinary-stream-output-budget.test.ts`.
- Producer receipt: E/ordinary-stream-cap-fix/receipt.json says `frozen-unapproved-candidate`, `allRequestedGatesPassed:false`, `independentReviewApproved:false`, `integrationApproved:false`.
- Completed producer controls:21/21 compiled,20/20 new source, strict fixture typing and five owner builds. These source/compiled memberships are not asserted identical.
- Regression report is **143passed/1failed of144**, NOT green. An environmental ENOENT is retained; a separate pinned Bun cancellation probe returned `{"unhandled":0}` but does not erase that wrapper failure.
- Only47 of the required50 buffered cases were run. The missing native selected-model fixture must be reconciled, and the MCP consumer build is not among the listed five owner builds.
- Compiled observer records146 loaded modules with no declared protected source fallbacks. Source/compiled manifests and exact scope still need independent review.
- The worker was asked to freeze and then interrupted for this handover. Parent found no task-scoped Node/Bun process and confirmed the three source files stable over ten seconds.

Preservation:
- Raw three-file backup: E/session-handover-20261026/streaming-wip-raw/.
- Independent parent snapshot: E/session-handover-20261026/state-before-docs.json.
- Final unapproved patch: E/ordinary-stream-cap-fix/complete-feature-final.patch, also backed up as E/session-handover-20261026/streaming-unapproved.patch.
- Patch SHA256: `e9170c33341a3fdfa6ccfc6ec18d97710a5de2d77cbc7ea012a75883ffa62cbf`.
- Final patch reconstructed all three exact destination hashes. Do NOT stack the earlier complete-feature.patch or the old buffered fourteen-path patch.
- `final-preservation.json` identifies one intentional supervisor change to the ignored primary execution-plan Markdown. This is not a product-code delta. The unrelated default checkout's full raw-file manifest was unavailable after a bounded scan timeout; do not claim a complete byte audit of it.

### Next session sequence

1. Load dmr-x-live-testing, local-git-workflow, requesting-code-review, test-driven-development and relevant stream/debugging skills. Inspect Git worktrees/status/HEAD before resolving relative files.
2. Read frozen candidate receipt, summary.json, test-membership-final.json, regression-membership.json, builds.json, final manifests and actual source diff. Compare current hashes with the parent's saved raw snapshot before doing anything.
3. Inspect the one failed regression and reconcile the missing buffered fixture instead of silently excluding it or raising deadlines. Use the existing pinned Node/Bun and a NEW evidence directory. Never rerun scripts blindly if they write to sealed evidence paths.
4. Complete the exact buffered50 membership and owning consumer semantic/build gates. Preserve original failures. Recheck signal propagation, cancelled admission/late leases, fresh per-fallback budgets, exact namespace, terminal invalid metadata, no fallback after partial output, worst-allowed output and exactly-once measured settlement.
5. Freeze a tested snapshot and obtain an independent exact-hash review. Only then apply the final incremental patch to the repair branch, after verifying current raw before-hashes. The intervening handover commit is documentation-only; rebase/reconstruct against the actual destination rather than resetting history.
6. Run parent combined gates on the selected index, GitNexus detect_changes before committing, verify parent/tree/path/readback, and keep push/deployment separate.

Do not confuse producer GREEN controls with independent approval. Unknown-model compatibility and other adapter/protocol coverage remain unqualified.

## Other remaining defects

- **MCP startup/discovery:** frozen eleven-path candidate in DMR-X-mcp-egress-20261026, branch fix/mcp-startup-discovery-20261026 at03a1c8e. Independent qualification remains22passed/5readiness-or-deadline failures; producer27/27 is not stable sign-off. No integration/commit. Preserve E/mcp-startup-successor-review/, E/mcp-startup-blocker-diagnosis/. Inspect timeout-owned fixture teardown and resource conditions; do not prewarm/reset readiness clocks or rerun until green. Host contention was observed, not proven to be the sole cause; other profiles were not stopped.
- **Telemetry:** request metrics absent in both predecessor/successor public recording controls; restart trace delivery1then0 also inherited. A new counter7/first trace1 positive control is not full telemetry correctness.
- **Request health:** deterministic400/422 request/tool failures can still poison otherwise usable-model health. Do not make arbitrary422 globally retryable.
- **Retry/reset:** respect genuine Retry-After within caller deadline; prevent repeated30-second clamp retries and surviving waits.
- **Tool truthfulness:** normalize nested tool errors; never claim an email was sent without an actual authorized send receipt.
- **Baseline debt:** seven agent-summary/accounting failures,47 inherited semantic diagnostics and undercounted uniqueToolCalls remain open.
- **Free credential policy:** record-level tier/authority propagation, ambient/legacy/OAuth distinctions and per-record auth diagnostics remain incomplete. Do not rotate keys to evade shared quota or infer entitlement from zero catalog price.
- **MCP allowlist:** observed global-versus-key precedence remains a product-contract question; supervisor key-specific scoping was only isolation, not a product fix.
- **Final human campaign:** bounded Cohere replay on453 passed5/6; inline CSV still invented orders.csv/ENOENT instead of returning required JSON. Native edits/readback, exact named private-agent identity and real fetch cancellation/recovery passed in that bounded run. Fetch AbortError was observed about16ms after cancel, but remote compute/billing termination is not proved. Final broad replay on the combined repaired candidate is still pending.

## Operational rules and resume commands

Second Brain source/tests/scripts/implementation docs must be authored ONLY by native DMR-X agents. Hermes supervises that product; these platform repairs did not implement it.

Use only safely admitted free credentials and owned loopback fixtures. Preserve existing worktrees, WIP, stashes, old evidence and original assertions. Do not restart/update the canonical runtime, modify operator DBs, push or merge without the appropriate scope.

Native Windows program arguments use `C:/...`, even though the terminal shell is bash. Use `python`, not python3. Active profile is qore; do not modify another profile's data.

Heavy compiler/test/index commands serialize through:
`C:/Users/pc/AppData/Local/hermes/profiles/qore/cache/scratch/dmrx-heavy-lane-20261026.py`
Queue allowance can be240seconds independently of product/test deadlines. Long commands need tracked background execution, direct durable logs, exact PID ownership and descendant cleanup. A kernel timeout is not a test verdict. GitNexus clones can share aliases; use absolute --repo paths, and --index-only when refreshing to avoid context-file injection.

Initial read-only checks:
```bash
export GIT_OPTIONAL_LOCKS=0
git -C C:/Users/pc/Documents/projects/DMR-X-dogfood-20261026 status --short --branch
git -C C:/Users/pc/Documents/projects/DMR-X-dogfood-20261026 log -6 --oneline
git -C C:/Users/pc/Documents/projects/DMR-X-stream-caps-20261026 status --short --branch
git worktree list --porcelain
```

Finished work is committed; unfinished streaming/startup code is preserved separately and must not be advertised as fixed or deployed.
