import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import type { UnifiedRequest } from '@dmr-x/core';

vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-key', registerKeys: () => {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse: () => {}, learnLimitFromError: () => {} }),
  parseLimitFromError: () => undefined,
}));
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
afterEach(() => { vi.restoreAllMocks(); });

for (const reason of ['abort', 'timeout'] as const) {
  it(`real local HTTP response closes upstream when its pending JSON body reaches ${reason}`, async () => {
    let closed!: () => void;
    let headersSeen!: () => void;
    const upstreamClosed = new Promise<void>(resolve => { closed = resolve; });
    const headersReceived = new Promise<void>(resolve => { headersSeen = resolve; });
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response.on('close', closed);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.flushHeaders();
      response.write('{"choices":[');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local fixture port');
    const adapter = new GenericOpenAIAdapter('fixture-http');
    await adapter.initialize({ baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture-key' });
    adapter.setKeys(['fixture-key']);
    adapter.onAfterSuccess(async (_context, response) => { headersSeen(); return response; });
    const caller = new AbortController();
    const request: UnifiedRequest = { modality: 'llm', model: 'fixture-model', stream: false,
      messages: [{ role: 'user', content: 'hello' }], metadata: {} };
    let closureTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = adapter.execute(request, { timeoutMs: reason === 'abort' ? 5000 : 3000, signal: caller.signal }).catch(error => error);
      await headersReceived;
      if (reason === 'abort') caller.abort();
      expect(await pending).toMatchObject({ statusCode: 504 });
      await Promise.race([upstreamClosed, new Promise<never>((_, reject) => {
        closureTimer = setTimeout(() => reject(new Error('Upstream socket remained open after cancellation')), 2000);
      })]);
      expect(requests).toBe(1);
    } finally {
      if (closureTimer !== undefined) clearTimeout(closureTimer);
      caller.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
