# Agents Checklist

| ID | Task | Assigned To | Status | Notes |
|----|------|-------------|--------|-------|
| dmr-x-routing-p0-2026-09-20 | Fix safe P0 routing/candidate-selection faults from live baseline | Jack | 🔄 In Progress | Excludes invalid candidate modalities and improves fallback safety; provider-key policy pending new keys |

| dmrx-three-pillars-wave2 | Implement production gateway/free reliability, runtime execution/sharing, MCP/A2A security/protocols | Jack/Astra + Sol implementation, Luna review | 🔄 In Progress | Ownership/seams: docs/plans/2026-09-28-three-pillars-execution.md; daily listeners unchanged until staging approval |
| dmrx-production-2026-09-28 | Production audit, company gateway onboarding, runtime, MCP/A2A, free-tier verification and minimal fixes | Jack/Astra (Sol workers, Luna review) | ✅ Audit/first fixes complete; release HOLD | 1737 unit tests passed; 18 isolated HTTP checks passed; free live 16/18. Daily listener unchanged. Gate: reports/production-2026-09-28-gate.md |

---

| dmrx-six-client-proxy-2026-10-07 | Implement Responses, Gemini/Cloud Code compatibility, six-client setup/restore and real-client verification | Jack + free OpenCode workers | 🔄 In Progress | Isolated worktrees; no push or public exposure; protocol tests are not client E2E proof |

| dmrx-consumer-readiness-2026-10-11 | Evidence-based enterprise runtime, consumer UX, gateway/free-tier hardening and live release verification | Jack + Luna workers | 🔄 In Progress | Existing in-progress changes preserved. Isolated snapshots/worktrees; no push, public exposure, daily restart or paid-service activation. Gates/evidence under reports/consumer-readiness-* |
| luna-session-sharing-lifecycle-2026-10-11 | Close session-sharing generation-reuse leak in isolated prototype | Luna | 🔄 In Progress | Scope: session-sharing service + lifecycle tests; no customer-data deletion, production claims, or edits to parent tree. Impact required before symbol edits. |

## Status Legend
- ☐ Pending
- 🔄 In Progress
- ✅ Completed
- ⛔ Blocked

## Rules
1. Tag all work with your profile name
2. Check this file BEFORE starting any new task
3. Add unlisted tasks to this file BEFORE beginning work
4. Mark task as 🔄 In Progress BEFORE starting work
5. Mark task as ✅ Completed ONLY when verified done
6. First agent to mark 🔄 wins the task — do not touch another's in-progress task
7. Report status to keep the checklist current
