import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

class PinnedAgent {
  constructor(readonly options: unknown) {}
}
const requests: Array<{ url: string; init: Record<string, unknown> }> = [];
const pinnedFetch = mock(async (url: string, init: Record<string, unknown>) => {
  requests.push({ url, init });
  return new Response('{}', { status: url.endsWith('/models') ? 404 : 200 });
});
mock.module('undici', () => ({ Agent: PinnedAgent, fetch: pinnedFetch }));
const { appFixture, reset, key, closeDatabase } = await import('./fixtures/provider-hotactivation-admin.js');
const originalFetch = globalThis.fetch;
const unpinnedFetch = mock(async () => { throw new Error('Unpinned global fetch must not serve this probe'); });
beforeEach(() => {
  reset();
  key('k1', 'fixture-key');
  requests.length = 0;
  unpinnedFetch.mockClear();
  globalThis.fetch = unpinnedFetch as unknown as typeof fetch;
});
afterAll(() => { globalThis.fetch = originalFetch; closeDatabase(); });

for (const [name, url, payload] of [
  ['specific credential', '/admin/providers/p1/keys/k1/test', undefined],
  ['provider', '/admin/providers/test', { provider_id: 'p1' }],
] as const) {
  test(`${name} connectivity probes use the pinned dispatcher on models and chat fallback`, async () => {
    const app = await appFixture();
    try {
      const response = await app.inject({ method: 'POST', url, payload });
      expect(response.statusCode).toBe(200);
      expect(requests.map(x => x.url)).toEqual([
        'https://fixture.invalid/v1/models', 'https://fixture.invalid/v1/chat/completions',
      ]);
      expect(requests[0]!.init.dispatcher).toBeInstanceOf(PinnedAgent);
      expect(requests[1]!.init.dispatcher).toBe(requests[0]!.init.dispatcher);
      expect(requests.every(x => x.init.redirect === 'error')).toBe(true);
      expect(unpinnedFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
      globalThis.fetch = originalFetch;
    }
  });
}
