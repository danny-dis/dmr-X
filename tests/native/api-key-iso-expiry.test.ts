import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

const directory = mkdtempSync(join(tmpdir(), 'dmrx-iso-expiry-'));
const marker = 'dmrx-auth-expiry-fixture';
writeFileSync(join(directory, '.owner'), marker);
const prior = { data: process.env.DMRX_DATA_DIR, db: process.env.DMRX_DB_PATH, local: process.env.DMRX_LOCAL_MODE, admin: process.env.DMRX_ADMIN_API_KEY };
process.env.DMRX_DATA_DIR = directory;
delete process.env.DMRX_DB_PATH;
process.env.DMRX_LOCAL_MODE = 'false';
process.env.DMRX_ADMIN_API_KEY = 'fixture-not-a-real-admin-key-0000000000000000';
const { initDb, getDb, closeDb } = await import('@dmr-x/db');
const { hashApiKey, hashApiKeyWithSalt } = await import('@dmr-x/utils');
const { authMiddleware } = await import('../../apps/gateway/src/middleware/auth.middleware.js');
const { validateRoutes } = await import('../../apps/gateway/src/routes/validate.routes.js');
const app = Fastify({ logger: false });

beforeAll(async () => {
  await initDb();
  getDb().prepare('INSERT INTO tenants (id, name) VALUES (?, ?)').run('expiry-tenant', 'Expiry fixture');
  await authMiddleware(app);
  await validateRoutes(app);
  app.get('/v1/expiry-probe', async () => ({ authenticated: true }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
  if (prior.data === undefined) delete process.env.DMRX_DATA_DIR; else process.env.DMRX_DATA_DIR = prior.data;
  if (prior.db === undefined) delete process.env.DMRX_DB_PATH; else process.env.DMRX_DB_PATH = prior.db;
  if (prior.local === undefined) delete process.env.DMRX_LOCAL_MODE; else process.env.DMRX_LOCAL_MODE = prior.local;
  if (prior.admin === undefined) delete process.env.DMRX_ADMIN_API_KEY; else process.env.DMRX_ADMIN_API_KEY = prior.admin;
  expect(readFileSync(join(directory, '.owner'), 'utf8')).toBe(marker);
  rmSync(directory, { recursive: true });
});

for (const legacy of [false, true]) {
 for (const endpoint of ['/v1/expiry-probe', '/validate']) {
  for (const state of ['expired-iso', 'future-iso', 'expired-sqlite', 'future-sqlite', 'none', 'invalid'] as const) {
    test(`${endpoint} ${legacy ? 'legacy fallback' : 'indexed lookup'} enforces ${state} expiration chronologically`, async () => {
      const db = getDb();
      const clock = db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 second') AS past, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+1 hour') AS future").get() as { past: string; future: string };
      const expires = state === 'none' ? null : state === 'invalid' ? 'not-a-date' : state.startsWith('expired') ? clock.past : clock.future;
      const value = expires && state.endsWith('sqlite') ? expires.replace('T', ' ').replace('Z', '') : expires;
      const id = `${legacy}-${state}-${endpoint}`;
      const rawKey = `fixture-expiry-${id}`;
      db.prepare('INSERT INTO api_keys (id, tenant_id, key_hash, key_lookup_hash, expires_at, is_active) VALUES (?, ?, ?, ?, ?, 1)')
        .run(id, 'expiry-tenant', hashApiKeyWithSalt(rawKey), legacy ? null : hashApiKey(rawKey), value);
      const response = await app.inject({ method: 'GET', url: endpoint, headers: { authorization: `Bearer ${rawKey}` } });
      expect(response.statusCode).toBe(state.startsWith('expired') || state === 'invalid' ? 401 : 200);
    });
  }
 }
}

test('validate rejects a long admin token with only its first 256 bytes matching', async () => {
  const initial = process.env.DMRX_ADMIN_API_KEY;
  process.env.DMRX_ADMIN_API_KEY = 'a'.repeat(256) + '-correct-tail';
  try {
    const response = await app.inject({ method: 'GET', url: '/validate', headers: { authorization: `Bearer ${'a'.repeat(256)}-wrong-tail` } });
    expect(response.statusCode).toBe(401);
  } finally {
    process.env.DMRX_ADMIN_API_KEY = initial;
  }
});

test('validate still accepts an exact long admin token', async () => {
  const initial = process.env.DMRX_ADMIN_API_KEY;
  const token = 'b'.repeat(256) + '-correct-tail';
  process.env.DMRX_ADMIN_API_KEY = token;
  try {
    const response = await app.inject({ method: 'GET', url: '/validate', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ valid: true, type: 'admin' });
  } finally {
    process.env.DMRX_ADMIN_API_KEY = initial;
  }
});
