import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCredentialPoolFailure } from '@dmr-x/core';
import type { StreamChunk, UnifiedRequest } from '@dmr-x/core';
import type { ExecuteOptions } from '../../services/adapters/src/adapter.interface.js';

const quota = vi.hoisted(() => ({
  pick: vi.fn(), track: vi.fn(), register: vi.fn(),
}));
vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: quota.pick, registerKeys: quota.register, loadKeys: () => [] },
  supportsRateLimitHeaders: () => true,
  getRateLimitTracker: () => ({ trackResponse: quota.track, learnLimitFromError: vi.fn() }),
  parseLimitFromError: () => undefined,
}));

import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';

// Synthetic identifiers only. All HTTP is intercepted; no database or upstream access.
const A = 'fixture-account-A';
const B = 'fixture-account-B';
const C = 'fixture-account-C';
const chat = (model = 'fixture-model'): UnifiedRequest => ({
  modality: 'llm', model, messages: [{ role: 'user', content: 'hello' }], metadata: {},
});
type Mode = 'chat' | 'embedding' | 'stream';
type Adapter = CohereAdapter | GenericOpenAIAdapter;
const request = (mode: Mode) => mode === 'embedding'
  ? { modality: 'embedding', model: 'fixture-model', input: 'hello', metadata: {} } as UnifiedRequest
  : chat();
const json = (data: unknown, headers = {}) => new Response(JSON.stringify(data), { headers });
function success(cohere: boolean, mode: Mode): Response {
  if (mode === 'embedding') return json(cohere
    ? { embeddings: { float: [[0.25]] } } : { data: [{ embedding: [0.25] }] });
  if (mode === 'stream') return new Response(cohere
    ? 'data: {"delta":{"message":{"content":{"text":"ok"}}}}\n\nevent: message-end\ndata: {"type":"message-end","delta":{"finish_reason":"COMPLETE"}}\n\n'
    : 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } });
  return json(cohere ? { message: { content: [{ type: 'text', text: 'ok' }] } }
    : { choices: [{ message: { role: 'assistant', content: 'ok' } }] });
}
async function run(adapter: Adapter, mode: Mode, options: ExecuteOptions = { timeoutMs: 1000 }): Promise<unknown> {
  if (mode !== 'stream') return adapter.execute(request(mode), options);
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.executeStream(request(mode), options)) chunks.push(chunk);
  return chunks;
}
async function setup(cohere: boolean, pool = [A, B, C]): Promise<Adapter> {
  const adapter = cohere ? new CohereAdapter() : new GenericOpenAIAdapter('fixture-generic');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: A });
  adapter.setKeys(pool);
  return adapter;
}
function intercept(handler: (key: string, req: Request) => Response | Promise<Response>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const req = input as Request;
    const key = req.headers.get('Authorization')?.replace(/^Bearer /, '') ?? '';
    calls.push(key);
    return handler(key, req);
  }));
  return calls;
}
beforeEach(() => {
  quota.pick.mockReturnValue(A);
  // Fail closed even if setup unexpectedly makes an HTTP request.
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected offline HTTP'); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

for (const cohere of [true, false]) {
  describe(cohere ? 'real Cohere/BaseAdapter traversal' : 'real GenericOpenAI traversal', () => {
    for (const mode of ['chat', 'embedding', 'stream'] as const) {
      it(`${mode}: smart B429 reaches healthy A, never B twice`, async () => {
        quota.pick.mockReturnValue(B);
        const adapter = await setup(cohere, [A, B]);
        const calls = intercept(key => key === B ? new Response('spent', { status: 429 }) : success(cohere, mode));
        const result = await run(adapter, mode).catch(error => error);
        expect(calls).toEqual([B, A]);
        expect(result).not.toBeInstanceOf(Error);
      });
      it(`${mode}: A401/B403 does not hide healthy account C`, async () => {
        const adapter = await setup(cohere);
        const calls = intercept(key => key === C ? success(cohere, mode)
          : new Response('rejected', { status: key === A ? 401 : 403 }));
        const result = await run(adapter, mode).catch(error => error);
        expect(calls).toEqual([A, B, C]);
        expect(result).not.toBeInstanceOf(Error);
      });
      it(`${mode}: failed pool visits each distinct credential exactly once`, async () => {
        const adapter = await setup(cohere, [A, A, B, B, C, '']);
        const calls = intercept(() => new Response('rejected', { status: 401 }));
        await expect(run(adapter, mode)).rejects.toMatchObject({ statusCode: 401 });
        expect(calls).toEqual([A, B, C]);
      });
      it(`${mode}: one cumulative timeout bounds distinct-key traversal`, async () => {
        const adapter = await setup(cohere);
        let now = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const calls = intercept(() => {
          now += 6;
          return new Response('spent', { status: 429 });
        });
        await expect(run(adapter, mode, { timeoutMs: 10 })).rejects.toMatchObject({ statusCode: 504 });
        expect(calls).toEqual([A, B]);
      });
      it(`${mode}: cancellation stops traversal before another credential is sent`, async () => {
        const adapter = await setup(cohere);
        const controller = new AbortController();
        const calls = intercept(() => {
          controller.abort();
          return new Response('spent', { status: 429 });
        });
        await expect(run(adapter, mode, { timeoutMs: 1000, signal: controller.signal })).rejects.toBeInstanceOf(Error);
        expect(calls).toEqual([A]);
      });
      it.each([
        { pool: [A], status: 401, statuses: [401], complete: true },
        { pool: [A, B, C], status: 401, statuses: [401, 401, 401], complete: true },
        { pool: [A, B, C], status: 400, statuses: [400], complete: false },
      ])(`${mode}: failure evidence records distinct attempts ($status, $complete)`, async ({ pool, status, statuses, complete }) => {
        const adapter = await setup(cohere, pool);
        intercept(() => new Response('fixture rejection', { status }));
        const error = await run(adapter, mode).catch(error => error);
        expect(error).toBeInstanceOf(Error);
        expect(getCredentialPoolFailure(error)).toEqual({
          poolSize: pool.length, attemptedKeys: statuses.length, statuses, allKeysAttempted: complete,
        });
        expect(JSON.stringify(error)).not.toContain('credentialPoolFailure');
        expect(Object.isFrozen(getCredentialPoolFailure(error))).toBe(true);
        expect(Object.isFrozen(getCredentialPoolFailure(error)?.statuses)).toBe(true);
      });
      it(`${mode}: request errors do not rotate`, async () => {
        const adapter = await setup(cohere);
        const calls = intercept(() => new Response('bad request', { status: 400 }));
        await expect(run(adapter, mode)).rejects.toMatchObject({ statusCode: 400 });
        expect(calls).toEqual([A]);
      });
    }
    it('cancellation inside a request hook does not count an unsent credential', async () => {
      const adapter = await setup(cohere);
      const controller = new AbortController();
      adapter.onBeforeRequest(async (_context, req) => { controller.abort(); return req; });
      const calls = intercept(() => success(cohere, 'chat'));
      const error = await run(adapter, 'chat', { timeoutMs: 1000, signal: controller.signal }).catch(error => error);
      expect(calls).toEqual([]);
      expect(getCredentialPoolFailure(error)).toEqual({
        poolSize: 3, attemptedKeys: 0, statuses: [], allKeysAttempted: false,
      });
    });
    it('unknown transport failures preserve the error and record status zero', async () => {
      const adapter = await setup(cohere);
      const upstream = new Error('fixture unknown failure');
      intercept(() => { throw upstream; });
      const error = await run(adapter, 'chat').catch(error => error);
      expect(error).toBe(upstream);
      expect(getCredentialPoolFailure(error)).toEqual({
        poolSize: 3, attemptedKeys: 1, statuses: [0], allKeysAttempted: false,
      });
    });
    it('pool replacement cannot change an in-flight traversal snapshot', async () => {
      const adapter = await setup(cohere, [A, B]);
      const calls = intercept(key => {
        if (key === A) { adapter.setKeys([C]); return new Response('spent', { status: 429 }); }
        return success(cohere, 'chat');
      });
      await run(adapter, 'chat');
      expect(calls).toEqual([A, B]);
    });
    it('a stale smart selection cannot send a credential outside the pool', async () => {
      const adapter = await setup(cohere, [A, B]);
      quota.pick.mockReturnValue('fixture-outside-pool');
      const calls = intercept(() => success(cohere, 'chat'));
      await run(adapter, 'chat');
      expect(calls).toEqual([A]);
    });
    it('deadline interrupts nested HTTP backoff without another outbound attempt', async () => {
      const adapter = await setup(cohere);
      vi.useFakeTimers();
      const calls = intercept(() => new Response('temporary failure', { status: 503 }));
      let outcome: unknown;
      const pending = run(adapter, 'chat', { timeoutMs: 20 }).catch(error => { outcome = error; });
      await vi.advanceTimersByTimeAsync(25);
      const atDeadline = outcome;
      await vi.runAllTimersAsync();
      await pending;
      expect(atDeadline).toMatchObject({ statusCode: 504 });
      expect(calls).toEqual([A]);
      expect(getCredentialPoolFailure(outcome)).toMatchObject({ attemptedKeys: 1, allKeysAttempted: false });
    });
    it('concurrent responses retain their outbound credential in quota hooks', async () => {
      quota.pick.mockReturnValueOnce(B).mockReturnValue(A);
      const adapter = await setup(cohere, [A, B]);
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      intercept(async key => {
        if (key === B) { entered(); await gate; }
        const response = success(cohere, 'chat');
        response.headers.set('fixture-account', key);
        return response;
      });
      const first = run(adapter, 'chat');
      await started;
      await run(adapter, 'chat');
      release();
      await first;
      const observed = quota.track.mock.calls.map(([record]) => [record.response.headers.get('fixture-account'), record.keyId]);
      expect(observed.length).toBeGreaterThanOrEqual(2);
      expect(observed.every(([outbound, tracked]) => outbound === tracked)).toBe(true);
    });
    it.each(['timeout', 'abort'] as const)('stream body %s is bounded after headers without replay', async reason => {
      const adapter = await setup(cohere);
      vi.useFakeTimers();
      const abort = new AbortController();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled = false;
      const calls = intercept(key => key === A ? new Response('spent', { status: 429 })
        : new Response(new ReadableStream<Uint8Array>({
          start(controller) { body = controller; },
          cancel() { cancelled = true; },
        })));
      let outcome: unknown;
      const pending = run(adapter, 'stream', { timeoutMs: 20, signal: abort.signal })
        .then(() => { outcome = 'resolved'; }, error => { outcome = error; });
      await vi.advanceTimersByTimeAsync(5);
      if (reason === 'abort') abort.abort();
      await vi.advanceTimersByTimeAsync(20);
      const atDeadline = outcome;
      if (!cancelled) {
        try { body.close(); }
        catch (error) { expect(error).toBeInstanceOf(TypeError); }
      }
      await pending;
      expect(atDeadline).toMatchObject({ statusCode: 504 });
      expect(cancelled).toBe(true);
      expect(calls).toEqual([A, B]);
      expect(getCredentialPoolFailure(atDeadline)).toEqual({
        poolSize: 3, attemptedKeys: 2, statuses: [429, 504], allKeysAttempted: false,
      });
    });
    it('consumer return cancels the upstream body and clears its budget timer', async () => {
      const adapter = await setup(cohere);
      vi.useFakeTimers();
      let cancelled = false;
      const frame = cohere ? 'data: {"delta":{"message":{"content":{"text":"partial"}}}}\n\n'
        : 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
      intercept(() => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(frame)); },
        cancel() { cancelled = true; },
      })));
      for await (const chunk of adapter.executeStream(chat(), { timeoutMs: 1000 })) {
        if (chunk.type === 'token') break;
      }
      expect(cancelled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
    it('never replays a stream after a delivered token, even for a key-scoped failure', async () => {
      const adapter = await setup(cohere);
      const error = Object.assign(new Error('fixture stream cut'), { statusCode: 429 });
      const frame = cohere ? 'data: {"delta":{"message":{"content":{"text":"partial"}}}}\n\n'
        : 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
      let pulls = 0;
      const calls = intercept(() => new Response(new ReadableStream({
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(frame));
          else controller.error(error);
        },
      })));
      const seen: StreamChunk[] = [];
      await expect((async () => {
        for await (const chunk of adapter.executeStream(chat())) seen.push(chunk);
      })()).rejects.toThrow('fixture stream cut');
      expect(seen.some(chunk => chunk.type === 'token' && chunk.data.content === 'partial')).toBe(true);
      expect(calls).toEqual([A]);
    });
  });
}
