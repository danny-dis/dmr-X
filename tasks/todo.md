# Reliability qualification checklist

- [x] Preserve/hash-check main and release-next loose source; original source/index/stashes retained.
- [x] Export newer candidate into isolated reliability worktree.
- [x] Frozen pinned-Bun1.4.3 dependency installation; 807 packages, exit0, lifecycle scripts disabled.
- [ ] Sourced reliability/security/provider contracts and release matrix.
- [ ] Current-source native/focused-unit/build baseline.
- [ ] Remaining activation/credential/quota/retry/stream fixes and independent review.
- [ ] Tenant isolation, deadlines/cancellation, exact-once accounting, no paid fallback.
- [ ] Full native/unit/MCP/UI assertions executed and passing; justified skips disclosed.
- [ ] Full types/lint/build/catalog/audit and production artifact gates.
- [ ] Real candidate gateway on copied state, explicit free-only chat/stream/tools/client matrix.
- [ ] Same-PID activation and controlled invalid-key/429/503/reset recovery.
- [ ] Paced sustained soak with completion, latency, retry, cost and resource receipts.
- [ ] Isolated install/restart/database recovery/rollback/exposure verification.
- [ ] Independent exact-source final review with zero blocking findings.
- [ ] Qualified commit/detect-changes and separate remote-CI/publication/deployment receipts.
