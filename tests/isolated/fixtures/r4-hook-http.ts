import { mock } from 'bun:test';
import { serve } from 'bun';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AsyncLocalStorage } from 'node:async_hooks';
import type { StreamChunk } from '@dmr-x/core';
import type { GenericOpenAIAdapter as Adapter } from '../../../services/adapters/src/generic-openai/generic-openai.adapter.ts';
import type { BeforeRequestHook } from '@dmr-x/utils';
import { r4HookRequest } from './r4-hook-request.ts';

// Source-selection only: public Generic, credential traversal, body builder,
// retry, raw fetch, HTTP hooks, byte ownership and SSE parser are NOT replaced.
// The quota barrel imports unrelated billing/catalog startup. Select its real
// key rotation / tracker / header functions, and fail closed on any DB access.
// Bun module overrides survive mock.restore(): run ONE case per fresh process.
// https://bun.sh/docs/test/mocks#module-mocks-with-mockmodule
const root = new URL('../../../', import.meta.url);
const source = (path: string) => new URL(path, root).href;
const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
export const toolCall = { index: 0, id: 'owned-r4-call', type: 'function', function: {
  name: 'owned_fixture_tool', arguments: '{"owned":true}',
} };
export const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const wire = event({ id: 'owned-r4-response', model: 'owned-r4-model', choices: [
  { delta: { content: 'first' }, finish_reason: null },
] }) + event({ choices: [{ delta: { content: 'buffered' }, finish_reason: null }] })
  + event({ choices: [{ delta: { tool_calls: [toolCall] }, finish_reason: null }] })
  + event({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
  + event({ choices: [], usage }) + 'data: [DONE]\n\n';

type BudgetObservation = { deadline: number | undefined; signal: AbortSignal | undefined };
// Read-only observation of the EXISTING protected AsyncLocalStorage. Never
// read/copy its key, mutate the budget, or replace a production method.
type ContextObservation = { credentialContext: AsyncLocalStorage<{ budget: BudgetObservation }> };

export async function ownedGeneric(caseName: string, finite: boolean) {
  if (Reflect.get(globalThis, '__ownedR4FixtureLoaded')) throw new Error('Fresh Bun process required');
  Reflect.set(globalThis, '__ownedR4FixtureLoaded', true);
  const approvedScratch = 'C:/Users/pc/AppData/Local/hermes/profiles/qore/cache/scratch';
  if (!process.env.TMPDIR || !process.env.DMRX_R4_SCRATCH_ROOT
      || process.env.TMPDIR !== process.env.DMRX_R4_SCRATCH_ROOT
      || resolve(process.env.TMPDIR) !== resolve(approvedScratch)) {
    throw new Error('Owner must set TMPDIR=DMRX_R4_SCRATCH_ROOT to Hermes qore profile scratch');
  }
  const directory = mkdtempSync(join(process.env.TMPDIR, 'owned-r4-hook-'));
  const marker = join(directory, '.owned-r4-hook');
  writeFileSync(marker, 'owned-r4-hook-v1');
  const envKeys = ['DMRX_DATA_DIR', 'NODE_ENV', 'LOG_LEVEL'] as const;
  const previous = new Map(envKeys.map(key => [key, process.env[key]]));
  process.env.DMRX_DATA_DIR = directory;
  process.env.NODE_ENV = 'test';
  process.env.LOG_LEVEL = 'silent';
  const violations: string[] = [];
  const realFetch = globalThis.fetch;
  let endpoint: string | undefined;
  const sentSignals: AbortSignal[] = [];
  let requests = 0;
  let enqueues = 0;
  let hookCalls = 0;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let hookInputSignal: AbortSignal | undefined;
  let hookRequestSignal: AbortSignal | undefined;
  let callerBudget: BudgetObservation | undefined;
  const caller = new AbortController();
  const hookController = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let adapter: Adapter | undefined;
  let iterator: AsyncIterator<StreamChunk> | undefined;
  let server: ReturnType<typeof serve> | undefined;
  let removeHook: (() => void) | undefined;
  let rotation: { setStrategy(strategy: 'smart' | 'round-robin'): void; registerKeys(id: string, keys: string[]): void;
    getRotationStats(): Array<{ providerId: string; selections: Array<{ count: number }> }> } | undefined;
  const providerId = `owned-r4-${caseName}`;
  const blockDb = () => { violations.push('unexpected DB access'); throw new Error('R4 fixture forbids DB access'); };
  globalThis.fetch = ((input: Parameters<typeof globalThis.fetch>[0], options?: RequestInit) => {
    if (!(input instanceof Request) || options !== undefined || input.url !== endpoint || input.method !== 'POST') {
      violations.push('unexpected network');
      throw new Error('R4 fixture rejects non-owned network');
    }
    sentSignals.push(input.signal); // No headers, credential values, or private payload captured.
    return realFetch(input);
  }) as typeof fetch;
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  // Failure guard only. It never aborts an owner, substitutes a clock, releases
  // data, or serves as the ordering mechanism for the intended regression.
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([track(promise), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('R4 fixture work fuse')), 5000);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
  const close = async () => {
    const errors: unknown[] = [];
    const attemptCleanup = async (step: () => void | Promise<void>) => {
      try { await step(); } catch (error) { errors.push(error); }
    };
    // No deferred release gates. Close owned HTTP before draining a read
    // left pending by a failed fuse, and attempt every independent cleanup.
    await attemptCleanup(() => {
      try { bodyController?.close(); }
      catch (error) { if (!(error instanceof TypeError)) throw error; }
    });
    await attemptCleanup(() => { caller.abort(); });
    await attemptCleanup(() => { hookController.abort(); });
    await attemptCleanup(() => { removeHook?.(); });
    await attemptCleanup(async () => { await server?.stop(true); });
    await attemptCleanup(async () => {
      // Each tracked rejection remains owned by its awaiting test/fuse call.
      await Promise.allSettled([...pending]);
    });
    await attemptCleanup(async () => { await iterator?.return?.(); });
    await attemptCleanup(async () => { await adapter?.dispose(); });
    await attemptCleanup(() => { rotation?.registerKeys(providerId, []); });
    await attemptCleanup(() => { rotation?.setStrategy('smart'); });
    await attemptCleanup(() => { globalThis.fetch = realFetch; });
    await attemptCleanup(() => {
      for (const key of envKeys) {
        const old = previous.get(key);
        if (old === undefined) delete process.env[key]; else process.env[key] = old;
      }
    });
    // Does NOT unmock modules. Fresh process remains mandatory.
    await attemptCleanup(() => { mock.restore(); });
    await attemptCleanup(() => {
      if (dirname(realpathSync(directory)) !== realpathSync(approvedScratch)
          || readFileSync(marker, 'utf8') !== 'owned-r4-hook-v1') {
        throw new Error('R4 cleanup ownership guard refused removal');
      }
      rmSync(directory, { recursive: true, force: true });
    });
    if (errors.length > 0) throw new AggregateError(errors, 'Owned R4 fixture cleanup failed');
    console.info('R4_FIXTURE_CLEANUP_COMPLETE', JSON.stringify({ case: caseName, cleanupComplete: true }));
  };
  try {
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
      supportsRateLimitHeaders: dynamic.supportsRateLimitHeaders,
      parseLimitFromError: dynamic.parseLimitFromError, getRateLimitTracker: tracker.getRateLimitTracker };
    for (const id of ['@dmr-x/quota', import.meta.resolve('@dmr-x/quota')]) mock.module(id, () => facade);
    rotation = keyModule.keyRotationService;
    // Ordinary production strategy API, not a fake selector; avoids unrelated
    // smart-quota DB reads. This test does not qualify quota scoring/storage.
    rotation.setStrategy('round-robin');
    if (!dynamic.supportsRateLimitHeaders(providerId)) throw new Error('Expected current generic rate-limit header policy');
    const { GenericOpenAIAdapter } = await import('../../../services/adapters/src/generic-openai/generic-openai.adapter.ts');
    const { ProviderError, getCredentialPoolFailure } = await import('@dmr-x/core');
    server = serve({ hostname: '127.0.0.1', port: 0, async fetch(request: Request) {
      requests++;
      if (request.url !== endpoint || request.method !== 'POST') {
        violations.push('unexpected HTTP path'); return new Response(null, { status: 400 });
      }
      const body = await request.json() as Record<string, unknown>;
      if (body.model !== 'owned-r4-model' || body.stream !== true
          || JSON.stringify(body.messages) !== JSON.stringify([{ role: 'user', content: 'owned fixture only' }])) {
        violations.push('unexpected request body'); return new Response(null, { status: 400 });
      }
      // One real server-side byte enqueue contains all semantic frames + DONE.
      // No fetch/body builder/parser mock and no extra chunk release timer.
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        bodyController = controller;
        enqueues++;
        controller.enqueue(new TextEncoder().encode(wire));
        if (finite) controller.close(); // transport EOF, WITH a valid native DONE
      } }), { headers: { 'content-type': 'text/event-stream' } });
    } });
    endpoint = `http://127.0.0.1:${server.port}/v1/chat/completions`;
    adapter = new GenericOpenAIAdapter(providerId);
    await adapter.initialize({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'owned-r4-synthetic-vault-A' });
    adapter.setKeys(['owned-r4-synthetic-vault-A', 'owned-r4-synthetic-vault-B']);
    const hooks = adapter.getHooks(); // actual DefaultHttpHooks public API
    const hook: BeforeRequestHook = (_context, request) => {
      hookCalls++;
      hookInputSignal = request.signal;
      const budget = (adapter as unknown as ContextObservation).credentialContext.getStore()?.budget;
      if (!budget) throw new Error('Expected actual credential attempt context');
      callerBudget = { signal: budget.signal, deadline: budget.deadline };
      // This supplied signal is KNOWN independent by ownership, not inferred
      // from Request signal reference inequality (Request makes follow-signals).
      // https://developer.mozilla.org/en-US/docs/Web/API/Request/Request
      const replacement = r4HookRequest(caseName, request, hookController.signal);
      hookRequestSignal = replacement.signal;
      return replacement;
    };
    hooks.registerBeforeRequest(hook);
    removeHook = () => hooks.removeBeforeRequest(hook);
    iterator = adapter.executeStream({ modality: 'llm', model: 'owned-r4-model', stream: true, metadata: {},
      messages: [{ role: 'user', content: 'owned fixture only' }],
    }, { signal: caller.signal })[Symbol.asyncIterator]();
    // Intentionally NO timeoutMs: rawFetch seeds Generic's real 120000ms
    // default into the existing attempt budget. No production budget is raised.
    return { caller, hookController, ProviderError, getCredentialPoolFailure,
      next: () => bounded(iterator!.next()),
      stats: () => ({ requests, enqueues, hookCalls, violations: [...violations],
        sentSignals: [...sentSignals], hookInputSignal, hookRequestSignal, callerBudget,
        selectionCount: rotation!.getRotationStats().filter(row => row.providerId === providerId)
          .flatMap(row => row.selections).reduce((sum, item) => sum + item.count, 0) }),
      providerId, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Owned R4 fixture setup and cleanup failed');
    }
    throw error;
  }
}
