import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// This denial assertion models authenticated deployment, not the explicitly
// keyless local-mode policy inherited from a developer's test environment.
const savedLocalMode = vi.hoisted(() => {
  const previous = process.env.DMRX_LOCAL_MODE;
  process.env.DMRX_LOCAL_MODE = 'false';
  return previous;
});

const db = new DatabaseSync(':memory:');
vi.mock('@dmr-x/db', () => ({ getDb: () => db, MemoryCache: class { get() { return undefined; } set() {} } }));
vi.mock('@dmr-x/utils', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }, verifyApiKey: vi.fn(), hashApiKey: vi.fn() }));
vi.mock('headroom-ai', () => ({ HeadroomClient: class {} }));

import { compressionRoutes } from '../../apps/gateway/src/routes/compression.routes.js';

afterEach(() => { db.exec('DROP TABLE IF EXISTS settings; DROP TABLE IF EXISTS tenants; DROP TABLE IF EXISTS api_keys; DROP TABLE IF EXISTS request_logs; DROP TABLE IF EXISTS compression_cache;'); });

afterAll(() => {
  if (savedLocalMode === undefined) delete process.env.DMRX_LOCAL_MODE;
  else process.env.DMRX_LOCAL_MODE = savedLocalMode;
  db.close();
});

describe('compression route authorization', () => {
  it('does not allow an unauthenticated request to read global settings or leak its secret', async () => {
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT); INSERT INTO settings VALUES ('compression_config', '{\"enabled\":true,\"proxyUrl\":\"https://proxy.example\",\"apiKey\":\"sensitive\",\"reversible\":true,\"minTokensToCompress\":1}', datetime('now'));");
    const app = Fastify();
    await app.register(compressionRoutes);
    const response = await app.inject({ method: 'GET', url: '/compression/config' });
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain('sensitive');
    await app.close();
  });
});

describe('explicit keyless local-mode compatibility', () => {
  it('allows local config reads but still omits the configured secret', async () => {
    db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT); INSERT INTO settings VALUES ('compression_config', '{\"enabled\":true,\"apiKey\":\"local-secret-canary\",\"reversible\":true,\"minTokensToCompress\":1}', datetime('now'));");
    const previous = process.env.DMRX_LOCAL_MODE;
    process.env.DMRX_LOCAL_MODE = 'true';
    vi.resetModules();
    const app = Fastify();
    try {
      const { compressionRoutes: localRoutes } = await import('../../apps/gateway/src/routes/compression.routes.js');
      await app.register(localRoutes);
      const response = await app.inject({ method: 'GET', url: '/compression/config' });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('local-secret-canary');
      expect(response.json()).not.toHaveProperty('apiKey');
    } finally {
      await app.close();
      if (previous === undefined) delete process.env.DMRX_LOCAL_MODE;
      else process.env.DMRX_LOCAL_MODE = previous;
      vi.resetModules();
    }
  });
});
