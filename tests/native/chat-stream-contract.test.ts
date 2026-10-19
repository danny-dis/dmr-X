import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { chatRoutes } from '../../apps/gateway/src/routes/chat.routes.ts';
import type { StreamChunk } from '@dmr-x/core';

type Frame = { choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>; error?: unknown; usage?: unknown };
const token = (content: string): StreamChunk => ({ type: 'token', data: { content }, index: 0 });
const done = (finishReason?: string): StreamChunk => ({ type: 'done', data: { finishReason, usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }, index: 1 });

async function fixture(make: (signal?: AbortSignal) => AsyncIterable<StreamChunk>) {
  const app = Fastify({ logger: false, forceCloseConnections: true });
  let attempts = 0;
  app.decorate('router', {
    getEffectiveCostFilter: () => 'free',
    getCandidates: () => [],
    route: async () => ({ plan: { primary: { providerId: 'fixture', modelId: 'fixture-model', score: 1 }, chain: [] } }),
  });
  app.decorate('getAdapter', () => ({ executeStream: (_request: unknown, opts?: { signal?: AbortSignal }) => { attempts++; return make(opts?.signal); } }));
  await app.register(chatRoutes, { prefix: '/v1' });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture socket');
  const url = `http://127.0.0.1:${address.port}/v1/chat/completions`;
  const request = (signal = AbortSignal.timeout(10000)) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cost-filter': 'free', 'x-compression': 'off' }, body: JSON.stringify({ model: 'auto-smart', messages: [{ role: 'user', content: 'test' }], stream: true, temperature: 0, decompose: false }), signal });
  return { app, request, attempts: () => attempts };
}
function parse(body: string): { frames: Frame[]; sentinels: number } {
  const data = body.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  return { frames: data.filter(line => line !== '[DONE]').map(line => JSON.parse(line)), sentinels: data.filter(line => line === '[DONE]').length };
}

describe('native chat streaming completion contract', () => {
  for (const reason of ['stop', 'length', 'content_filter', 'tool_calls']) {
    test(`preserves upstream ${reason} terminal reason and usage`, async () => {
      const f = await fixture(async function* () { yield token('1, '); yield done(reason); });
      try {
        const response = await f.request(); const result = parse(await response.text());
        expect(response.status).toBe(200);
        expect(result.frames.flatMap(frame => frame.choices ?? []).filter(choice => choice.finish_reason != null).map(choice => choice.finish_reason)).toEqual([reason]);
        expect(result.frames.at(-1)?.usage).toEqual({ prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 });
        expect(result.sentinels).toBe(1); expect(f.attempts()).toBe(1);
      } finally { await f.app.close(); }
    }, 20000);
  }
  test('surfaces EOF after partial output instead of pretending success', async () => {
    const f = await fixture(async function* () { yield token('partial'); });
    try {
      const result = parse(await (await f.request()).text());
      expect(result.frames.some(frame => frame.error)).toBe(true);
      expect(result.frames.flatMap(frame => frame.choices ?? []).some(choice => choice.finish_reason === 'stop')).toBe(false);
      expect(result.sentinels).toBe(1); expect(f.attempts()).toBe(1);
    } finally { await f.app.close(); }
  }, 20000);
  test('does not disguise an error after many content fragments as successful completion', async () => {
    const f = await fixture(async function* () {
      for (let i = 0; i < 105; i++) yield token('x');
      yield { type: 'error', data: { code: 'upstream_error', message: 'interrupted before finish' }, index: 105 };
    });
    try {
      const result = parse(await (await f.request()).text());
      expect(result.frames.some(frame => frame.error)).toBe(true);
      expect(result.frames.flatMap(frame => frame.choices ?? []).some(choice => choice.finish_reason === 'stop')).toBe(false);
      expect(f.attempts()).toBe(1);
    } finally { await f.app.close(); }
  }, 20000);
  test('cancelling the response aborts the active upstream provider', async () => {
    let aborted!: () => void;
    const upstreamAborted = new Promise<void>(resolve => { aborted = resolve; });
    const f = await fixture(async function* (signal) {
      const stopped = new Promise<void>(resolve => {
        if (signal?.aborted) { aborted(); resolve(); return; }
        signal?.addEventListener('abort', () => { aborted(); resolve(); }, { once: true });
      });
      yield token('first'); await stopped;
    });
    try {
      const controller = new AbortController(); const response = await f.request(controller.signal);
      const reader = response.body!.getReader(); expect((await reader.read()).done).toBe(false);
      controller.abort(); await reader.cancel().catch(() => {});
      await Promise.race([upstreamAborted, new Promise((_, reject) => setTimeout(() => reject(new Error('provider was not aborted')), 1000))]);
      expect(f.attempts()).toBe(1);
    } finally { await f.app.close(); }
  }, 20000);
});
