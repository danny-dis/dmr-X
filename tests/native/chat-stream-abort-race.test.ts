import { expect, test } from 'bun:test';
import Fastify from 'fastify';
import { chatRoutes } from '../../apps/gateway/src/routes/chat.routes.ts';

const keys = ['DMRX_UPSTREAM_STREAM_TIMEOUT_MS', 'DMRX_STREAM_TTFT_MS', 'DMRX_FALLBACK_TIMEOUT_MS'] as const;

test('disconnect remains the abort cause when settlement crosses the provider deadline', async () => {
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.DMRX_UPSTREAM_STREAM_TIMEOUT_MS = '400';
  process.env.DMRX_STREAM_TTFT_MS = '0';
  process.env.DMRX_FALLBACK_TIMEOUT_MS = '0';
  const app = Fastify({ forceCloseConnections: true });
  let settled = 0;
  let released = 0;
  let attempts = 0;
  let errorWrites = 0;
  let telemetryErrors = 0;
  let upstreamSignal: AbortSignal | undefined;
  let beginSettlement!: () => void;
  let finishSettlement!: () => void;
  let finishRoute!: () => void;
  const settling = new Promise<void>(resolve => { beginSettlement = resolve; });
  const settlementBarrier = new Promise<void>(resolve => { finishSettlement = resolve; });
  const routeFinished = new Promise<void>(resolve => { finishRoute = resolve; });
  app.addHook('onRequest', async (_request, reply) => {
    const write = reply.raw.write.bind(reply.raw);
    reply.raw.write = ((chunk: unknown, ...args: unknown[]) => {
      if (String(chunk).includes('"type":"stream_error"')) errorWrites++;
      if (String(chunk).includes('[DONE]')) finishRoute();
      if (reply.raw.destroyed) return true;
      return (write as (...values: unknown[]) => boolean)(chunk, ...args);
    }) as typeof reply.raw.write;
  });
  app.decorate('recordTelemetryEvent', () => { telemetryErrors++; });
  app.decorate('router', {
    getEffectiveCostFilter: () => 'free',
    getCandidates: () => [],
    route: async () => ({ plan: {
      primary: { providerId: 'fixture', modelId: 'fixture-model', score: 1 },
      chain: [{ provider: { providerId: 'fallback', modelId: 'fallback-model', score: 1 }, trigger: 'error', waitMs: 0 }],
    } }),
  });
  app.decorate('quotaService', {
    checkQuota: async () => {},
    beginInferenceAttempt: async () => ({
      settle: async () => { settled++; beginSettlement(); await settlementBarrier; },
      release: async () => { released++; },
    }),
  });
  app.decorate('getAdapter', () => ({
    executeStream: async function* (_request: unknown, options?: { signal?: AbortSignal }) {
      attempts++;
      upstreamSignal = options?.signal;
      yield { type: 'token', data: { content: 'partial' }, index: 0 };
      await new Promise<void>(() => {});
    },
  }));
  const controller = new AbortController();
  try {
    await app.register(chatRoutes, { prefix: '/v1' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture socket');
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-cost-filter': 'free', 'x-compression': 'off' },
      body: JSON.stringify({ model: 'auto-smart', messages: [{ role: 'user', content: 'test' }], stream: true, temperature: 0, decompose: false }),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('partial');
    controller.abort();
    await reader.cancel().catch(() => {});
    await Promise.race([settling, Bun.sleep(1500).then(() => { throw new Error('Settlement did not start'); })]);
    expect(upstreamSignal?.reason?.message).toBe('Streaming caller disconnected');
    await Bun.sleep(500);
    finishSettlement();
    await Promise.race([routeFinished, Bun.sleep(1500).then(() => { throw new Error('Route did not finish'); })]);
    expect(settled).toBe(1);
    expect(released).toBe(0);
    expect(attempts).toBe(1);
    expect(errorWrites).toBe(0);
    expect(telemetryErrors).toBe(0);
  } finally {
    controller.abort();
    finishSettlement();
    await app.close();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}, 30000);
