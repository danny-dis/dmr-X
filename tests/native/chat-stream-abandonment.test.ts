import { expect, test } from 'bun:test';
import Fastify from 'fastify';
import { chatRoutes } from '../../apps/gateway/src/routes/chat.routes.ts';

test('disconnect finalizes accounting even when the provider iterator ignores abort', async () => {
  const app = Fastify({ forceCloseConnections: true });
  let settled = 0;
  let released = 0;
  let upstreamSignal: AbortSignal | undefined;
  let resolved!: () => void;
  const finalized = new Promise<void>(resolve => { resolved = resolve; });
  app.decorate('router', {
    getEffectiveCostFilter: () => 'free',
    getCandidates: () => [],
    route: async () => ({ plan: { primary: { providerId: 'fixture', modelId: 'fixture-model', score: 1 }, chain: [] } }),
  });
  app.decorate('quotaService', {
    checkQuota: async () => {},
    beginInferenceAttempt: async () => ({
      settle: async () => { settled++; resolved(); },
      release: async () => { released++; resolved(); },
    }),
  });
  app.decorate('getAdapter', () => ({
    executeStream: async function* (_request: unknown, options?: { signal?: AbortSignal }) {
      upstreamSignal = options?.signal;
      yield { type: 'token', data: { content: 'partial' }, index: 0 };
      await new Promise<void>(() => {});
    },
  }));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await app.register(chatRoutes, { prefix: '/v1' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture socket');
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-cost-filter': 'free', 'x-compression': 'off' },
      body: JSON.stringify({ model: 'auto-smart', messages: [{ role: 'user', content: 'test' }], stream: true, temperature: 0, decompose: false }),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    controller.abort();
    await reader.cancel().catch(() => {});
    await Promise.race([finalized, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Accounting was not finalized after disconnect')), 1500); })]);
    expect(upstreamSignal?.aborted).toBe(true);
    expect(settled).toBe(1);
    expect(released).toBe(0);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    await app.close();
  }
}, 30000);
