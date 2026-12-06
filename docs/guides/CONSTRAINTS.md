# Reliability release gates

This file is an acceptance contract, not a claim that the gates pass. Checklist: docs/archive/plans/release-readiness-2026-11/todo.md; execution plan: docs/archive/plans/release-readiness-2026-11/plan.md.

- No new test skips/deletions, weakened assertions, type/lint/security suppressions, higher acceptance timeouts or lowered performance targets to manufacture a pass.
- No credentials, private database/recovery artifacts or unredacted provider payloads in source or published evidence.
- GitNexus upstream impact before symbol edits; warn HIGH/CRITICAL. Unindexed means unknown. detect-changes before commits.
- Preserve original source/index/refs/stashes and existing features. Isolated candidate/dependencies/data; only terminate owned processes.
- Free-only policy must survive every selection/retry/fallback. Unknown price is not zero. Respect provider/account/project quotas and entitlement restrictions; never bypass them or silently charge paid inference.
- Useful successful completions, not HTTP200 or health, measure inference reliability. SSE error/empty response/missing terminal/truncation is not success. Never replay after output or tool side effects.
- Bounded attempts/overall deadlines, cancellation closes owned transport, Retry-After respected, truthful key-local versus shared-account failure scope, same-PID activation and automatic recovery all require fixture and live evidence.
- Unit/native/MCP/UI: zero failures and clean actual child exit. Reconcile discovered files and executed/passed/failed/skipped counts; zero-executed is not green.
- Types: zero diagnostics in owning configs; UI uses tsconfig.app.json, not empty solution config. Lint: zero errors under existing rules, warnings reported. Dependency audit: no unresolved high/critical advisories, lower findings disclosed.
- Build: full workspace semantic compilation and actual production UI/artifact build from bound source. No substitution of a subset or reused build for clean-install acceptance.
- Auth/tenant isolation, exact-once quota/usage, cancellation/deadline, retries and stream failures must have passing adversarial tests plus independent exact-source review with zero blocking findings.
- Sustained free-only soak records every attempted/completed/failed request, served provider/model, bounded content samples, complete stream semantics, latency percentiles, resource trend and restarts. Retain total user-facing failures even when attributing upstream causes.
- Existing docs/architecture/SLO.md latency numbers remain targets pending measurement, not verified guarantees. Free upstream remains best effort; an overnight run cannot prove a 30-day availability SLA.
- Isolated install, database snapshot/integrity, restart/recovery, rollback and local exposure/auth are release gates. Merge, remote CI, publishing and local deployment are distinct verified states.

## Commands (pinned Bun1.4.3; isolated HOME/data/temp for tests)
- bun --no-env-file install --frozen-lockfile --ignore-scripts
- bun --no-env-file test --isolate --timeout=30000 tests/native (NODE_ENV=test)
- node node_modules/vitest/vitest.mjs run --config vitest.config.ts --project unit --maxWorkers 1 --retry 0 (repeat projects mcp, ui; JSON reports)
- node node_modules/typescript/bin/tsc --build <workspace>/tsconfig.json, dependency order
- node node_modules/typescript/bin/tsc --noEmit -p apps/ui/tsconfig.app.json
- node node_modules/eslint/bin/eslint.js .
- bun --no-env-file audit --audit-level=high
- bun --no-env-file scripts/generate-mcp-catalog.ts --check

No exceptions granted. Source research: Google SRE overload/cascading failures, official Gemini project-quota semantics, official Claude SSE/error contracts; full citations in docs/archive/plans/release-readiness-2026-11/plan.md and external research evidence.
