import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import type { StreamChunk } from '@dmr-x/core';
import { chatRoutes } from '../../apps/gateway/src/routes/chat.routes.ts';
import { createOpenAISSEIterator } from '../../services/adapters/src/stream-normalizer.ts';

const frame = (delta: unknown, reason: string | null = null, usage?: unknown) => `data: ${JSON.stringify({ id: 'upstream-id', model: 'upstream-model', choices: [{ index: 0, delta, finish_reason: reason }], ...(usage === undefined ? {} : { usage }) })}\n\n`;
const sentinel = 'data: [DONE]\n\n';
const usage = { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 };
type WireFrame = { choices?: Array<{ delta?: { content?: string; tool_calls?: unknown[] }; finish_reason?: string | null }>; usage?: unknown; error?: unknown };
function parse(wire: string) {
  const data = wire.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  return { frames: data.filter(value => value !== '[DONE]').map(value => JSON.parse(value) as WireFrame), sentinels: data.filter(value => value === '[DONE]').length };
}
async function fixture(primary: (signal?: AbortSignal) => AsyncIterable<StreamChunk>) {
  const app = Fastify({ logger: false, forceCloseConnections: true });
  const attempts: string[] = [];
  app.decorate('router', {
    getEffectiveCostFilter: () => 'free', getCandidates: () => [],
    route: async () => ({ plan: {
      primary: { providerId: 'fixture-primary', modelId: 'fixture-model', score: 1 },
      chain: [{ provider: { providerId: 'fixture-fallback', modelId: 'fallback-model', score: 0.9 }, trigger: 'error', waitMs: 0 }],
    } }),
  });
  app.decorate('getAdapter', (providerId: string) => ({
    executeStream: (_request: unknown, opts?: { signal?: AbortSignal }) => {
      attempts.push(providerId);
      return providerId === 'fixture-primary' ? primary(opts?.signal) : createOpenAISSEIterator(new Response(frame({ content: 'MUST_NOT_REPLAY' }, 'stop') + sentinel), { signal: opts?.signal });
    },
  }));
  await app.register(chatRoutes, { prefix: '/v1' });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture socket');
  const request = () => fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-cost-filter': 'free', 'x-compression': 'off' },
    body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'fixture' }], stream: true, temperature: 0, decompose: false }),
    signal: AbortSignal.timeout(10000),
  });
  return { app, attempts, request };
}

describe('actual normalizer to real chat route SSE serialization', () => {
  for (const prelude of ['', frame({ role: 'assistant' }), `data: ${JSON.stringify({ choices: [], usage })}\n\n`]) {
    for (const failure of ['data: {malformed\n\n', 'event: error\ndata: rejected\n\n', '']) {
      test(`pre-semantic failure falls back after ${JSON.stringify(prelude)} then ${JSON.stringify(failure)}`, async () => {
        const f = await fixture(signal => createOpenAISSEIterator(new Response(prelude + failure), { signal }));
        try {
          const response = await f.request(); const result = parse(await response.text());
          expect(response.status).toBe(200);
          expect(f.attempts).toEqual(['fixture-primary', 'fixture-fallback']);
          expect(result.frames.some(value => value.error)).toBe(false);
          expect(result.frames.flatMap(value => value.choices ?? []).map(value => value.delta?.content ?? '').join('')).toBe('MUST_NOT_REPLAY');
          expect(result.frames.flatMap(value => value.choices ?? []).filter(value => value.finish_reason != null).map(value => value.finish_reason)).toEqual(['stop']);
          expect(result.sentinels).toBe(1);
        } finally { await f.app.close(); }
      }, 20000);
    }
  }
  for (const reason of ['stop', 'length', 'tool_calls']) {
    test(`preserves ${reason} and usage through the real downstream route`, async () => {
      const delta = reason === 'tool_calls' ? { content: 'last', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'inspect', arguments: '{}' } }] } : { content: 'last' };
      const f = await fixture(signal => createOpenAISSEIterator(new Response(frame(delta, reason) + `data: ${JSON.stringify({ choices: [], usage })}\n\n` + sentinel), { signal }));
      try {
        const response = await f.request(); const result = parse(await response.text());
        expect(response.status).toBe(200);
        expect(result.frames.some(value => value.error)).toBe(false);
        expect(result.frames.flatMap(value => value.choices ?? []).filter(value => value.finish_reason != null).map(value => value.finish_reason)).toEqual([reason]);
        expect(result.frames.at(-1)?.usage).toEqual(usage);
        expect(result.frames.flatMap(value => value.choices ?? []).map(value => value.delta?.content ?? '').join('')).toBe('last');
        if (reason === 'tool_calls') expect(result.frames.some(value => value.choices?.[0].delta?.tool_calls?.length)).toBe(true);
        expect(result.sentinels).toBe(1);
        expect(f.attempts).toEqual(['fixture-primary']);
      } finally { await f.app.close(); }
    }, 20000);
  }
  for (const kind of ['text', 'tool'] as const) {
    for (const tail of ['data: {malformed\n\n' + sentinel, 'event: error\ndata: {"message":"failure"}\n\n', '', 'data: {"choices":']) {
      test(`never replays another provider after ${kind} output then ${JSON.stringify(tail)}`, async () => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const upstream = new ReadableStream<Uint8Array>({ start(control) { controller = control; } });
        const delta = kind === 'text' ? { content: 'PARTIAL' } : { tool_calls: [{ index: 0, id: 'PARTIAL', type: 'function', function: { name: 'inspect', arguments: '{' } }] };
        const f = await fixture(signal => createOpenAISSEIterator(new Response(upstream), { signal }));
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try {
          controller.enqueue(new TextEncoder().encode(frame(delta)));
          const response = await f.request(); reader = response.body!.getReader();
          const decoder = new TextDecoder(); let wire = '';
          // Release failure only after the client actually observes semantic output;
          // no timer races or synthetic loop stand in for the route's replay guard.
          while (!wire.includes('PARTIAL')) {
            const next = await reader.read();
            if (next.done) throw new Error('Route closed before first output');
            wire += decoder.decode(next.value, { stream: true });
          }
          if (tail) controller.enqueue(new TextEncoder().encode(tail));
          controller.close();
          while (true) { const next = await reader.read(); if (next.done) break; wire += decoder.decode(next.value, { stream: true }); }
          wire += decoder.decode();
          const result = parse(wire);
          expect(result.frames.some(value => value.error)).toBe(true);
          expect(result.frames.flatMap(value => value.choices ?? []).some(value => value.finish_reason != null)).toBe(false);
          expect(wire).not.toContain('MUST_NOT_REPLAY');
          expect(result.sentinels).toBe(1);
          expect(f.attempts).toEqual(['fixture-primary']);
        } finally {
          await reader?.cancel().catch(() => {});
          await f.app.close();
        }
      }, 20000);
    }
  }
});
