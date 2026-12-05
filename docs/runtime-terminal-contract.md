# Agent terminal and job acceptance contract

## Execution interruption

A pending tool call is not an executed tool, whether execution stops or pauses for approval. The runtime retains actual provider steps, earlier prose and completed tool results as evidence. The hard-turn/configured-stop and cost-limit rejection paths pair rejected pending calls in the durable transcript with explicit `executed:false` tool messages; this does not certify every timeout path. A runtime-owned interruption receipt is not a model answer or successful completion. No extra post-cap model call can certify work that never ran.

Approval pauses are different from terminal rejection: allowed calls remain in `pendingToolCalls` with status `awaiting_approval` and no execution results, ready for a later approved resume. They are not represented as completed or terminally rejected. Calls blocked by the tool allowlist receive explicit rejection messages separately.

The historical fleet design requested an additional tools-withheld summary after the cap. That behavior was intentionally superseded by the safety change in commit `5aad91f96c61772faf549b8a6101b2daaa91905a`. Archived measurements describe the earlier design, not a current promise.

## In-budget recovery and accounting

The existing no-tool empty-visible-reply recovery can request a tools-withheld answer when otherwise eligible. A valid positive test reserves sufficient admitted turn headroom for every actual call and checks the resulting answer against actual completed tool evidence. All dispatched provider responses, including empty text, contribute their actual token and cost usage; a dispatched settlement failure must propagate. The accounting checkpoint `5d3786726c3b4fd3b973d905b94e86f7c7d1f3b8` remains relevant to actual usage and settlement, not permission to dispatch after a hard stop. Trusted accounting and free-only constraints must be preserved for each dispatched request.

Current recovery code has a separately identified headroom limitation, and auxiliary planning and compaction bounds need further review. A placeholder after an empty or failed recovery must not be treated as a useful successful completion. This document is not a claim that all auxiliary-budget or completion-truth gaps are fixed.

## Task execution versus delivery

A scheduler reporting `complete` means its tasks finished; it does not prove semantic acceptance or delivery. Jobs with semantic acceptance criteria remain durably `verifying` with criteria `unverified` and `passed:false` until the existing `deliverJob` boundary receives exact criterion coverage and nonempty evidence and confirms structural completion. Delivery and its decision record must be read back from the job store. The boundary validates the evidence shape, not its independent truth: synthetic test evidence proves only the controlled fixture, not a real provider or external result. Failed tasks remain subject to escalation rather than automatic delivery.
