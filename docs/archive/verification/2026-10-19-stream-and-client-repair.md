# Streaming and Claude client repair verification

## Completed scope

- Preserve upstream stream finish reasons, reject premature EOF, surface provider errors after partial output, and cache only complete `stop` responses.
- Propagate caller cancellation through pending provider reads and retain the first abort cause when accounting cleanup crosses a deadline.
- Require Bun 1.4.3 consistently in the package manager, CI, release workflows and Docker.
- Configure Claude through documented `env` settings; record a narrow restoration receipt, retain the first baseline, restore only owned values, and preserve later user edits.
- Refuse endpoint changes that retain a prior bearer token. Report partial setup/teardown failures with nonzero status rather than announcing success.
- Preserve single-line shell values and TOML strings literally, reject shell-profile CR/LF values before any backup/write, and require successful settings backups.

## Verification performed

- Exact staged-source export: 15 native stream/runtime tests and 72 client tests passed, including the final newline regressions. Strict scoped client typing and zero-warning lint of the production/new-regression scope passed. The unchanged prior shell-security test retains the two warnings described below. The export reused the existing installed dependencies and copied workspace `dist` artifacts; this is not a clean-install or full-build certificate.
- Broader working-tree verification: root compiler returned zero diagnostics, strict scoped client typing passed, zero-warning scoped lint passed, and 53 related chat/Responses/Godmode assertions passed. These working-tree checks also included uncommitted work outside this slice.
- Real loopback setup/off command probes passed in a disposable home; real user client configuration was not modified.
- Live PM2 gateway and gateway-owned MCP returned HTTP 200 after an authorized start. Fresh free-filtered non-streaming and streaming requests both returned exactly `DMRX_STATUS_OK`. MCP A2A discovery responded. This is bounded live inference evidence, not a six-client acceptance suite or load/SLA certificate.
- Pre-commit changed-symbol analysis returned medium risk across the two expected chat execution flows. The graph is stale; complete fresh-graph certification remains open.
- Credential scanning found only a known deterministic fake test fixture; no live credential was staged.

## Preservation and limits

During resumed closeout, the shared Git index was found zero-filled. With explicit approval, the corrupt bytes were backed up and staging reconstructed from the saved tree plus the verified streaming commit. The complete cached binary diff matched the five preserved research-document additions; working files and stashes were retained. Recovery evidence is `docs/archive/reports/charlie-readiness-20261019/index-recovery/receipt.json`.

The newline regression first failed all 14 cases, then all 72 client assertions passed in the working tree. A bounded independent security review approved the guard and its regression coverage. Final exported-source checks are recorded separately under `docs/archive/reports/charlie-readiness-20261019/resumed-final-v2/`; reused dependencies/build output are not a clean-install certificate. The earlier complete client lint invocation found two console warnings in the unchanged shell-security test plus one in the new regression. The new warning was repaired without changing assertions; the prior two warnings remain disclosed, outside the zero-warning production/new-regression lint scope.

The input guard prevents new multiline shell assignments; it does not parse or migrate historical multiline profiles. Gemini MCP settings may still be written when the separate shell-profile target refuses a value. No real user client settings were changed by the disposable-home tests.

Unrelated staged research documents, other dirty source changes, raw reports, provider configuration and client settings are intentionally excluded from these commits. The root manifest/lock include only the runtime requirement and direct Fastify test dependency for this slice; other dependency work remains outside the commit.

Windows DACL enforcement, cross-process/multi-file atomicity, complete repository CI/UI/E2E/build/release, six actual coding-client workflows, managed-company isolation, accounting certification and recovery/rollback remain open. No push or release is authorized by the local commit request.

Detailed local evidence is retained under `docs/archive/reports/charlie-readiness-20261019/` (not included wholesale in Git).
