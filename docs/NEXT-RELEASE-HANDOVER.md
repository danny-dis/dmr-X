# Next-release session handover

## Start here

This is a closeout, not release approval. Resume existing work; do not recreate the candidate or repeat preservation from scratch.

- Candidate: `C:/Users/pc/Documents/projects/DMR-X-release-next`
- Branch: `release/next-20261021`
- Verified code commit: `e1ab033f7e5edf224fda681f7ff2e0971ab828dd` — `fix(cli): isolate version metadata from command startup`
- This handover may be a documentation-only commit above that code commit; inspect actual HEAD.
- Original checkout: `C:/Users/pc/Documents/projects/DMR-X` — preserved, not canonicalized or cleaned.
- Private recovery root: `C:/Users/pc/Documents/projects/DMR-X-recovery/release-next-20261021`
- Detailed chronology: recovery `NEXT_RELEASE_PROGRESS.md`.
- Next-session baseline check: run `python verify-resume.py` with absolute workdir recovery `session-handover/`. It allows only this documented handover delta above the frozen source baseline. It is a read-only preservation check, not test or release acceptance.

## Committed and verified

CLI owns its manifest version; exact standalone `--version`/`-V` bypass command imports. All mixed arguments use the original parser/help/command graph through deferred `runProgram`.

- Five-file CLI commit read back against exact tested Git blobs; assigned scope clean, index empty at closeout.
- Actual CLI semantic build and eight targeted checks passed; independently reviewed scoped source/evidence PASS.
- Exact staged-source export build and eight tests passed using explicitly reused dependencies, not a clean install.
- Latest candidate full native gate: **289 passed across 38 files**. No source edits since that gate; this closeout adds documentation only.
- Fresh candidate-specific staged analysis: ten changed symbols, three CLI setup flows, five files, medium risk. A canary fixture lacked named graph symbols but was source-reviewed and executed with positive controls.
- Historical 20,000 ms CLI ETIMEDOUT cause remains UNKNOWN. Current green evidence and import hardening are not proof its historical cause was cured.
- Authoritative commit receipt: recovery `cli-commit-closeout/COMMITTED.json`.

## Uncommitted integrated work — preserved, not blanket-certified

**129 pre-existing changed/untracked file paths remain intentionally uncommitted.** They include reviewed activation/publisher, adapter cancellation/disposal, quota proof, Godmode timeout and Compression/parser work, plus inherited runtime/research/config WIP. Do not sweep them into a completed-work commit merely because scoped gates passed.

Private backup: recovery `session-handover/SOURCE-SNAPSHOT.json`, `candidate-uncommitted-source.zip` and `candidate-uncommitted.patch`. All 129 path entries were captured; ZIP CRC and every archived file hash were read back against current source. Backup is not deletion authority; do not publish these recovery artifacts.

Prior scoped evidence to rebind before the next commit: adapter selection 161; quota 150 unit/31 native; Compression/parser/real-auth HTTP 107 across 14 files; gateway semantic build; publisher contract review. Their review receipts live under `adapter-disposal-review/`, `quota-cli-review/`, `comment-stripper-review/`, `publisher-contract-review/` and `parent-checks/`. These are scoped historical gates, not full current-release qualification.

## Collaboration v3 — next review target, NOT integrated

Stage: recovery `feature-staging/runtime-revisions/collaboration-privacy-first-v3/`.

Read `HANDOFF.md`, `WORKER-REPORT.md`, `CONTRACT.md`, `RUNTIME-REPORT.json`, `manifest.json`, `artifact-manifest.json`, `source-proof.json` and `execution-index.json`.

- User explicitly chose **privacy first: reset ambiguous session state, even if it resets a current editor**. Reason/limits: recovery `collaboration-history-design/PARENT-DECISION.md`. Do not reimpose the impossible universal no-spurious-reset contract.
- Parent verified all 18 payload hashes; manifest SHA256 `b7d9e91e2681885541b6d0fc60facb5f4fa565d9c976be248a935a8ce546494d`; artifact-manifest SHA256 `3306c215e07dc6740fdd6501b274bf50cf454060106cf5e722aa83c8a676cfec`.
- Parent ran the read-only stage guard before this documentation change: 1,706 candidate authored files, 145 sealed R2 files, 56 prior-runtime evidence hashes and 18 payloads matched.
- Parent parsed actual final assertion arrays/receipts: `red-complete` **74 pass/17 fail of 91**, `verified-final` **91 pass/0 fail of 91**, exits 1/0. This is the migrated/extended policy gate, not unchanged original-77 GREEN. Earlier `red-final-tests` is only 89 cases; do not mix those receipts.
- Owning UI typecheck/scoped lint passed. Other worker-reported scoped selections and mutations are detailed in the stage; independently rebind them before approval.
- Build is **unqualified**: final Vite attempt OOM at 512 MB, exit 134. Its receipt declares `NODE_ENV=test`, so it does not qualify a production-environment bundle. Next build experiment must explicitly use production mode/environment, measured capacity and isolated output; do not blindly raise heaps.
- Supplementary scheduler diagnostic remains **1 pass/1 fail**, pending teardown timer provenance unresolved after three attempts. A React act warning remains. Independent review, real browser/two-tab and socket cancellation acceptance are absent.
- Frozen v3 is not approved or in candidate. Request independent review before guarded integration. Do not rerun stage preparation/finalization scripts in place; new repairs/resource experiments belong in a new external stage.
- Its original `guard.py.in` binds HEAD to `e1ab033` and enumeration before this document. It will intentionally reject a docs-only successor; do not edit the sealed guard/manifests to hide that delta. Use the parent resume check first.
- Runtime lane RELEASED; worker report states every owned bounded subprocess returned and no background runtime jobs were started. Recovery impact lock was absent at closeout.

Read-only deadline analysis: recovery `collaboration-deadline-diagnosis/DIAGNOSIS.md`. It contains source hypotheses and discriminating experiments, not fresh runtime proof. Actual v3 results supersede earlier R2 failure status only within the external stage. Header/owner binding and listener reentrancy need independent scrutiny.

## Resume order and remaining gates

1. Read this handover and run the parent read-only resume check. Check live Git state and resource capacity before new work.
2. Independently review frozen v3 source, policy migrations and actual evidence. Resolve unqualified build/supplementary diagnostic/browser limitations honestly; do not mark ready from 91 tests alone.
3. Reconcile and commit already integrated verified slices with exact source/review bindings, explicit staging, staged-export checks and current changed-symbol analysis. Keep inherited/unreviewed work separate.
4. Finish remaining runtime terminal truth/truncation, served-provider truth, Combo dispatch/plan-only/wrapping seams, collaboration acceptance and other unfinished feature stages recorded in the progress ledger.
5. Complete global unit/build/lint/security/client/browser/live/install/rollback/version/changelog gates, authenticated remote SHA readback and CI. Full unit/root build remain unqualified; no push/merge/release approval is established.
6. Resolve preservation dispositions before consolidation: 91 rows/51 paths were unresolved; index/SQLite-helper provenance caveats remain. Never delete original worktrees, stashes, branches or private state simply because backups exist.

## Operational boundaries

- About 8 GB RAM: one heavy Node/Bun/GitNexus/build/test lane, bounded heaps, one worker; measure physical and commit capacity first. Kill only owned processes and dispose backends.
- GitNexus alias `dmrx-charlie-release-next` resolves to candidate. Do not use the original checkout's shared alias. Run upstream impact before symbol edits and staged detection before commits. Shared UI API is CRITICAL (25 direct callers); resolver HIGH (3). New external helpers are UNKNOWN to candidate graph, not LOW.
- Recovery `.node-impact.lock`: exclusive creation, unique owner metadata, finally-owned release; never delete another owner's lock.
- Always set explicit absolute workdir for package/Git/build commands. Shell is Git Bash; native executables need `C:/...` paths. Scratch is `C:/Users/pc/AppData/Local/hermes/profiles/charlie/cache/scratch`, not system Temp.
- Pinned Bun: scratch `bun-1.4.3-dmrx-verify/bun-windows-x64/bun.exe`; Node `C:/Users/pc/AppData/Local/hermes/node/node.exe`.
- Tests use isolated data/home/temp, `NODE_ENV=test`, no env files or inherited `DMRX_DB_PATH`; production bundling explicitly uses production. No production DB, credentials, services or provider inference were changed during closeout.
- No push, merge, publication or one-tree cleanup was performed. End-of-session preservation is not completion of the standing next-release goal.
