// Runs under the pinned Bun executable; install observation BEFORE product imports.
import { appendFileSync } from 'node:fs';
const { DMRX_FIXTURE_ORIGIN: origin, DMRX_FIXTURE_TRACE: trace, DMRX_FIXTURE_MODE: mode } = process.env;
const originalFetch = globalThis.fetch;
globalThis.fetch = async function(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const allowed = url.origin === origin && (
    url.pathname.startsWith('/v1/') ||
    ((mode === 'enabled' || mode === 'config-enabled') && url.pathname === '/authorized/models')
  );
  appendFileSync(trace, JSON.stringify({ type: 'fetch', origin: url.origin, path: url.pathname, allowed }) + '\n');
  if (!allowed) throw new Error('Owned fixture: unexpected outbound fetch attempt');
  if (url.origin === origin && url.pathname === '/v1/agents') {
    const { getDb } = await import('../../packages/db/dist/index.js');
    const rows = getDb().prepare('SELECT model_id FROM model_profiles ORDER BY model_id').all();
    appendFileSync(trace, JSON.stringify({ type: 'catalog', models: rows.map(row => row.model_id) }) + '\n');
  }
  return originalFetch(input, init);
};
if (mode !== 'default-catalog') {
  const { PROVIDER_CATALOG } = await import('../../services/registry/dist/provider-catalog.js');
  const template = PROVIDER_CATALOG.find(p => p.id === 'openai');
  // Synthetic catalog only; real provider keys, URLs and databases are never copied.
  PROVIDER_CATALOG.splice(0, PROVIDER_CATALOG.length, ...['authorized', 'unrequested', 'empty-unrequested'].map(id => ({
    ...template, id: `fixture-${id}`, name: `Fixture ${id}`, envKey: id === 'authorized' ? 'DMRX_FIXTURE_PROVIDER_KEY' : '',
    baseUrl: `${origin}/${id}`, models: id === 'empty-unrequested' ? [] : [{
      id: `static-${id}`, modalities: ['llm'], capabilities: ['streaming'],
      specializations: ['general'], contextWindow: 8192, maxOutputTokens: 1024,
      inputCostPer1M: 0, outputCostPer1M: 0,
    }],
  })));
}
appendFileSync(trace, JSON.stringify({ type: 'import', entrypoint: new URL('../../services/mcp-server/dist/index.js', import.meta.url).href }) + '\n');
await import('../../services/mcp-server/dist/index.js');
