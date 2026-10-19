import { expect, test } from 'bun:test';
import Fastify from 'fastify';
import { chatRoutes } from '../../apps/gateway/src/routes/chat.routes.ts';

const keys = ['DMRX_UPSTREAM_STREAM_TIMEOUT_MS', 'DMRX_STREAM_TTFT_MS', 'DMRX_FALLBACK_TIMEOUT_MS'] as const;

test('provider deadline after partial output emits an error, not a clean stream ending', async () => {
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.DMRX_UPSTREAM_STREAM_TIMEOUT_MS = '100';
  process.env.DMRX_STREAM_TTFT_MS = '0';
  process.env.DMRX_FALLBACK_TIMEOUT_MS = '0';
  const app = Fastify({ forceCloseConnections: true });
  let attempts = 0;
  app.decorate('router', {
    getEffectiveCostFilter: () => 'free',
    getCandidates: () => [],
    route: async () => ({ plan: { primary: { providerId: 'fixture', modelId: 'fixture-model', score: 1 }, chain: [] } }),
  });
  app.decorate('getAdapter', () => ({
    executeStream: async function* () {
      attempts++;
      yield { type: 'token', data: { content: 'partial' }, index: 0 };
      await new Promise<void>(() => {});
    },
  }));
  try {
    await app.register(chatRoutes, { prefix: '/v1' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture socket');
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-cost-filter': 'free', 'x-compression': 'off' },
      body: JSON.stringify({ model: 'auto-smart', messages: [{ role: 'user', content: 'test' }], stream: true, temperature: 0, decompose: false }),
      signal: AbortSignal.timeout(5000),
    });
    const data = (await response.text()).split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
    const frames = data.filter(value => value !== '[DONE]').map(value => JSON.parse(value));
    expect(frames.some(frame => frame.error)).toBe(true);
    expect(frames.flatMap(frame => frame.choices ?? []).some(choice => choice.finish_reason === 'stop')).toBe(false);
    expect(data.filter(value => value === '[DONE]')).toHaveLength(1);
    expect(attempts).toBe(1);
  } finally {
    await app.close();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}, 20000);
