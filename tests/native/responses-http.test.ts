import { test, expect } from 'bun:test';
import Fastify from 'fastify';
import { responsesRoutes } from '../../apps/gateway/src/routes/responses.routes.ts';
test('native real socket cancellation closes canonical SSE and does not use inject', async () => {
  // Bun can retain the idle loopback keep-alive socket after cancellation;
  // close the fixture's connections on teardown, after asserting cancellation.
  const app = Fastify({ forceCloseConnections: true }); let closed!: () => void;
  const canonicalClosed = new Promise<void>(resolve => closed = resolve);
  app.post('/v1/chat/completions', (_req, reply) => {
    reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.once('close', closed);
    reply.raw.write('data: {"choices":[{"index":0,"delta":{"content":"live"},"finish_reason":null}]}\n\n');
  });
  // Keep the bridge deadline above the cancellation assertion: a deadline
  // must not falsely satisfy caller-disconnect acceptance.
  await app.register(responsesRoutes, { timeoutMs: 10000 }); await app.listen({ host: '127.0.0.1', port: 0 });
  const originalInject = app.inject; app.inject = (() => { throw new Error('inject is forbidden for streaming'); }) as any;
  try {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${(app.server.address() as any).port}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', host: 'evil.invalid' }, body: JSON.stringify({ model: 'auto-free', input: 'hi', stream: true, store: false }), signal: controller.signal });
    const reader = response.body!.getReader(); const first = await reader.read(); expect(first.done).toBe(false);
    controller.abort(); await reader.cancel().catch(() => {});
    await Promise.race([canonicalClosed, new Promise((_, reject) => setTimeout(() => reject(new Error('canonical cancellation timeout')), 700))]);
  } finally { app.inject = originalInject; await app.close(); }
}, 20000);
