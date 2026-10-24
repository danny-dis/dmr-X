import assert from 'node:assert/strict';
import { test } from 'bun:test';
import type { StreamChunk } from '@dmr-x/core';
import { cases, openUnretained, bounded, settle, tool, usage } from './fixtures/unretained-http.ts';

const selected = cases.find(name => name === process.env.DMRX_R4U_CASE);
if (!selected) throw new Error('exact DMRX_R4U_CASE required; one fresh Bun process per case');
function field(chunk: StreamChunk | undefined, name: string): unknown {
  const data = chunk?.data;
  assert(data !== null && typeof data === 'object' && !Array.isArray(data));
  return Reflect.get(data, name);
}
function healthy(chunks: StreamChunk[]) {
  assert.deepEqual(chunks.map(chunk => chunk.type), ['token', 'token', 'token', 'done']);
  assert.equal(field(chunks[0], 'content'), 'first');
  assert.equal(field(chunks[1], 'content'), 'buffered');
  assert.deepEqual(field(chunks[2], 'tool_calls'), [tool]);
  assert.deepEqual(field(chunks[3], 'usage'), usage);
  assert.equal(field(chunks[3], 'finishReason'), 'tool_calls');
  assert.equal(field(chunks[3], 'requestId'), 'owned-r4u-response');
  assert.equal(field(chunks[3], 'modelId'), 'owned-r4u-model');
}
type Fixture = Awaited<ReturnType<typeof openUnretained>>;
type Stream = ReturnType<Fixture['start']>;
function budgetVisible(stream: Stream) {
  const r = stream.record;
  assert(r.snapshot && r.rootBudget && r.firstHookAt !== undefined);
  assert.equal(r.rootBudget.deadline, r.snapshot.deadline);
  assert.equal(r.rootBudget.signal, r.snapshot.signal);
  assert.equal(r.snapshot.signal?.aborted, false);
  assert.equal(r.caller.signal.aborted, false); assert.equal(r.owner.signal.aborted, false);
  assert(r.snapshot.deadline! >= r.startedAt + r.durationMs);
  assert(r.snapshot.deadline! <= r.firstHookAt + r.durationMs);
  assert(r.snapshot.deadline! > Date.now());
  assert.deepEqual(r.inputAbortedAtHooks, Array(r.hooks).fill(false));
}
function exactCounts(f: Fixture, total: number, multi: boolean) {
  const stats = f.stats();
  assert.equal(stats.dispatches, total); assert.equal(stats.requests, total);
  assert.equal(stats.selections, total); assert.deepEqual(stats.poolSizes, [2]);
  assert.equal(stats.hookCalls, total * (multi ? 3 : 1));
  assert.deepEqual(stats.credentialOrdinals, Array.from({ length: total }, (_, i) => i % 2));
  assert.equal(stats.pending, 0); assert.deepEqual(stats.violations, []);
}
function typedPartialFailure(f: Fixture, result: Awaited<ReturnType<typeof settle>>) {
  assert.deepEqual(result.chunks, [], 'no buffered text/tool/DONE after cancellation');
  assert(result.failure instanceof f.ProviderError);
  assert.equal(result.failure.code, 'PROVIDER_ERROR');
  assert.equal(result.failure.providerId, f.providerId); assert.equal(result.failure.statusCode, 504);
  const evidence = f.getCredentialPoolFailure(result.failure);
  assert.deepEqual(evidence, { poolSize: 2, attemptedKeys: 1, statuses: [504], allKeysAttempted: false });
  assert(Object.isFrozen(evidence)); assert(Object.isFrozen(evidence!.statuses));
}
async function first(stream: Stream) {
  const value = await bounded(stream.next(), 'first actual semantic output');
  assert.equal(value.done, false); assert.equal(value.value?.type, 'token');
  assert.equal(field(value.value, 'content'), 'first');
  return value.value!;
}
async function disposed(stream: Stream) {
  await bounded(stream.record.physicalDisposal.promise, 'actual sent-signal physical disposal');
  await bounded(stream.record.httpClosed.promise, 'owned HTTP response close');
  assert.equal(stream.record.disposalCount, 1);
  assert.equal(stream.record.httpRequests, 1);
}

test(`R4 Bun unretained hook lifetime: ${selected}`, async () => {
  let f: Fixture | undefined;
  let primary: unknown; let hasPrimary = false;
  let cleanup: unknown; let hasCleanup = false;
  const multi = selected === 'healthy-mixed-open' || selected === 'cancel-mixed-multi-hook-finite';
  try {
    f = await openUnretained(selected);
    const finite = selected !== 'healthy-mixed-open';
    const stream = f.start({ finite });
    const firstChunk = await first(stream);
    budgetVisible(stream); exactCounts(f, 1, multi);
    if (finite) {
      // BOTH observable semantic output and actual finite-EOF physical disposal
      // precede the later owner abort. No sleeps, weak polling, forced GC, final
      // Request reference, final/input/sent signal getters, or private-map probe.
      await disposed(stream);
      budgetVisible(stream);
    }
    if (selected.startsWith('cancel-')) {
      assert.equal(stream.record.caller.signal.aborted, false);
      stream.record.owner.abort(new DOMException('owned unretained hook abort', 'AbortError'));
      assert.equal(stream.record.owner.signal.aborted, true);
      assert.equal(stream.record.caller.signal.aborted, false);
      assert.equal(stream.record.snapshot!.signal!.aborted, false);
      const result = await settle(stream);
      console.info('R4U_CANCEL_OBSERVATION', JSON.stringify({ case: selected,
        remainingTypes: result.chunks.map(chunk => chunk.type),
        status: result.failure instanceof f.ProviderError ? result.failure.statusCode : null,
        physicalDisposalCount: stream.record.disposalCount,
        hookOwnerAborted: stream.record.owner.signal.aborted,
        callerAborted: stream.record.caller.signal.aborted }));
      typedPartialFailure(f, result);
      assert.equal(stream.record.rootBudget!.deadline, stream.record.snapshot!.deadline);
      assert(stream.record.snapshot!.deadline! > Date.now());
      assert.equal(stream.record.rootBudget!.signal!.aborted, false);
      exactCounts(f, 1, multi); // no retry, no sibling key, no post-output replay
    } else {
      const result = await settle(stream);
      assert.equal(result.failure, undefined); healthy([firstChunk, ...result.chunks]);
      assert.equal(f.getCredentialPoolFailure(result.failure), undefined);
      await disposed(stream); budgetVisible(stream);
      assert.equal(f.stats().liveResponses, 0); exactCounts(f, 1, multi);
      // Terminal success must survive intentional transport disposal. Later
      // independent abort must not manufacture a second completion or replay.
      stream.record.owner.abort();
      assert.equal((await bounded(stream.next(), 'healthy post-terminal next')).done, true);
      exactCounts(f, 1, multi);
    }
    if (selected === 'healthy-mixed-open') {
      // Positive scope: ordinary caller cancellation with real default120000,
      // then the actual existing 250ms absolute deadline. No replacement clock,
      // timer advancement, private method override or synthetic budget.
      const callerStream = f.start({ finite: false, prefixOnly: true });
      await first(callerStream); budgetVisible(callerStream); exactCounts(f, 2, multi);
      assert.equal(callerStream.record.disposalCount, 0);
      callerStream.record.caller.abort(new DOMException('owned ordinary caller abort', 'AbortError'));
      typedPartialFailure(f, await settle(callerStream));
      await disposed(callerStream);
      assert.equal(callerStream.record.owner.signal.aborted, false);
      assert.equal(callerStream.record.snapshot!.signal!.aborted, true);
      assert.equal(callerStream.record.rootBudget!.deadline, callerStream.record.snapshot!.deadline);
      assert(callerStream.record.snapshot!.deadline! > Date.now());
      exactCounts(f, 2, multi);
      const deadlineStream = f.start({ finite: false, prefixOnly: true, timeoutMs: 250 });
      await first(deadlineStream); budgetVisible(deadlineStream); exactCounts(f, 3, multi);
      // The next actual read blocks until production's real deadline expires.
      typedPartialFailure(f, await settle(deadlineStream));
      await disposed(deadlineStream);
      assert.equal(deadlineStream.record.caller.signal.aborted, false);
      assert.equal(deadlineStream.record.owner.signal.aborted, false);
      assert.equal(deadlineStream.record.rootBudget!.deadline, deadlineStream.record.snapshot!.deadline);
      assert(Date.now() >= deadlineStream.record.snapshot!.deadline!);
      exactCounts(f, 3, multi); assert.equal(f.stats().liveResponses, 0);
    }
  } catch (error) { primary = error; hasPrimary = true; }
  finally {
    if (f) try { await f.close(); } catch (error) { cleanup = error; hasCleanup = true; }
  }
  if (hasCleanup) {
    console.error('R4U_CASE_CLEANUP_FAILED', JSON.stringify({ case: selected }));
    if (hasPrimary) throw new AggregateError([primary, cleanup], 'R4U assertion and cleanup failed');
    throw cleanup;
  }
  // No acceptance marker on setup failure; setup owns its own cleanup receipt.
  if (!f) throw primary;
  console.info('R4U_CASE_CLEANUP_COMPLETE', JSON.stringify({ case: selected, cleanupComplete: true }));
  if (hasPrimary) throw primary;
  console.info('R4U_CASE_COMPLETE', JSON.stringify({ case: selected, tests: 1,
    operations: selected === 'healthy-mixed-open' ? 3 : 1, cleanupComplete: true,
    ownedHttpOnly: true, nativeAcceptanceTimeoutMs: 30000 }));
}, 30000);
