# Provider recovery checkpoint

## Completed scope

This checkpoint contains credential-pool failure evidence, narrower fallback cooldown decisions, bounded throttling cooldowns, persisted cooldown recovery, and quota-observation/usage repairs. It does not contain the unfinished provider activation or adapter pool-lifecycle changes from the shared checkout.

A failure affecting only some credentials must not suppress an entire provider. Repeated throttling without an upstream reset does not establish a daily exhaustion window. Quota observations preserve omitted header axes and use fingerprint identities; UTC usage rollover and SQLite close/reopen behavior have regression coverage.

## Verification boundary

Verification is performed against this checkpoint worktree, not the larger dirty checkout. Installed external dependencies and baseline workspace build outputs are reused explicitly; the core package is rebuilt from the checkpoint source before regression tests. This is not a clean-install, full-repository build, or production-readiness certificate. Exact commands, exit codes, test counts, source hashes, security review and affected-symbol results are retained in the local `docs/archive/reports/consolidation-20261020/commit/` evidence directory of the shared checkout.

## Still unfinished

- Provider activation/discovery publication and restart-free activation acceptance.
- Full adapter-pool lifecycle and distinct-key traversal integration/review.
- Mercury routing and live tool/stream tests after a separately approved rollout.
- Full team and UI acceptance; recent broader checks stopped at setup/worker startup.
- Branch/stash recovery: the read-only audit identified unique work still needing selective integration. No branch or stash was deleted.
- Existing quota schema uniqueness is `(key_id, model_id)`, not provider/key/model. Two provider accounts sharing a fingerprint and non-null model cannot both persist observations; the repair prevents cross-account reads but does not migrate this schema.
- Base adapter model propagation and reset-duration parsing remain separate integration limitations.

## Preservation

The shared main checkout, its pre-existing Git lock, unrelated staged research documents, other source edits and all stashes are preserved. This checkpoint is a separate local branch. No push, merge, service restart, deployment, live database mutation or credential change is implied by the commit.
