import { describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import type { ServerResponse } from 'node:http';
import { anthropicRoutes } from '../../apps/gateway/src/routes/anthropic.routes.ts';
import { streamPlannedAnthropicProviders } from '../../apps/gateway/src/lib/anthropic-provider-stream.ts';
import { waitForStreamingWork } from '../../apps/gateway/src/lib/streaming-lifecycle.ts';
import type { RoutingPlan, StreamChunk, UnifiedRequest } from '@dmr-x/core';

type PrimaryStream = (request: UnifiedRequest, signal: AbortSignal) => AsyncIterable<StreamChunk>;
async function* healthy(): AsyncGenerator<StreamChunk> {
  yield { type: 'token', data: { content: 'FALLBACK_OK' }, index: 0 };
  yield { type: 'done', data: { finishReason: 'length', usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }, index: 1 };
}

async function fixture(primary: PrimaryStream = async function* () { yield* []; throw new Error('fixture provider unavailable before output'); }, missingPrimary = false) {
  const app = Fastify({ logger: false, forceCloseConnections: true });
  const attempts: string[] = [];
  const requests: UnifiedRequest[] = [];
  const signals: AbortSignal[] = [];
  const responses: ServerResponse[] = [];
  let errorWrites = 0;
  app.addHook('onRequest', async (_request, reply) => {
    responses.push(reply.raw);
    const write = reply.raw.write.bind(reply.raw);
    reply.raw.write = ((chunk: unknown, ...args: unknown[]) => {
      if (String(chunk).includes('event: error')) errorWrites++;
      return (write as (...values: unknown[]) => boolean)(chunk, ...args);
    }) as typeof reply.raw.write;
  });
  app.decorate('router', {
    getCandidates: () => [],
    route: async () => ({ plan: {
      primary: { providerId: 'unavailable', modelId: 'primary-model', adapterType: 'fixture', score: 1 },
      chain: [{ provider: { providerId: 'healthy', modelId: 'fallback-model', adapterType: 'fixture', score: 0.9 }, trigger: 'error', waitMs: 0 }],
      timeoutMs: 5000,
      maxRetries: 1,
    } satisfies RoutingPlan }),
  });
  app.decorate('getAdapter', (providerId: string) => missingPrimary && providerId === 'unavailable' ? undefined : ({
    executeStream: async function* (request: UnifiedRequest, options: { signal: AbortSignal }): AsyncGenerator<StreamChunk> {
      attempts.push(providerId);
      requests.push(request);
      signals.push(options.signal);
      if (providerId === 'unavailable') yield* primary(request, options.signal);
      else yield* healthy();
    },
  }));
  await app.register(anthropicRoutes, { prefix: '/v1' });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture socket');
  const request = (signal = AbortSignal.timeout(10000)) => fetch(`http://127.0.0.1:${address.port}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cost-filter': 'free' },
    body: JSON.stringify({ model: 'auto-coding', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'test' }], tools: [{ name: 'inspect', input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: 'inspect' }, stop_sequences: ['END'], temperature: 0.2 }),
    signal,
  });
  return { app, attempts, requests, signals, responses, request, errorWrites: () => errorWrites };
}

describe('Anthropic provider fallback before stream output', () => {
  test('tries the planned fallback when the primary fails before producing output', async () => {
    const f = await fixture();
    try {
      const response = await f.request();
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain('FALLBACK_OK');
      expect(body).toContain('event: message_stop');
      expect(body).not.toContain('event: error');
      expect(f.attempts).toEqual(['unavailable', 'healthy']);
      expect(f.requests.map(request => request.model)).toEqual(['primary-model', 'fallback-model']);
      expect(f.requests[1]).toEqual({ ...f.requests[0], model: 'fallback-model' });
      expect(f.requests[1].metadata.costFilter).toBe('free');
      expect(f.requests[1].tools?.[0].function.name).toBe('inspect');
      expect(f.requests[1].tool_choice).toEqual({ type: 'function', function: { name: 'inspect' } });
      expect(body).toContain('"model":"fallback-model"');
      expect(body).toContain('"stop_reason":"max_tokens"');
      expect(body).toContain('"input_tokens":3,"output_tokens":1');
      expect(f.signals.every(signal => signal.aborted)).toBe(true);
    } finally { await f.app.close(); }
  }, 20000);

  test('buffers metadata until a surviving attempt has semantic output and opens one envelope', async () => {
    const f = await fixture(async function* () {
      yield { type: 'token', data: { role: 'assistant', content: '', tool_calls: [] }, index: 0 };
      throw new Error('fixture metadata-only failure');
    });
    try {
      const body = await (await f.request()).text();
      expect(body).toContain('FALLBACK_OK');
      expect(body.match(/event: message_start\n/g)).toHaveLength(1);
      expect(body).toContain('"model":"fallback-model"');
      expect(body).not.toContain('"model":"primary-model"');
      expect(body).not.toContain('event: error');
      expect(f.attempts).toEqual(['unavailable', 'healthy']);
    } finally { await f.app.close(); }
  });

  test('does not turn EOF after partial output into a successful terminal message', async () => {
    const f = await fixture(async function* () {
      yield { type: 'token', data: { content: 'PARTIAL' }, index: 0 };
    });
    try {
      const body = await (await f.request()).text();
      expect(body).toContain('PARTIAL');
      expect(body).toContain('event: error');
      expect(body).not.toContain('event: message_stop');
      expect(body).not.toContain('event: message_delta');
      expect(f.attempts).toEqual(['unavailable']);
    } finally { await f.app.close(); }
  });

  for (const content of ['text', 'tool'] as const) {
    test(`does not retry after partial ${content} output followed by an error chunk`, async () => {
      const f = await fixture(async function* () {
        yield { type: 'token', data: content === 'text' ? { content: 'PARTIAL' } : {
          tool_calls: [{ index: 0, id: 'call_1', function: { name: 'inspect', arguments: '{' } }],
        }, index: 0 };
        yield { type: 'error', data: { message: 'fixture-private-provider-detail' }, index: 1 };
      });
      try {
        const body = await (await f.request()).text();
        expect(body).toContain('"model":"primary-model"');
        expect(body.match(/event: error\n/g)).toHaveLength(1);
        expect(body).not.toContain('fixture-private-provider-detail');
        expect(body).not.toContain('FALLBACK_OK');
        expect(body).not.toContain('event: message_stop');
        expect(f.attempts).toEqual(['unavailable']);
      } finally { await f.app.close(); }
    });
  }

  test('retries an explicit error chunk before semantic output without exposing its message', async () => {
    const f = await fixture(async function* () {
      yield { type: 'error', data: { message: 'fixture-private-provider-detail' }, index: 0 };
    });
    try {
      const body = await (await f.request()).text();
      expect(body).toContain('FALLBACK_OK');
      expect(body).not.toContain('fixture-private-provider-detail');
      expect(body).not.toContain('event: error');
      expect(f.attempts).toEqual(['unavailable', 'healthy']);
    } finally { await f.app.close(); }
  });

  test('tries the planned fallback when the primary adapter is absent', async () => {
    const f = await fixture(undefined, true);
    try {
      const body = await (await f.request()).text();
      expect(body).toContain('FALLBACK_OK');
      expect(f.attempts).toEqual(['healthy']);
      expect(body.match(/event: message_start\n/g)).toHaveLength(1);
    } finally { await f.app.close(); }
  });

  test('treats EOF before semantic output as failure and tries the planned fallback', async () => {
    const f = await fixture(async function* () { yield { type: 'token', data: { role: 'assistant' }, index: 0 }; });
    try {
      const body = await (await f.request()).text();
      expect(body).toContain('FALLBACK_OK');
      expect(body.match(/event: message_start\n/g)).toHaveLength(1);
      expect(f.attempts).toEqual(['unavailable', 'healthy']);
    } finally { await f.app.close(); }
  });

  for (const content of ['text', 'tool'] as const) {
    test(`does not retry after partial ${content} output followed by a thrown error`, async () => {
      const f = await fixture(async function* () {
        yield { type: 'token', data: content === 'text' ? { content: 'PARTIAL' } : {
          tool_calls: [{ index: 0, id: 'call_1', function: { name: 'inspect', arguments: '{' } }],
        }, index: 0 };
        throw new Error('fixture-private-provider-detail');
      });
      try {
        const body = await (await f.request()).text();
        expect(body.match(/event: error\n/g)).toHaveLength(1);
        expect(body).not.toContain('fixture-private-provider-detail');
        expect(body).not.toContain('event: message_stop');
        expect(f.attempts).toEqual(['unavailable']);
      } finally { await f.app.close(); }
    });
  }

  for (const partial of [false, true]) {
    test(`client disconnect unblocks an ignored pending read without fallback or error writes (partial=${partial})`, async () => {
      let started!: () => void;
      const reading = new Promise<void>(resolve => { started = resolve; });
      const f = await fixture(async function* () {
        if (partial) yield { type: 'token', data: { content: 'PARTIAL' }, index: 0 };
        started();
        await new Promise<void>(() => {});
      });
      const controller = new AbortController();
      try {
        const pending = f.request(controller.signal).catch(() => undefined);
        await waitForStreamingWork(reading, Date.now() + 3000);
        controller.abort();
        const response = await pending;
        await response?.body?.cancel().catch(() => {});
        const limit = Date.now() + 1500;
        while (Date.now() < limit && f.responses[0].listeners('close').some(fn => fn.name === 'onDisconnect')) await Bun.sleep(10);
        expect(f.signals[0].aborted).toBe(true);
        expect(f.responses[0].listeners('close').some(fn => fn.name === 'onDisconnect')).toBe(false);
        expect(f.attempts).toEqual(['unavailable']);
        expect(f.errorWrites()).toBe(0);
      } finally { controller.abort(); await f.app.close(); }
    }, 10000);
  }
});

test('helper aborts and requests iterator cleanup before resolving the next planned adapter', async () => {
  const order: string[] = [];
  const request: UnifiedRequest = { modality: 'llm' as UnifiedRequest['modality'], stream: true, metadata: { costFilter: 'free' } };
  const stream = streamPlannedAnthropicProviders({
    request,
    candidates: [{ providerId: 'first', modelId: 'one' }, { providerId: 'second', modelId: 'two' }],
    signal: new AbortController().signal,
    resolveAdapter: providerId => {
      order.push(`resolve:${providerId}`);
      if (providerId === 'second') return { executeStream: healthy };
      return { executeStream: (_request, { signal }) => {
        signal.addEventListener('abort', () => order.push('abort:first'), { once: true });
        return { [Symbol.asyncIterator]: () => ({
          next: async () => { throw new Error('fixture first failure'); },
          return: async () => { order.push('return:first'); return { done: true as const, value: undefined }; },
        }) };
      } };
    },
  });
  for await (const _frame of stream) { /* Consume the independently injected stream. */ }
  expect(order).toEqual(['resolve:first', 'abort:first', 'return:first', 'resolve:second']);
});

test('helper preserves buffered metadata and the exact terminal reason and usage, without reading past done', async () => {
  const chunks: StreamChunk[] = [
    { type: 'token', data: { role: 'assistant' }, index: 0 },
    { type: 'token', data: { content: 'OK' }, index: 1 },
    { type: 'done', data: { finishReason: 'length', usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } }, index: 2 },
  ];
  let closed = false;
  const output = await Array.fromAsync(streamPlannedAnthropicProviders({
    request: { modality: 'llm' as UnifiedRequest['modality'], stream: true, metadata: {} },
    candidates: [{ providerId: 'only', modelId: 'concrete' }], signal: new AbortController().signal,
    resolveAdapter: () => ({ executeStream: async function* () {
      try { yield* chunks; throw new Error('must not read past terminal chunk'); }
      finally { closed = true; }
    } }),
  }));
  expect(output.map(frame => frame.chunk)).toEqual(chunks);
  expect(output.every(frame => frame.modelId === 'concrete')).toBe(true);
  expect(output[2].chunk).toBe(chunks[2]);
  expect(closed).toBe(true);
});

test('absolute helper budget unblocks an ignored read, aborts upstream and never expands or retries the plan', async () => {
  const attempts: string[] = [];
  let signal: AbortSignal | undefined;
  let returned = false;
  const stream = streamPlannedAnthropicProviders({
    request: { modality: 'llm' as UnifiedRequest['modality'], stream: true, metadata: {} },
    candidates: [{ providerId: 'first', modelId: 'one' }, { providerId: 'second', modelId: 'two' }],
    signal: new AbortController().signal, deadline: Date.now() + 100,
    resolveAdapter: providerId => {
      attempts.push(providerId);
      return { executeStream: (_request, options) => {
        signal = options.signal;
        return { [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<StreamChunk>>(() => {}),
          return: async () => { returned = true; return { done: true as const, value: undefined }; },
        }) };
      } };
    },
  });
  await expect(stream.next()).rejects.toThrow('deadline exceeded');
  expect(attempts).toEqual(['first']);
  expect(signal?.aborted).toBe(true);
  expect(returned).toBe(true);
});
