import assert from 'node:assert/strict';
import { test } from 'bun:test';
import type { StreamChunk } from '@dmr-x/core';
import { cases, openFixture, bounded, gate, observedAbort, settle, tool, usage } from './fixtures/integration-http.ts';

const selected = cases.find(name => name === process.env.DMRX_R4I_CASE);
if (!selected) throw new Error('exact DMRX_R4I_CASE required: use one fresh-process lane per case');
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function field(chunk: StreamChunk | undefined, name: string): unknown {
  const value = chunk?.data;
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return Reflect.get(value, name);
}
function healthy(chunks: StreamChunk[]) {
  assert.deepEqual(chunks.map(chunk => chunk.type), ['token', 'token', 'token', 'done']);
  assert.equal(field(chunks[0], 'content'), 'first');
  assert.equal(field(chunks[1], 'content'), 'buffered');
  assert.deepEqual(field(chunks[2], 'tool_calls'), [tool]);
  assert.deepEqual(field(chunks[3], 'usage'), usage);
  assert.equal(field(chunks[3], 'finishReason'), 'tool_calls');
  assert.equal(field(chunks[3], 'requestId'), 'owned-r4i-response');
  assert.equal(field(chunks[3], 'modelId'), 'owned-r4i-model');
}
function resourceSnapshot() {
  // Diagnostics, NOT a memory-growth/timer-leak assertion or universal drain.
  return { memory: process.memoryUsage(), resources: typeof process.getActiveResourcesInfo === 'function'
    ? process.getActiveResourcesInfo().sort() : null };
}

test(`R4 supplemental integration/resource: ${selected}`, async () => {
  const f = await openFixture(selected);
  let primary: unknown;
  let hasPrimary = false;
  let cleanup: unknown;
  let hasCleanup = false;
  try {
    if (selected === 'retry-fresh-hook') {
      let saw503 = 0;
      const errorHook: Parameters<typeof f.hooks.registerAfterError>[0] = (_ctx, response, error) => {
        assert(error instanceof f.HttpError); assert.equal(error.statusCode, 503);
        saw503++; return { response, error };
      };
      f.hooks.registerAfterError(errorHook);
      f.removeHooks.push(() => f.hooks.removeAfterError(errorHook));
      f.before = async (input, index) => {
        if (index === 1) {
          // Real retry entry is the failure/disposal barrier, not a sleep.
          assert.equal(saw503, 1);
          await observedAbort(f.sentSignals[0]!);
          assert.equal(f.hookOwners[0]!.signal.aborted, false);
          assert.equal(f.inputSignals[0]!.aborted, false);
          f.hookOwners[0]!.abort();
          assert.equal(f.caller.signal.aborted, false);
          assert.equal(input.signal.aborted, false);
          assert.equal(f.hookOwners[1]!.signal.aborted, false);
          assert.equal(f.budgets[0], f.budgets[1]);
          assert.equal(f.budgetSnapshots[1]!.deadline, f.budgetSnapshots[0]!.deadline);
          assert.equal(f.budgetSnapshots[1]!.signal, f.budgetSnapshots[0]!.signal);
        }
        return new Request(input, { signal: f.hookOwners[index]!.signal });
      };
      const start = Date.now();
      const stream = f.stream({ signal: f.caller.signal, timeoutMs: 5000 });
      const result = await settle(stream);
      assert.equal(result.failure, undefined); healthy(result.chunks);
      const stats = f.stats();
      assert.equal(stats.dispatches, 2); assert.equal(stats.requests, 2);
      assert.equal(stats.hookCalls, 2); assert.equal(stats.selections, 1);
      assert.deepEqual(stats.credentialOrdinals, [0, 0]);
      assert.equal(saw503, 1);
      assert(f.budgetSnapshots[0]!.deadline! >= start + 5000);
      assert.equal(f.budgets[0]!.deadline, f.budgetSnapshots[0]!.deadline);
      assert(f.budgets[0]!.deadline! > Date.now());
      assert.equal(f.budgets[0]!.signal!.aborted, false);
      assert.equal(f.hookOwners[1]!.signal.aborted, false);
      // Retry-After:0 does not bypass the real 800ms minimum + jitter policy.
    } else if (selected === 'async-caller-default' || selected === 'async-explicit-deadline') {
      const entered = gate(); const release = gate(); const hookDone = gate();
      f.releases.add(release.release);
      let enteredAt = 0;
      f.before = async (input, index) => {
        enteredAt = Date.now(); entered.release();
        try { await release.promise; return new Request(input, { signal: f.hookOwners[index]!.signal }); }
        finally { hookDone.release(); }
      };
      const start = Date.now();
      const explicit = selected === 'async-explicit-deadline';
      const stream = f.stream(explicit ? { signal: f.caller.signal, timeoutMs: 250 } : { signal: f.caller.signal });
      // Observe rejection immediately; no abandoned rejecting read promise.
      const outcome = stream.next().then(value => ({ value, failure: undefined as unknown }),
        (failure: unknown) => ({ value: undefined, failure }));
      await bounded(entered.promise, 'pending hook entry');
      assert.equal(f.stats().dispatches, 0); assert.equal(f.stats().requests, 0);
      assert.equal(f.caller.signal.aborted, false);
      assert.equal(f.inputSignals[0]!.aborted, false);
      const snapshot = f.budgetSnapshots[0]!;
      const duration = explicit ? 250 : 120000;
      assert(snapshot.deadline! >= start + duration);
      assert(snapshot.deadline! <= enteredAt + duration);
      assert.equal(snapshot.signal!.aborted, false);
      if (explicit) await observedAbort(f.inputSignals[0]!); // Actual short deadline, not a clock replacement.
      else f.caller.abort(new DOMException('owned async caller abort', 'AbortError'));
      const result = await bounded(outcome, 'operation rejection with hook pending');
      assert(result.failure instanceof f.ProviderError);
      assert.equal(result.failure.statusCode, 504);
      assert.equal(f.inputSignals[0]!.aborted, true);
      assert.equal(f.hookOwners[0]!.signal.aborted, false);
      assert.equal(f.caller.signal.aborted, !explicit);
      assert.equal(snapshot.signal!.aborted, true);
      if (!explicit) assert(snapshot.deadline! > Date.now());
      assert.equal(f.stats().dispatches, 0);
      release.release(); await bounded(hookDone.promise, 'hook drain');
      await outcome; await turn(); await turn();
      // Only owned pending hook + operation are drained; not universal quiescence.
      assert.equal(f.stats().dispatches, 0); assert.equal(f.stats().requests, 0);
      assert.equal(f.stats().hookCalls, 1); assert.equal(f.stats().selections, 1);
      assert.equal(f.stats().pending, 0);
      assert.equal(f.budgets[0]!.deadline, snapshot.deadline);
      console.info('R4I_ASYNC_OBSERVATION', JSON.stringify({ case: selected, durationMs: duration,
        defaultExpiryWaited: false, hookDrained: true, operationDrained: true, dispatches: f.stats().dispatches }));
    } else if (selected !== 'bounded-resources') {
      const errorPath = selected.startsWith('error-');
      const independent = selected.includes('independent');
      f.configure({ status: errorPath ? 403 : 200, finite: true });
      let afterCalls = 0;
      let typedStatus: number | undefined;
      const transform = async (response: Response): Promise<Response> => {
        afterCalls++;
        if (independent) {
          // Explicitly retire the original input; successor owns independent bytes.
          await response.body!.cancel('owned independent replacement');
          return f.successor();
        }
        // Real response-derived stream (no mirrored parser or algorithm).
        return new Response(response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>()), {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      };
      if (errorPath) {
        const hook: Parameters<typeof f.hooks.registerAfterError>[0] = async (_ctx, response, error) => {
          assert(error instanceof f.HttpError); assert.equal(error.statusCode, 403);
          typedStatus = error.statusCode; assert(response);
          return { response: await transform(response), error };
        };
        f.hooks.registerAfterError(hook); f.removeHooks.push(() => f.hooks.removeAfterError(hook));
      } else {
        const hook: Parameters<typeof f.hooks.registerAfterSuccess>[0] = (_ctx, response) => transform(response);
        f.hooks.registerAfterSuccess(hook); f.removeHooks.push(() => f.hooks.removeAfterSuccess(hook));
      }
      for (const cancel of [false, true]) {
        const index = cancel ? 1 : 0;
        const stream = f.stream();
        const first = await bounded(stream.next(), 'first successor output');
        assert.equal(first.done, false); assert.equal(first.value?.type, 'token');
        assert.equal(field(first.value, 'content'), 'first');
        assert.equal(f.inputSignals[index]!.aborted, false);
        assert.equal(f.caller.signal.aborted, false);
        assert.equal(f.hookOwners[index]!.signal.aborted, false);
        if (cancel) f.hookOwners[index]!.abort();
        const result = await settle(stream);
        if (cancel) {
          assert.deepEqual(result.chunks, []);
          assert(result.failure instanceof f.ProviderError);
          assert.equal(result.failure.statusCode, 504);
          const evidence = f.getCredentialPoolFailure(result.failure);
          assert.deepEqual(evidence, { poolSize: 2, attemptedKeys: 1, statuses: [504], allKeysAttempted: false });
          assert(Object.isFrozen(evidence)); assert(Object.isFrozen(evidence!.statuses));
        } else {
          assert.equal(result.failure, undefined); healthy([first.value!, ...result.chunks]);
          await observedAbort(f.sentSignals[index]!);
          assert.equal(f.inputSignals[index]!.aborted, false);
          assert.equal(f.hookOwners[index]!.signal.aborted, false);
        }
        if (independent) assert.equal(f.stats().successorCancels, index + 1);
        assert.equal(afterCalls, index + 1); assert.equal(typedStatus, errorPath ? 403 : undefined);
        assert.equal(f.stats().dispatches, index + 1); assert.equal(f.stats().requests, index + 1);
        assert.equal(f.stats().selections, index + 1); assert.equal(f.stats().hookCalls, index + 1);
        assert.equal(f.caller.signal.aborted, false);
        assert(f.budgets[index]!.deadline! > Date.now());
        assert.equal(f.budgets[index]!.signal!.aborted, false);
      }
    } else {
      const beforeWarmup = resourceSnapshot();
      const samples: Array<{ iteration: number; mode: string; snapshot: ReturnType<typeof resourceSnapshot> }> = [];
      for (let iteration = 0; iteration < 12; iteration++) {
        const mode = ['finite', 'return', 'hook-cancel'][iteration % 3]!;
        f.configure({ finite: mode === 'finite' });
        const stream = f.stream({ signal: f.caller.signal, timeoutMs: 3000 });
        const first = await bounded(stream.next(), 'resource first');
        assert.equal(first.done, false); assert.equal(field(first.value, 'content'), 'first');
        if (mode === 'finite') {
          const result = await settle(stream); assert.equal(result.failure, undefined);
          healthy([first.value!, ...result.chunks]);
        } else if (mode === 'return') {
          const returned = await bounded(stream.return(), 'consumer return'); assert.equal(returned.done, true);
          assert.equal((await bounded(stream.next(), 'post-return next')).done, true);
        } else {
          f.hookOwners[iteration]!.abort();
          const result = await settle(stream); assert.deepEqual(result.chunks, []);
          assert(result.failure instanceof f.ProviderError); assert.equal(result.failure.statusCode, 504);
          const evidence = f.getCredentialPoolFailure(result.failure);
          assert.deepEqual(evidence, { poolSize: 2, attemptedKeys: 1, statuses: [504], allKeysAttempted: false });
          assert(Object.isFrozen(evidence)); assert(Object.isFrozen(evidence!.statuses));
        }
        await f.closed(iteration); await observedAbort(f.sentSignals[iteration]!);
        assert.equal(f.inputSignals[iteration]!.aborted, false);
        assert.equal(f.caller.signal.aborted, false);
        assert.equal(f.stats().liveResponses, 0); assert.equal(f.stats().pending, 0);
        assert.equal(f.stats().dispatches, iteration + 1); assert.equal(f.stats().requests, iteration + 1);
        assert.equal(f.stats().selections, iteration + 1);
        if ([2, 5, 11].includes(iteration)) samples.push({ iteration, mode, snapshot: resourceSnapshot() });
      }
      console.info('R4I_RESOURCE_DIAGNOSTICS', JSON.stringify({ beforeWarmup, samples,
        repeats: 12, modes: ['finite', 'return', 'hook-cancel'], ownedLiveResponses: f.stats().liveResponses,
        pendingOwnedReads: f.stats().pending, memoryOrTimerLeakConclusion: 'not established', speedupClaim: false }));
    }
    assert.deepEqual(f.stats().violations, []);
    assert(f.stats().authorizations.every(Boolean));
  } catch (error) { primary = error; hasPrimary = true; }
  finally { try { await f.close(); } catch (error) { cleanup = error; hasCleanup = true; } }
  if (hasCleanup) {
    if (hasPrimary) throw new AggregateError([primary, cleanup], 'R4I assertion and cleanup failed');
    throw cleanup;
  }
  console.info('R4I_CASE_CLEANUP_COMPLETE', JSON.stringify({ case: selected, cleanupComplete: true }));
  if (hasPrimary) throw primary;
  console.info('R4I_CASE_COMPLETE', JSON.stringify({ case: selected, tests: 1, cleanupComplete: true,
    nativeAcceptanceTimeoutMs: 30000, ownedHttpOnly: true }));
}, 30000);
