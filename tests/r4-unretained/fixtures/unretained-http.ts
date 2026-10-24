import assert from 'node:assert/strict';
import http from 'node:http';
import { mock } from 'bun:test';
import type { AsyncLocalStorage } from 'node:async_hooks';
import type { StreamChunk } from '@dmr-x/core';
import type { GenericOpenAIAdapter as Adapter } from '../../../services/adapters/src/generic-openai/generic-openai.adapter.ts';

// Install only at tests/r4-unretained/fixtures/. No production algorithms copied.
type Budget = Readonly<{ deadline?: number; signal?: AbortSignal }>;
type Context = { readonly credentialContext: AsyncLocalStorage<Readonly<{ budget: Budget }>> };
export const cases = [
  'healthy-combined-clone-finite', 'healthy-mixed-open',
  'cancel-constructor-finite', 'cancel-combined-finite',
  'cancel-native-clone-finite', 'cancel-mixed-multi-hook-finite',
] as const;
export type CaseName = typeof cases[number];
export const request = { modality: 'llm' as const, model: 'owned-r4u-model', stream: true,
  messages: [{ role: 'user' as const, content: 'owned unretained lifetime fixture' }], metadata: {} };
export const tool = { index: 0, id: 'owned-r4u-tool', type: 'function', function: {
  name: 'owned_unretained_tool', arguments: '{"owned":true}',
} };
export const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const firstWire = event({ id: 'owned-r4u-response', model: 'owned-r4u-model',
  choices: [{ delta: { content: 'first' }, finish_reason: null }] });
const wire = firstWire + event({ choices: [{ delta: { content: 'buffered' }, finish_reason: null }] })
  + event({ choices: [{ delta: { tool_calls: [tool] }, finish_reason: null }] })
  + event({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
  + event({ choices: [], usage }) + 'data: [DONE]\n\n';
export function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
export async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`owned R4U fuse: ${label}`)), 5000);
  })]); } finally { if (timer !== undefined) clearTimeout(timer); }
}
export async function settle(iterator: AsyncIterator<StreamChunk>) {
  const chunks: StreamChunk[] = [];
  let failure: unknown;
  try { for (;;) { const item = await bounded(iterator.next(), 'next');
    if (item.done) break; chunks.push(item.value); } }
  catch (error) { failure = error; }
  return { chunks, failure };
}
type Operation = {
  readonly owner: AbortController;
  readonly caller: AbortController;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly finite: boolean;
  readonly prefixOnly: boolean;
  readonly physicalDisposal: ReturnType<typeof gate>;
  readonly httpClosed: ReturnType<typeof gate>;
  readonly inputAbortedAtHooks: boolean[];
  rootBudget?: Budget;
  snapshot?: Budget;
  firstHookAt?: number;
  disposalCount: number;
  hooks: number;
  httpRequests: number;
  credentialOrdinal?: number;
};
type ListenerCleanup = { target: WeakRef<AbortSignal>; listener: () => void };

// These callback factories have NO Request/signal parameter or lexical parent
// containing one. The once callback holds only primitive observation state and
// a gate; never a Request, its signal, a composite, or a remove-listener closure.
function disposalListener(record: Operation): () => void {
  return () => { record.disposalCount++; record.physicalDisposal.release(); };
}
function observePhysicalDisposal(signal: AbortSignal, record: Operation): ListenerCleanup {
  assert.equal(signal.aborted, false, 'sent Request must start live');
  const listener = disposalListener(record);
  signal.addEventListener('abort', listener, { once: true });
  // Cleanup-only weak handle, not a liveness/GC acceptance diagnostic. No
  // deref before owner/caller abort and owned cleanup. A strongly kept cleanup
  // AbortController or () => signal.removeEventListener(...) would pin target.
  return { target: new WeakRef(signal), listener };
}

export async function openUnretained(name: CaseName) {
  if (Reflect.get(globalThis, '__ownedR4UnretainedLoaded')) throw new Error('fresh process required');
  Reflect.set(globalThis, '__ownedR4UnretainedLoaded', true);
  const scratch = 'C:/Users/pc/AppData/Local/hermes/profiles/qore/cache/scratch';
  assert.equal(process.cwd().replaceAll('\\', '/'), 'C:/Users/pc/Documents/projects/DMR-X-reliability-20261024');
  assert.equal(process.env.TMPDIR, scratch);
  assert.equal(process.env.DMRX_R4U_SCRATCH_ROOT, scratch);
  assert.equal(process.env.NODE_ENV, 'test'); assert.equal(process.env.LOG_LEVEL, 'silent');
  assert(!process.env.NODE_OPTIONS && !process.env.BUN_OPTIONS);
  for (const key of Object.keys(process.env)) {
    assert(!/API_KEY|ACCESS_TOKEN|API_TOKEN|PASSWORD|SECRET|PROXY/i.test(key), `ambient environment refused: ${key}`);
  }
  const root = new URL('../../../', import.meta.url);
  const source = (path: string) => new URL(path, root).href;
  const realFetch = globalThis.fetch;
  const operations: Operation[] = [];
  const listeners: ListenerCleanup[] = [];
  const removeHooks: Array<() => void> = [];
  const liveResponses = new Set<http.ServerResponse>();
  const pending = new Set<Promise<unknown>>();
  const iterators = new Set<AsyncIterator<StreamChunk>>();
  const violations: string[] = [];
  const keys = ['owned-r4u-synthetic-vault-A', 'owned-r4u-synthetic-vault-B'];
  const providerId = `owned-r4u-${name}`;
  const multi = name === 'healthy-mixed-open' || name === 'cancel-mixed-multi-hook-finite';
  let dispatches = 0; let requests = 0; let hookCalls = 0;
  let endpoint = '';
  let current: Operation | undefined;
  let server: http.Server | undefined;
  let adapter: Adapter | undefined;
  let rotation: typeof import('../../../services/quota/src/key-rotation.service.ts')['keyRotationService'] | undefined;
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  const blockDb = () => { violations.push('unexpected DB'); throw new Error('owned fixture forbids DB'); };
  const close = async () => {
    const errors: unknown[] = [];
    const attempt = async (step: () => unknown | Promise<unknown>) => {
      try { await step(); } catch (error) { errors.push(error); }
    };
    // Independent steps attempted even after primary or cleanup failure.
    for (const op of operations) {
      await attempt(() => op.owner.abort()); await attempt(() => op.caller.abort());
    }
    for (const remove of removeHooks) await attempt(remove);
    await attempt(async () => {
      if (!server?.listening) return;
      const closing = new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await bounded(closing, 'owned HTTP server close');
    });
    await attempt(async () => { await bounded(Promise.allSettled([...pending]), 'owned pending drain'); });
    for (const iterator of iterators) await attempt(async () => {
      await bounded(Promise.resolve(iterator.return?.()), 'iterator return');
    });
    await attempt(async () => { await adapter?.dispose(); });
    // First weak deref only here, AFTER all independently owned aborts and
    // server-close/drain attempts. Never used as an acceptance/collection test.
    for (const item of listeners) await attempt(() => {
      item.target.deref()?.removeEventListener('abort', item.listener);
    });
    listeners.length = 0;
    await attempt(() => { rotation?.registerKeys(providerId, []); });
    await attempt(() => { rotation?.setStrategy('smart'); });
    await attempt(() => { globalThis.fetch = realFetch; });
    await attempt(() => { mock.restore(); });
    if (errors.length) {
      console.error('R4U_FIXTURE_CLEANUP_FAILED', JSON.stringify({ case: name, count: errors.length }));
      throw new AggregateError(errors, 'R4U cleanup failed');
    }
    console.info('R4U_FIXTURE_CLEANUP_COMPLETE', JSON.stringify({ case: name, cleanupComplete: true,
      serverClosed: !server?.listening, pendingOwnedReads: pending.size, listenersRemoved: true }));
  };
  try {
    // Synchronous forwarding only: no async closure retains input across await,
    // no sent Request/signal array, no signal getter returned to the test.
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], options?: RequestInit) => {
      dispatches++;
      if (!(input instanceof Request) || options !== undefined || input.url !== endpoint || input.method !== 'POST' || !current) {
        violations.push('unexpected fetch'); throw new Error('non-owned fetch refused');
      }
      listeners.push(observePhysicalDisposal(input.signal, current));
      return realFetch(input);
    }) as typeof fetch;
    for (const id of ['@dmr-x/db', import.meta.resolve('@dmr-x/db')]) {
      mock.module(id, () => ({ getDb: blockDb, createNamespacedCache: blockDb }));
    }
    const keyModule: typeof import('../../../services/quota/src/key-rotation.service.ts') =
      await import(source('services/quota/src/key-rotation.service.ts'));
    const dynamic: typeof import('../../../services/quota/src/dynamic-limits.ts') =
      await import(source('services/quota/src/dynamic-limits.ts'));
    const tracker: typeof import('../../../services/quota/src/rate-limit-tracker.ts') =
      await import(source('services/quota/src/rate-limit-tracker.ts'));
    const facade = { keyRotationService: keyModule.keyRotationService,
      supportsRateLimitHeaders: dynamic.supportsRateLimitHeaders, parseLimitFromError: dynamic.parseLimitFromError,
      getRateLimitTracker: tracker.getRateLimitTracker };
    for (const id of ['@dmr-x/quota', import.meta.resolve('@dmr-x/quota')]) mock.module(id, () => facade);
    rotation = keyModule.keyRotationService; rotation.setStrategy('round-robin');
    const { GenericOpenAIAdapter } = await import('../../../services/adapters/src/generic-openai/generic-openai.adapter.ts');
    const { ProviderError, getCredentialPoolFailure } = await import('@dmr-x/core');
    const { DefaultHttpHooks } = await import('@dmr-x/utils');
    server = http.createServer((req, res) => {
      const record = operations[requests++];
      liveResponses.add(res);
      res.once('close', () => { liveResponses.delete(res); record?.httpClosed.release(); });
      if (!record || req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        violations.push('unexpected HTTP/replay'); res.writeHead(400).end(); return;
      }
      record.httpRequests++;
      record.credentialOrdinal = keys.findIndex(key => req.headers.authorization === `Bearer ${key}`);
      if (record.credentialOrdinal < 0) { violations.push('non-synthetic authorization'); res.writeHead(400).end(); return; }
      let body = '';
      req.setEncoding('utf8'); req.on('data', (chunk: string) => { body += chunk; });
      req.once('end', () => {
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          assert.equal(parsed.model, request.model); assert.equal(parsed.stream, true);
          assert.deepEqual(parsed.messages, request.messages);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const payload = record.prefixOnly ? firstWire : wire;
          if (record.finite) res.end(payload); else res.write(payload);
        } catch (error) { violations.push(String(error)); res.destroy(error instanceof Error ? error : undefined); }
      });
    });
    await bounded(new Promise<void>((resolve, reject) => {
      server!.once('error', reject); server!.listen(0, '127.0.0.1', resolve);
    }), 'owned listen');
    const address = server.address(); assert(address && typeof address !== 'string');
    endpoint = `http://127.0.0.1:${address.port}/v1/chat/completions`;
    adapter = new GenericOpenAIAdapter(providerId);
    await adapter.initialize({ baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: keys[0] });
    adapter.setKeys(keys);
    const hooks = adapter.getHooks(); assert(hooks instanceof DefaultHttpHooks);
    type Hook = Parameters<typeof hooks.registerBeforeRequest>[0];
    const firstHook: Hook = (_ctx, input) => {
      assert(current); hookCalls++; current.hooks++;
      current.inputAbortedAtHooks.push(input.signal.aborted); // primitive only
      const budget = (adapter as unknown as Context).credentialContext.getStore()?.budget;
      assert(budget, 'real original credential budget required');
      current.rootBudget = budget; // read-only original reference, never substituted
      current.snapshot = { deadline: budget.deadline, signal: budget.signal };
      current.firstHookAt = Date.now();
      // No returned/intermediate Request or signal escapes these hook frames.
      if (name === 'cancel-constructor-finite') return new Request(input, { signal: current.owner.signal });
      if (name === 'cancel-combined-finite' || multi) {
        return new Request(input, { signal: AbortSignal.any([input.signal, current.owner.signal]) });
      }
      return new Request(input, { signal: AbortSignal.any([input.signal, current.owner.signal]) }).clone();
    };
    hooks.registerBeforeRequest(firstHook);
    removeHooks.push(() => hooks.removeBeforeRequest(firstHook));
    if (multi) {
      const cloneHook: Hook = (_ctx, input) => {
        assert(current); hookCalls++; current.hooks++;
        current.inputAbortedAtHooks.push(input.signal.aborted);
        return input.clone();
      };
      const constructorHook: Hook = (_ctx, input) => {
        assert(current); hookCalls++; current.hooks++;
        current.inputAbortedAtHooks.push(input.signal.aborted);
        return new Request(input);
      };
      hooks.registerBeforeRequest(cloneHook); hooks.registerBeforeRequest(constructorHook);
      removeHooks.push(() => hooks.removeBeforeRequest(cloneHook), () => hooks.removeBeforeRequest(constructorHook));
    }
    return {
      ProviderError, getCredentialPoolFailure, providerId, close,
      start(options: { finite: boolean; prefixOnly?: boolean; timeoutMs?: number }) {
        const record: Operation = { owner: new AbortController(), caller: new AbortController(),
          startedAt: Date.now(), durationMs: options.timeoutMs ?? 120000,
          finite: options.finite, prefixOnly: options.prefixOnly ?? false,
          physicalDisposal: gate(), httpClosed: gate(), inputAbortedAtHooks: [],
          disposalCount: 0, hooks: 0, httpRequests: 0 };
        current = record; operations.push(record);
        const iterator = adapter!.executeStream(request, options.timeoutMs === undefined
          ? { signal: record.caller.signal } : { signal: record.caller.signal, timeoutMs: options.timeoutMs })[Symbol.asyncIterator]();
        iterators.add(iterator);
        return { record, next: () => track(iterator.next()), return: () => iterator.return
          ? track(iterator.return()) : Promise.resolve({ done: true as const, value: undefined }) };
      },
      stats: () => ({ dispatches, requests, hookCalls, pending: pending.size,
        liveResponses: liveResponses.size, violations: [...violations],
        selections: rotation!.getRotationStats().filter(row => row.providerId === providerId)
          .flatMap(row => row.selections).reduce((sum, item) => sum + item.count, 0),
        poolSizes: rotation!.getRotationStats().filter(row => row.providerId === providerId).map(row => row.keyCount),
        credentialOrdinals: operations.map(op => op.credentialOrdinal) }),
    };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'R4U setup and cleanup failed'); }
    throw error;
  }
}
