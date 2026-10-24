import assert from 'node:assert/strict';
import http from 'node:http';
import { mock } from 'bun:test';
import type { AsyncLocalStorage } from 'node:async_hooks';
import type { StreamChunk } from '@dmr-x/core';
import type { GenericOpenAIAdapter as Adapter } from '../../../services/adapters/src/generic-openai/generic-openai.adapter.ts';

// This file is installed at tests/r4-followup/fixtures/: three parents to root.
// Types below deliberately use the real source class, not its dist declaration.
type Budget = { deadline?: number; signal?: AbortSignal };
type Context = { credentialContext: AsyncLocalStorage<{ budget: Budget }> };
export const cases = [
  'retry-fresh-hook', 'async-caller-default', 'async-explicit-deadline',
  'success-independent-cancel', 'success-derived-healthy',
  'error-independent-cancel', 'error-derived-healthy', 'bounded-resources',
] as const;
export type CaseName = typeof cases[number];
export const request = { modality: 'llm' as const, model: 'owned-r4i-model', stream: true,
  messages: [{ role: 'user' as const, content: 'owned integration fixture' }], metadata: {} };
export const tool = { index: 0, id: 'owned-r4i-tool', type: 'function', function: {
  name: 'owned_integration_tool', arguments: '{"owned":true}',
} };
export const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
export const firstWire = event({ id: 'owned-r4i-response', model: 'owned-r4i-model',
  choices: [{ delta: { content: 'first' }, finish_reason: null }] });
export const wire = firstWire + event({ choices: [{ delta: { content: 'buffered' }, finish_reason: null }] })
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
    timer = setTimeout(() => reject(new Error(`owned R4I fuse: ${label}`)), 5000);
  })]); } finally { if (timer !== undefined) clearTimeout(timer); }
}
export async function observedAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let listener: (() => void) | undefined;
  try { await bounded(new Promise<void>(resolve => {
    listener = resolve;
    signal.addEventListener('abort', listener, { once: true });
    if (signal.aborted) resolve();
  }), 'signal abort'); }
  finally { if (listener) signal.removeEventListener('abort', listener); }
}
export async function settle(iterator: AsyncIterator<StreamChunk>) {
  const chunks: StreamChunk[] = [];
  let failure: unknown;
  try { for (;;) { const item = await bounded(iterator.next(), 'next');
    if (item.done) break; chunks.push(item.value); } }
  catch (error) { failure = error; }
  return { chunks, failure };
}

export async function openFixture(name: CaseName) {
  if (Reflect.get(globalThis, '__ownedR4IntegrationLoaded')) throw new Error('fresh process required');
  Reflect.set(globalThis, '__ownedR4IntegrationLoaded', true);
  const scratch = 'C:/Users/pc/AppData/Local/hermes/profiles/qore/cache/scratch';
  assert.equal(process.env.TMPDIR, scratch);
  assert.equal(process.env.DMRX_R4I_SCRATCH_ROOT, scratch);
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.LOG_LEVEL, 'silent');
  assert(!process.env.NODE_OPTIONS && !process.env.BUN_OPTIONS);
  for (const key of Object.keys(process.env)) {
    assert(!/API_KEY|ACCESS_TOKEN|API_TOKEN|PASSWORD|SECRET|PROXY/i.test(key), `ambient environment refused: ${key}`);
  }
  const root = new URL('../../../', import.meta.url);
  const source = (path: string) => new URL(path, root).href;
  const violations: string[] = [];
  const realFetch = globalThis.fetch;
  const caller = new AbortController();
  const hookOwners: AbortController[] = [];
  const inputSignals: AbortSignal[] = [];
  const sentSignals: AbortSignal[] = [];
  const budgets: Budget[] = [];
  const budgetSnapshots: Budget[] = [];
  const authorizations: boolean[] = [];
  const credentialOrdinals: number[] = [];
  const responseClosed: Array<ReturnType<typeof gate>> = [];
  const liveResponses = new Set<http.ServerResponse>();
  const pending = new Set<Promise<unknown>>();
  const iterators = new Set<AsyncIterator<StreamChunk>>();
  const releases = new Set<() => void>();
  const syntheticBodies = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const removeHooks: Array<() => void> = [];
  let dispatches = 0;
  let requests = 0;
  let hookCalls = 0;
  let successorCancels = 0;
  let finite = true;
  let status = 200;
  let adapter: Adapter | undefined;
  let server: http.Server | undefined;
  let rotation: typeof import('../../../services/quota/src/key-rotation.service.ts')['keyRotationService'] | undefined;
  let endpoint = '';
  const providerId = `owned-r4i-${name}`;
  const keys = ['owned-r4i-synthetic-vault-A', 'owned-r4i-synthetic-vault-B'];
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
    await attempt(() => { for (const release of releases) release(); });
    await attempt(() => { caller.abort(); for (const owner of hookOwners) owner.abort(); });
    await attempt(() => { for (const remove of removeHooks) remove(); });
    // Close HTTP before draining blocked reads. Node close callback is owned;
    // no unobserved server.close() and no universal quiescence claim.
    await attempt(async () => {
      if (!server?.listening) return;
      const closed = new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await bounded(closed, 'server close');
    });
    await attempt(() => {
      for (const controller of syntheticBodies) controller.close();
      syntheticBodies.clear();
    });
    await attempt(async () => { await bounded(Promise.allSettled([...pending]), 'pending drain'); });
    for (const iterator of iterators) await attempt(async () => { await bounded(Promise.resolve(iterator.return?.()), 'iterator return'); });
    await attempt(async () => { await adapter?.dispose(); });
    await attempt(() => { rotation?.registerKeys(providerId, []); });
    await attempt(() => { rotation?.setStrategy('smart'); });
    await attempt(() => { globalThis.fetch = realFetch; });
    await attempt(() => { mock.restore(); });
    if (errors.length) throw new AggregateError(errors, 'R4I cleanup failed');
    console.info('R4I_FIXTURE_CLEANUP_COMPLETE', JSON.stringify({ case: name, cleanupComplete: true }));
  };
  try {
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], options?: RequestInit) => {
      if (!(input instanceof Request) || options !== undefined || input.url !== endpoint || input.method !== 'POST') {
        violations.push('unexpected fetch'); throw new Error('non-owned fetch refused');
      }
      dispatches++;
      sentSignals.push(input.signal);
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
    rotation = keyModule.keyRotationService;
    rotation.setStrategy('round-robin');
    const { GenericOpenAIAdapter } = await import('../../../services/adapters/src/generic-openai/generic-openai.adapter.ts');
    const { ProviderError, getCredentialPoolFailure } = await import('@dmr-x/core');
    const { DefaultHttpHooks, HttpError } = await import('@dmr-x/utils');
    server = http.createServer((req, res) => {
      requests++;
      const closed = gate(); responseClosed.push(closed); liveResponses.add(res);
      res.once('close', () => { liveResponses.delete(res); closed.release(); });
      authorizations.push(keys.some(key => req.headers.authorization === `Bearer ${key}`));
      credentialOrdinals.push(keys.findIndex(key => req.headers.authorization === `Bearer ${key}`));
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        violations.push('unexpected HTTP'); res.writeHead(400).end(); return;
      }
      let body = '';
      req.setEncoding('utf8'); req.on('data', (chunk: string) => { body += chunk; });
      req.once('end', () => {
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          assert.equal(parsed.model, request.model); assert.equal(parsed.stream, true);
          assert.deepEqual(parsed.messages, request.messages);
          const actualStatus = name === 'retry-fresh-hook' && requests === 1 ? 503 : status;
          if (actualStatus === 503) {
            res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
            res.end('{"error":{"message":"owned transient"}}'); return;
          }
          res.writeHead(actualStatus, { 'content-type': 'text/event-stream' });
          if (finite) res.end(wire); else res.write(firstWire);
        } catch (error) { violations.push(String(error)); res.destroy(error instanceof Error ? error : undefined); }
      });
    });
    await bounded(new Promise<void>((resolve, reject) => {
      server!.once('error', reject); server!.listen(0, '127.0.0.1', resolve);
    }), 'listen');
    const address = server.address(); assert(address && typeof address !== 'string');
    endpoint = `http://127.0.0.1:${address.port}/v1/chat/completions`;
    adapter = new GenericOpenAIAdapter(providerId);
    await adapter.initialize({ baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: keys[0] });
    adapter.setKeys(keys);
    const hooks = adapter.getHooks(); assert(hooks instanceof DefaultHttpHooks);
    const f = {
      adapter, hooks, caller, hookOwners, inputSignals, sentSignals, budgets, budgetSnapshots,
      releases, removeHooks, ProviderError, getCredentialPoolFailure, HttpError, providerId,
      before: undefined as ((request: Request, index: number) => Request | Promise<Request>) | undefined,
      configure: (next: { finite?: boolean; status?: number }) => {
        finite = next.finite ?? finite; status = next.status ?? status;
      },
      successor: (): Response => new Response(new ReadableStream<Uint8Array>({
        start(controller) { syntheticBodies.add(controller); controller.enqueue(new TextEncoder().encode(wire)); },
        cancel() { successorCancels++; syntheticBodies.clear(); },
      }), { headers: { 'content-type': 'text/event-stream' } }),
      stream: (options: { signal?: AbortSignal; timeoutMs?: number } = { signal: caller.signal }) => {
        const iterator = adapter!.executeStream(request, options)[Symbol.asyncIterator](); iterators.add(iterator);
        return { next: () => track(iterator.next()), return: () => iterator.return
          ? track(iterator.return()) : Promise.resolve({ done: true as const, value: undefined }) };
      },
      stats: () => ({ dispatches, requests, hookCalls, successorCancels, pending: pending.size,
        liveResponses: liveResponses.size, violations: [...violations], authorizations: [...authorizations], credentialOrdinals: [...credentialOrdinals],
        selections: rotation!.getRotationStats().filter(row => row.providerId === providerId)
          .flatMap(row => row.selections).reduce((sum, item) => sum + item.count, 0) }),
      closed: (index: number) => bounded(responseClosed[index]!.promise, 'HTTP response close'),
      close,
    };
    const beforeHook = async (_context: unknown, input: Request): Promise<Request> => {
      const index = hookCalls++;
      inputSignals.push(input.signal);
      const budget = (adapter as unknown as Context).credentialContext.getStore()?.budget;
      assert(budget, 'actual credential budget required');
      budgets.push(budget); budgetSnapshots.push({ signal: budget.signal, deadline: budget.deadline });
      hookOwners.push(new AbortController());
      return f.before ? f.before(input, index) : new Request(input, { signal: hookOwners[index]!.signal });
    };
    hooks.registerBeforeRequest(beforeHook);
    removeHooks.push(() => hooks.removeBeforeRequest(beforeHook));
    return f;
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'R4I setup and cleanup failed'); }
    throw error;
  }
}
