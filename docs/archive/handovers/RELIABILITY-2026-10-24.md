# DMR-X reliability handover — 2026-10-24

## Read this first

This is a **local reliability checkpoint, not a production-ready release**. Completed repairs are saved separately from unfinished proposals and unrelated authored work. No push, merge, tag, release, production restart or rollout is authorized by this checkpoint.

- Working checkout: `C:/Users/pc/Documents/projects/DMR-X-reliability-20261024`.
- Branch: `reliability/free-tier-20261024`.
- Checkpoint parent: `b65ce6e79238120a2a05de8ddc0ecf71c952efcb`.
- Find the actual checkpoint commit with `git log -1 --format=%H -- docs/archive/handovers/RELIABILITY-2026-10-24.md`. A document cannot contain its own final commit hash.
- Private evidence/recovery root: `C:/Users/pc/Documents/projects/DMR-X-reliability-evidence-20261024` (called **E** below). It is outside Git; do not publish the directory, databases, environment files, raw provider payloads or credential material.
- Exact-index verification export: `C:/Users/pc/Documents/projects/DMR-X-reliability-commit-verification-20261024`. Dependencies and workspace links are separate from the working checkout.
- Original `DMR-X` and `DMR-X-release-next` worktrees, their indexes, authored work and five existing stashes must remain intact. Do not use reset/clean/stash-pop to make the candidate look clean.

## What is implemented

### Authentication and migration packaging

- Indexed and legacy API-key lookups compare ISO and SQLite-style expiration dates chronologically; invalid dates fail closed. Exact long admin tokens remain valid and a matching prefix is insufficient.
- SQL migration checkout bytes are LF-pinned. The isolated database applies 86 migrations; source-embedded migration checksums agree with the SQL assets in an executed regression. This is not an independently qualified packaged migration/rollback and does **not** resolve historical migration provenance/convergence questions.

### Provider adapters and streams

- Credential traversal, pool ownership, response disposal, cancellation, retry backoff and HTTP error-shape repairs have targeted regressions. Native HTTP status must not be treated as successful completion.
- OpenAI SSE normalization preserves final text/tool fragments, usage/identity and finish reasons, handles split framing/UTF-8, and rejects malformed/truncated/error streams rather than inventing a successful terminal.
- Buffered cancellation and EventStream ownership are covered; cancellation after already-observed terminal success does not retrospectively revoke it. Never replay a request after visible output or tool side effects.
- Cohere native terminal handling retains positive text/tool completion controls; it is not acceptable to make malformed streams pass by rejecting valid completions.
- The reviewed BaseAdapter request-budget ownership change is applied. Its tested cancellation/lineage behavior is bounded and runtime-specific: **Bun evidence passes; the inspected Node hook/request-clone lifetime path remains unadmitted**.

### Routing, quota and runtime

- Boot/administration repairs exist in the working checkout but are **not included in this commit**: independent composition review found two high-priority blockers. See the deferred-work section below. Narrow historical boot tests do not certify that composition.
- Hedge admission preserves failure provenance. Rate-limit tracker/selector clock handling uses the reviewed application-clock fix.
- Static crypto imports keep key fingerprinting usable in real Node ESM without a `require` shim.

### Dependency/toolchain checkpoint

- Pinned install tool: Bun **1.4.3**. The lockfile and CI version are aligned; no frozen-install bypass or lifecycle-script enablement was used.
- Qualified task-owned Node: **24.22.1**, recorded by `E/toolchain/qualified-node.json`; system Node was not replaced.
- Undici **6.29.1** and body-parser **2.4.0** are pinned in the dependency repair slice. This is **not** a clean security audit: the last dependency audit still reported **four high advisories**.

## Commit scope versus inherited work

The first proposed checkpoint included boot/admin code plus required registry/job-queue/Responses/team/sharing prerequisites. A fresh exported build caught missing APIs, which were composed explicitly. Independent review then **rejected that broader composition**: persisted routing authorization had no candidate-generation consumer, and an optional model-listing failure could persist unhealthy state for an otherwise working chat provider.

Accordingly **21 gateway/registry/agent/boot-test paths were removed from the index, not deleted from disk**. The final source selection retains 59 changed paths for provider/stream/quota/router/authentication/toolchain/tests/constraints, plus this handover document. Gateway server/admin, registry/agent-runtime feature additions and five boot test/fixture paths remain uncommitted. Do not describe their historical narrow approval as approval of the final product.

Unrelated UI/research/compression work, temporary reports and unfinished acceptance cases are also preserved separately. `E/handover-final-scope-selection.json` records retained/deferred paths; `handover-ownership-inventory.json`, the earlier import/composition receipts and eventual `handover-final-receipt.json` preserve provenance. No blanket `git add -A` was used.

## Verification — keep the scopes separate

### Verification snapshots and final source selection

- Frozen pinned install passed with lifecycle scripts disabled. An initial offline attempt failed because two pinned packages were absent from cache; the retained retry allowed normal registry retrieval without altering the lockfile.
- Core workspace links resolve inside the independent export, not back into the dirty candidate.
- The earlier broader export passed **26 dependency-ordered owning builds**, **315 targeted unit cases** and **128 native cases** across ten files, but its composition review failed and it is not the committed selection. Do not transfer those whole-snapshot verdicts to the reduced source tree.
- **Final reduced selection:** **27 owning TypeScript builds passed**, including the actual `packages/cli` owner; **315 targeted unit cases passed / 0 failed / 0 pending** across **16 files**, retries disabled; the complete `tests/native` directory in this reduced index returned **320 passed / 0 failed**, **34 files**, **1,250 assertions**. The preserved uncommitted R3/boot/other acceptance cases are not part of that directory snapshot. Staged-code ESLint returned **0 errors / 8 warnings**. These are actual child exit-zero receipts, with no source drift, in `E/handover-final-qualification.json`. They are not full-default-unit, UI, whole-workspace, live or production qualification. A missing unit `unhandledErrors` field is not a reported zero.
- The final verification initially targeted nonexistent `apps/cli`; the discovered declared owner is `packages/cli`. The wrong-target compiler exit and four missing-artifact native failures are retained in `handover-final-qualification-before-cli-prerequisite.json`. Building the correct CLI owner and rerunning the complete native directory passed without source edits, test skips or timeout changes. A foreground tool transport timeout also interrupted verification after 23 successful builds; completed receipts and the interrupted log were retained, live owned children were checked, and only unfinished checks resumed in a tracked job.
- The first ad hoc native batch omitted `--isolate`: **102 passed, 3 loader failures/errors** due to cross-file module mocks. That failed receipt is retained, not reclassified as business RED or erased. The declared isolated invocation passed without changing tests or increasing the declared timeout.
- Earlier broader-selection lint: **0 errors, 29 warnings**. These are not the final reduced scope's warning count.
- The broader rejected index's complete default unit run returned **3,002 passed / 10 failed / 1 pending**, total **3,013**. Failures include final-summary/terminal accounting, competing-process credit accounting, job acceptance verification and account-quota readiness. Its complete native run returned **343 passed / 4 failed**; the four CLI metadata cases lacked the CLI owning build in that export. These failed receipts remain `E/handover-export-full-*`; neither run is reclassified as a final whole-product pass or silently attributed entirely to baseline.
- GitNexus `detect_changes` was actually run against the candidate Git index using the existing `dmr-X` graph. The reduced source-only scope is **59 changed files, 95 symbols, 30 affected execution flows, CRITICAL risk**; the earlier broader composition was 80 files/218 symbols/49 flows. The candidate has no separately registered index and the available graph belongs to an older checkout, so completeness remains **UNKNOWN**, not safe. Both original worktree indexes were unchanged after the read-only analysis. This warning does not authorize rollout.
- Three independent read-only reviews returned: provider/runtime slice **PASS**, tests/toolchain slice **PASS**, broader gateway/registry composition **FAIL (GW-1, GW-2)**. The rejected portion is preserved outside the commit. The independent bounded follow-up **PASS** verified all 59 retained paths: 58 blobs match the earlier reviewed tree exactly, and the sole difference is one redundant EOF newline removed from an owned unit test. No test assertion or source token changed; no rollout is approved.

### Earlier frozen producer receipts — not new whole-product passes

- R4 cancellation/lineage: **16/16**, **578 assertions**; supplemental integration/resource cases **8/8**.
- Bun no-hidden-retention qualification: **6 fresh cases / 8 operations**, all passed; **140 admission mutations rejected**. Constructor/combined/native-clone/mixed-hook cancellations and healthy controls are included. There was no buffered text/tool/DONE leak or replay in that bounded lane.
- Earlier broader recovery: **308 unit tests passed**; seven legacy compiled controls passed; owning builds/types passed; that earlier lint scope had four warnings, not this checkpoint's wider warning count.
- Earlier whole-native producer snapshot: **419 passed, 3 R3 failures**. Overall exit was nonzero. Do not add unrelated suite counts together and call the product green.
- Bounded resource exercise: **12 cycles**, observed memory **59.09 → 61.55 MiB**. It does not establish universal leak-freedom or asynchronous quiescence.
- Historical live free-only matrix: **7/12 scenarios passed**; five were truthful `length` failures. It was not a sustained soak, proof of independent quotas, or proof that every provider label guarantees free billing.
- **No production speedup was measured.** Reduced duplicate work and improved cleanup are reasoned benefits, not a latency/throughput benchmark.

## Release blockers and unfinished proposals

### Deferred gateway composition — two new high-priority findings

- **GW-1, static:** the newly written `routing_enabled:false` policy is not read by the selected `RegistryService.getCandidates`, so an otherwise eligible disabled provider remains routable. Exporting the policy factory does not implement the missing consumer.
- **GW-2, conditional static:** key reconciliation invokes model discovery with `throwOnError:true`; its catch persists unhealthy status and republishes candidates. A chat-capable provider that rejects GET `/models` (or exceeds the short discovery timeout) can therefore lose existing serving models. No live account was tested for this finding; unsupported listing is not proof of unhealthy chat service.
- No repair was applied during the checkpoint freeze. Server/admin, their registry/job-queue/Responses/team/sharing prerequisites and boot test additions remain byte-preserved in the working checkout and private recovery archive. Reproduce each finding with an actual candidate-generation/discovery fixture before proposing a current-first repair. Prior boot-v3 source approval and 27 passing narrow cases remain historical, not withdrawn or broadened.
- Evidence: `E/handover-review-gateway.{json,md}`, `handover-final-scope-selection.json`. Commit permission is not permission to mark either defect fixed.

### 1. Node hook / Request-clone cancellation lifetime — blocked

Actual owned Node 24.22.1 execution failed: a hook's original signal became aborted while the returned Request/budget signal did not, and buffered output leaked. The budget map existed in all four diagnostic lookups. Strong retention rescued one simple diagnostic, but retaining original and cloned Requests still did not provide a general fix.

A WeakRef diagnostic observed Request collection; private controller/finalizer collection was **not** directly observed. Keep observation distinct from inference. No shipped full upstream fix was verified among inspected Node/Undici versions. [Undici issue #4068](https://github.com/nodejs/undici/issues/4068) and [PR #6070](https://github.com/nodejs/undici/pull/6070) were inspected; PR head `1b5ff841a218978f968646c6885c4119ffdf57ad` was open/unmerged at verification. An open PR is not an approved runtime upgrade. Do not install a private runtime patch or turn Request retention into an unproven universal workaround.

Evidence: `E/r4i-node-lifetime-current-qualification.json`, `r4i-node-signal-root-cause-analysis.{md,json}`, `r4i-node-request-clone-lifetime-design.{md,json}`, `r4i-node-upstream-parent-decision.json`.

### 2. R3 locked/queued/unread output — contract decision required

Three native regressions remain: ownerless queued DONE after abort; queued text then abort before reader reacquisition; queued tool then reacquisition without reading followed by abort. The existing clean-EOF contract conflicts with dropping an already-native-queued unread chunk. A typed AbortError proposal needs explicit owner approval. **No such approval was obtained; this commit request does not grant it.**

Preserved unfinished test: `tests/native/openai-sse-reader-release.test.ts`.

### 3. Nested HTTP message coercion — reviewed proposal, unapplied

Actual regression run: **41 cases, 20 failed / 21 passed**; final types/lint and 41 zero-timer cleanup receipts passed. Malformed nested JSON error messages can throw during native `Error` message coercion and turn an actual HTTP failure into a retryable connection error.

The exact one-expression HttpError guard has scoped static approval, but **is not applied**. Current working-checkout `packages/utils/src/http-errors.ts` SHA-256 is `1052ff07491a3faeaf38f24ad18b5e7d30a8f4f85ce29a5023c6923243ef0e16`; the corresponding LF Git-index blob SHA-256 is `0a9f7de31e91b53b7f3628a14573bfad42e2df45a4362ea034a7fcafd922de38`. Proposed working-file SHA-256 is `8a697f6a65f85a2230e14fd46e66ef4a5147c3534cd4a9093a3e9dcfc4b5d8ab`. Raw producer bindings must not be replaced by normalized Git hashes.

Separate review finding: the HTTP admission helper does not enforce the S01 marker family and exact command/cwd binding. Negative qualification is pending. The correct actual RED receipt does not make the helper fail-closed. Do not apply an old stage blindly or transfer the Bun lane's 140 controls to this helper.

Evidence: `E/http-message-source-proposal/`, `http-message-source-review.{md,json}`, `gates/http-message-final-{red,types,lint}/`. Preserved unfinished test: `tests/unit/http-nested-message-regressions.test.ts`. The positive Cohere EOF control is separately included in the completed slice.

### 4. Other release gates still open

- Dependency security: four high advisories in the last audit; no clean audit claim.
- MCP security v2: REQUEST_CHANGES; proposed 4 MiB policy needs compatibility approval. v3 stage is stale. Gateway security remains HOLD.
- Cold-start/server-manager: earlier amended tests **8 passed / 16 failed**; async proposal unapplied. Windows descendants, deadlines and script/dotenv ownership remain open. Three preserved unfinished fixture/test files cover this area.
- Google forwarding tests/stage: stale/unapplied; existing 128-token cap and default reasoning remain. Do not disable reasoning, ban Google or raise budgets to manufacture success.
- Migration 064/065/081 convergence/provenance remains unresolved; 081 owns BEGIN/COMMIT, so a blanket surrounding transaction is unsafe.
- Activation successor is stale; account-quota producer/ownership is not proven. Do not infer independent capacity from multiple keys or bypass account quotas.
- Earlier original full-unit snapshot had **4 failures / 1 skip**; targeted fixes are not a blanket closure of that result.
- Whole-workspace/UI/MCP/agent journey qualification, same-PID recovery, upgrade/rollback, actual fresh-source deployment, paced live retries and sustained free-only soak are not complete.
- Whole-process network sandboxing, never-settling cleanup handling and universal process quiescence have not been established.

## Safe resumption order

1. Verify the actual commit, branch, remaining WIP and original index/stash preservation. Read `docs/guides/CONSTRAINTS.md`, `docs/archive/plans/release-readiness-2026-11/plan.md`, `docs/archive/plans/release-readiness-2026-11/todo.md`, this handover and `E/CURRENT-STATUS.md` before treating any historical gate as current.
2. Check current inputs against stage manifests. Stale/foreign-checkout GitNexus data means **UNKNOWN**, not LOW risk. Run upstream impacts before symbol edits and `detect_changes` before another commit. Do not silently rebase evidence hashes.
3. Finish the small HTTP admission-helper negative qualification first; recompose the exact reviewed guard against current source, reproduce RED, apply only the reviewed expression, obtain GREEN, owning builds and independent readback.
4. Resolve the R3 API-contract decision and the Node runtime blocker separately. Keep runtime-specific Bun success distinct; never waive a Node failure using a Bun pass.
5. Address security, cold-start/activation and migration blockers with exact current-first stages and their required compatibility approvals. Then run complete owning/full gates and UI/MCP/agent journeys.
6. Only after those gates: prepare a rollback-backed deployment, verify the actual loaded source/artifact identity, run paced **explicit free-only** real inference and a resource/latency/recovery soak. Paid fallback, unknown pricing, key rotation across shared exhausted accounts and replay after side effects are disallowed.

Run one heavy build/test/indexer at a time. Invoke installed tools directly; do not use `bun run test` / `test:unit` just to inspect a dirty tree because their `clean:src` pre-step mutates it. Use the task-owned Node executable from `E/toolchain/qualified-node.json`, not an assumed PATH version. Keyless tests require an explicit environment allowlist, `--no-env-file` for Bun, and HOME/data/TMP/TEMP/TMPDIR inside task-owned scratch. The local native producer stages/preloads are root-bound; generic `bun test` is not a substitute for their exact selected commands and input seals.

## Evidence and recovery map

- `E/handover-precommit-preservation.json`: branch/parent, five stash IDs, both original index hashes, byte hashes of dirty files and pending exclusions.
- `E/handover-precommit-loose-source.zip`: private verified byte backup of 259 pre-checkpoint dirty files; not a public source artifact.
- `E/handover-ownership-inventory.json`, `handover-import-closure.json`, `handover-staged-checkpoint-v2.json`: ownership and actual prerequisite/staged scope.
- `E/handover-export-build-*.log`, `handover-export-v2-build-*.log`, `handover-export-unit-results.json`, `handover-export-native-isolated.{json,log}`, `handover-export-lint.log`: fresh exported-index verification, including prior failed attempts retained separately.
- `E/handover-export-full-*`: complete default selected-index test scopes and actual exits; these do not include preserved uncommitted acceptance cases.
- `E/handover-review-{providers,gateway,tests}.{json,md}`: independent checkpoint review reports, not rollout authorization.
- `E/handover-final-scope-selection.json`, `handover-final-source-export.json`, `handover-final-qualification.json`, `handover-final-scope-review.{json,md}`: reduced-scope disposition, exact source export, executed child results and bounded independent follow-up.
- `E/r4-private-source-application.json`, `r4-private-recovery-summary.json`: reviewed R4 source application and broader earlier recovery.
- `E/r4u-parent-strict-readback.json`, `admit-r4u-native-parent.py`, `run-r4u-native-parent.py`: strict bounded Bun producer inputs, execution, marker/cleanup/footer admission and negative controls. Do not replace the declared producer root with another checkout.
- `E/handover-final-receipt.json`: final local commit/tree/parent/path readback, gate/review verdicts, excluded WIP and preservation results. It is written only after a real commit.

The previously observed copied-data test listener was `127.0.0.1:47931`, running older loaded source. Do not assume it is alive now or that this checkpoint was deployed there. Discover listeners/ownership before acting; do not restart unrelated gateway/MCP services or touch the owner's live data merely to complete the handover.
