import { expect, test } from 'bun:test';
import type { StreamChunk } from '@dmr-x/core';
import { ownedGeneric, toolCall, usage } from './fixtures/r4-hook-http.ts';

const names = ['hook-only', 'caller-only', 'healthy-open-done', 'healthy-finite-done-eof'] as const;
type Case = typeof names[number];
const selected = process.env.DMRX_R4_CASE as Case | undefined;
if (!selected || !names.includes(selected)) throw new Error('Set DMRX_R4_CASE to exactly one documented case; fresh Bun per case');

test(`R4 final beforeRequest signal ownership: ${selected}`, async () => {
  const negative = selected === 'hook-only' || selected === 'caller-only';
  const fixture = await ownedGeneric(selected, selected === 'healthy-finite-done-eof');
  let primary: unknown;
  let cleanupFailure: unknown;
  let hasPrimary = false;
  let hasCleanupFailure = false;
  try {
    const first = await fixture.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: 'token', data: { content: 'first' } });
    const atFirst = fixture.stats();
    expect(atFirst.requests).toBe(1);
    expect(atFirst.enqueues).toBe(1);
    expect(atFirst.hookCalls).toBe(1);
    expect(atFirst.sentSignals).toHaveLength(1);
    expect(atFirst.violations).toEqual([]);
    expect(fixture.caller.signal.aborted).toBe(false);
    expect(fixture.hookController.signal.aborted).toBe(false);
    expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
    const deadline = atFirst.callerBudget?.deadline;
    expect(typeof deadline).toBe('number');
    expect(deadline!).toBeGreaterThan(Date.now());
    // Verify the seeded real default, without a substituted Date/timer or
    // claiming that initial absence of options.timeoutMs means no budget.
    expect(deadline!).toBeLessThanOrEqual(Date.now() + 120000);

    if (selected === 'hook-only') {
      // The byte payload is already parsed/buffered. Abort ONLY this known
      // external controller after observing a semantic output, then resume.
      expect(atFirst.hookInputSignal?.aborted).toBe(false);
      fixture.hookController.abort(new DOMException('owned hook cancelled', 'AbortError'));
      expect(atFirst.hookRequestSignal?.aborted).toBe(true);
      expect(atFirst.sentSignals[0]!.aborted).toBe(true);
      expect(atFirst.hookInputSignal?.aborted).toBe(false);
      expect(fixture.caller.signal.aborted).toBe(false);
      expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
      expect(deadline!).toBeGreaterThan(Date.now());
    } else if (selected === 'caller-only') {
      fixture.caller.abort(new DOMException('owned caller cancelled', 'AbortError'));
      expect(fixture.hookController.signal.aborted).toBe(false);
      expect(atFirst.hookRequestSignal?.aborted).toBe(false);
      expect(atFirst.sentSignals[0]!.aborted).toBe(true);
      expect(atFirst.callerBudget?.signal?.aborted).toBe(true);
    }

    const remaining: StreamChunk[] = [];
    let failure: unknown;
    let doneObservedWithInternalAbort = false;
    try {
      for (;;) {
        const next = await fixture.next();
        if (next.done) break;
        remaining.push(next.value);
        if (next.value.type === 'done') {
          doneObservedWithInternalAbort = atFirst.sentSignals[0]!.aborted;
        }
      }
    } catch (error) { failure = error; }
    const after = fixture.stats();
    const evidence = fixture.getCredentialPoolFailure(failure);
    console.log('R4_HOOK_OBSERVATION', JSON.stringify({ case: selected,
      remainingTypes: remaining.map(chunk => chunk.type),
      failureStatus: failure instanceof fixture.ProviderError ? failure.statusCode : null,
      poolEvidence: evidence ?? null, requests: after.requests, selections: after.selectionCount,
      callerAborted: fixture.caller.signal.aborted,
      hookAborted: fixture.hookController.signal.aborted,
      doneObservedWithInternalAbort }));
    // Assert no replay/sibling work BEFORE the expected baseline leak assertion.
    expect(after.requests).toBe(1);
    expect(after.enqueues).toBe(1);
    expect(after.hookCalls).toBe(1);
    expect(after.sentSignals).toHaveLength(1);
    expect(after.selectionCount).toBe(1);
    expect(after.violations).toEqual([]);
    expect(deadline!).toBeGreaterThan(Date.now());
    if (negative) {
      if (selected === 'hook-only') {
        expect(fixture.caller.signal.aborted).toBe(false);
        expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
      } else expect(fixture.hookController.signal.aborted).toBe(false);
      // Intended current-baseline R4 RED: buffered token/tool/DONE must NOT
      // escape. A setup/import error or fuse is not this behavioral RED.
      expect(remaining).toEqual([]);
      expect(failure).toBeInstanceOf(fixture.ProviderError);
      expect(failure).toMatchObject({ code: 'PROVIDER_ERROR', statusCode: 504, providerId: fixture.providerId });
      // Existing exported evidence accessor, not invented metadata/duck typing.
      expect(evidence).toEqual({ poolSize: 2, attemptedKeys: 1, statuses: [504], allKeysAttempted: false });
      expect(Object.isFrozen(evidence)).toBe(true);
      expect(Object.isFrozen(evidence!.statuses)).toBe(true);
    } else {
      expect(failure).toBeUndefined();
      expect(evidence).toBeUndefined();
      expect(remaining.map(chunk => chunk.type)).toEqual(['token', 'token', 'done']);
      expect(remaining[0]).toMatchObject({ type: 'token', data: { content: 'buffered' } });
      expect(remaining[1]).toMatchObject({ type: 'token', data: { tool_calls: [toolCall] } });
      expect(remaining[2]).toMatchObject({ type: 'done', data: {
        requestId: 'owned-r4-response', modelId: 'owned-r4-model', finishReason: 'tool_calls', usage,
      } });
      expect(fixture.caller.signal.aborted).toBe(false);
      expect(fixture.hookController.signal.aborted).toBe(false);
      expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
      // DONE intentionally cancels transport; finite response also exercises
      // EOF disposal. A blanket final composed/internal-signal guard breaks
      // these successful terminal deliveries and must not be accepted.
      expect(doneObservedWithInternalAbort).toBe(true);
      fixture.hookController.abort(); // terminal already observed: stays complete
      expect((await fixture.next()).done).toBe(true);
    }
  } catch (error) { primary = error; hasPrimary = true; }
  finally {
    try { await fixture.close(); } catch (error) { cleanupFailure = error; hasCleanupFailure = true; }
  }
  if (hasCleanupFailure) {
    console.error('R4_HOOK_CLEANUP_FAILED');
    if (!hasPrimary) throw cleanupFailure;
  }
  if (hasPrimary) throw primary;
  // Parent must require this marker AND Bun's actual test/assertion footer.
  console.log('R4_HOOK_CASE_COMPLETE', JSON.stringify({ case: selected, tests: 1, ownedHttpOnly: true,
    cleanupComplete: true, nativeAcceptanceTimeoutMs: 30000, sourceBudgetUnchanged: true }));
}, 30000);
