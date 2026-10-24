import { expect, test } from 'bun:test';
import type { StreamChunk } from '@dmr-x/core';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.ts';

const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`;
for (const kind of ['abort', 'deadline'] as const) {
  test(`actual GenericOpenAI credential stream cannot deliver buffered success after ${kind}`, async () => {
    let requests = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      if (new URL(request.url).pathname !== '/v1/chat/completions') return new Response('not found', { status: 404 });
      requests++;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(frame('first') + frame('buffered') + frame('third') + 'data: [DONE]\n\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } });
    } });
    const adapter = new GenericOpenAIAdapter(`owned-buffered-${kind}`);
    const controller = new AbortController();
    let iterator: AsyncIterator<StreamChunk> | undefined;
    try {
      await adapter.initialize({ baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'owned-fixture-only' });
      iterator = adapter.executeStream({ modality: 'llm', model: 'owned-model', messages: [{ role: 'user', content: 'owned fixture' }] }, {
        signal: controller.signal, timeoutMs: kind === 'deadline' ? 1000 : 5000,
      })[Symbol.asyncIterator]();
      const first = await iterator.next(); expect(first.value?.type).toBe('token');
      if (kind === 'abort') controller.abort();
      else await new Promise(resolve => setTimeout(resolve, 1100));
      const remaining: StreamChunk[] = [];
      let failure: unknown;
      try {
        while (true) { const next = await iterator.next(); if (next.done) break; remaining.push(next.value); }
      } catch (error) { failure = error; }
      expect(remaining).toEqual([]);
      expect(failure).toMatchObject({ statusCode: 504 });
      expect(requests).toBe(1);
    } finally {
      await iterator?.return?.();
      await adapter.dispose();
      await server.stop(true);
    }
  }, 10000);
}
