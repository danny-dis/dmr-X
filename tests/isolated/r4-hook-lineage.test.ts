import { expect, test } from 'bun:test';
import type { StreamChunk } from '@dmr-x/core';
import { ownedGeneric, toolCall, usage } from './fixtures/r4-hook-http.ts';
import { extensionCases } from './fixtures/r4-hook-request.ts';

const selected = extensionCases.find(item => item.name === process.env.DMRX_R4_EXTENSION_CASE);
if (!selected) throw new Error('Set exactly one DMRX_R4_EXTENSION_CASE; fresh Bun process per case');

// Observe a real finite EOF disposal before cancelling the independently-owned
// hook. The timeout is only a failure fuse, never an abort/release/order trigger.
async function observeInternalDisposal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = resolve;
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) resolve();
      timer = setTimeout(() => reject(new Error('R4 finite EOF disposal not observed')), 5000);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

test(`R4 extended hook lineage: ${selected.name}`, async () => {
  const fixture = await ownedGeneric(`r4x-${selected.name}`, selected.finite);
  let primary: unknown;
  let hasPrimary = false;
  let cleanupFailure: unknown;
  let hasCleanupFailure = false;
  try {
    const first = await fixture.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: 'token', data: { content: 'first' } });
    const atFirst = fixture.stats();
    // All negatives must reach actual semantic output and prove isolation,
    // one HTTP/enqueue/hook/selection, live caller and future real default first.
    expect(atFirst.requests).toBe(1);
    expect(atFirst.enqueues).toBe(1);
    expect(atFirst.hookCalls).toBe(1);
    expect(atFirst.selectionCount).toBe(1);
    expect(atFirst.sentSignals).toHaveLength(1);
    expect(atFirst.violations).toEqual([]);
    expect(fixture.caller.signal.aborted).toBe(false);
    expect(fixture.hookController.signal.aborted).toBe(false);
    expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
    const deadline = atFirst.callerBudget?.deadline;
    expect(typeof deadline).toBe('number');
    expect(deadline!).toBeGreaterThan(Date.now());
    expect(deadline!).toBeLessThanOrEqual(Date.now() + 120000);
    const sent = atFirst.sentSignals[0]!;
    if (selected.finite) {
      await observeInternalDisposal(sent);
      expect(sent.aborted).toBe(true);
    }
    const beforeHookAbort = {
      sentAborted: sent.aborted,
      inputAborted: atFirst.hookInputSignal?.aborted,
      finalHookAborted: atFirst.hookRequestSignal?.aborted,
    };
    expect(fixture.caller.signal.aborted).toBe(false);
    expect(fixture.hookController.signal.aborted).toBe(false);
    expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
    expect(deadline!).toBeGreaterThan(Date.now());
    if (selected.negative) {
      fixture.hookController.abort(new DOMException('owned extended hook cancellation', 'AbortError'));
      expect(fixture.hookController.signal.aborted).toBe(true);
      expect(atFirst.hookRequestSignal?.aborted).toBe(true);
      expect(sent.aborted).toBe(true);
      expect(fixture.caller.signal.aborted).toBe(false);
      expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
    }
    const remaining: StreamChunk[] = [];
    let failure: unknown;
    let doneObservedWithInternalAbort = false;
    try {
      for (;;) {
        const next = await fixture.next();
        if (next.done) break;
        remaining.push(next.value);
        if (next.value.type === 'done') doneObservedWithInternalAbort = sent.aborted;
      }
    } catch (error) { failure = error; }
    const after = fixture.stats();
    const evidence = fixture.getCredentialPoolFailure(failure);
    console.log('R4_EXTENSION_OBSERVATION', JSON.stringify({ case: selected.name,
      mode: selected.mode, finite: selected.finite, negative: selected.negative,
      beforeHookAbort, remainingTypes: remaining.map(chunk => chunk.type),
      failureStatus: failure instanceof fixture.ProviderError ? failure.statusCode : null,
      poolEvidence: evidence ?? null, requests: after.requests, selections: after.selectionCount,
      callerAborted: fixture.caller.signal.aborted, hookAborted: fixture.hookController.signal.aborted,
      doneObservedWithInternalAbort }));
    expect(after.requests).toBe(1);
    expect(after.enqueues).toBe(1);
    expect(after.hookCalls).toBe(1);
    expect(after.selectionCount).toBe(1);
    expect(after.sentSignals).toHaveLength(1);
    expect(after.violations).toEqual([]);
    expect(fixture.caller.signal.aborted).toBe(false);
    expect(atFirst.callerBudget?.signal?.aborted).toBe(false);
    expect(deadline!).toBeGreaterThan(Date.now());
    if (selected.negative) {
      // Intended behavioral RED, not import/setup/EOF-fuse failure.
      expect(remaining).toEqual([]);
      expect(failure).toBeInstanceOf(fixture.ProviderError);
      expect(failure).toMatchObject({ code: 'PROVIDER_ERROR', statusCode: 504, providerId: fixture.providerId });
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
      expect(fixture.hookController.signal.aborted).toBe(false);
      expect(doneObservedWithInternalAbort).toBe(true);
      fixture.hookController.abort();
      expect((await fixture.next()).done).toBe(true);
    }
  } catch (error) { primary = error; hasPrimary = true; }
  finally {
    try { await fixture.close(); }
    catch (error) { cleanupFailure = error; hasCleanupFailure = true; }
  }
  if (hasCleanupFailure) {
    console.error('R4_EXTENSION_CLEANUP_FAILED');
    if (hasPrimary) throw new AggregateError([primary, cleanupFailure], 'R4 assertion and cleanup both failed');
    throw cleanupFailure;
  }
  console.info('R4_EXTENSION_CLEANUP_COMPLETE', JSON.stringify({ case: selected.name, cleanupComplete: true }));
  if (hasPrimary) throw primary;
  console.log('R4_EXTENSION_COMPLETE', JSON.stringify({ case: selected.name,
    tests: 1, ownedHttpOnly: true, cleanupComplete: true, nativeAcceptanceTimeoutMs: 30000 }));
}, 30000);
