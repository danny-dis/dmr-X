import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

type FixtureToken = string & { readonly __fixtureToken: unique symbol };
const tokens = Object.freeze({
  tenant: 'dmr-compression-http-tenant-fixture-only' as FixtureToken,
  tenantAdmin: 'dmr-compression-http-tenant-admin-fixture-only' as FixtureToken,
  globalAdmin: 'compression-http-global-admin-fixture-only' as FixtureToken,
  wrong: 'compression-http-wrong-fixture-only' as FixtureToken,
});
let active = false;

/** Dedicated test process only; no Vitest dependency, dotenv, or gateway bootstrap. */
export async function createFixture(options: { scratchRoot?: string; onStage?: (stage: string) => void } = {}) {
  if (active) throw new Error('Compression HTTP fixture already owns this process');
  const globals = globalThis as typeof globalThis & { __dmrxSqlDb?: unknown; __dmrxDbInit?: unknown };
  if (globals.__dmrxSqlDb || globals.__dmrxDbInit) throw new Error('Refusing to replace an existing DB singleton');
  const scratch = options.scratchRoot ?? tmpdir();
  mkdirSync(scratch, { recursive: true });
  const dataDir = mkdtempSync(join(scratch, 'compression-http-'));
  const id = `compression-http-${randomUUID()}`;
  const ids = { tenant: `${id}-tenant`, tenantKey: `${id}-key`, tenantAdminKey: `${id}-admin-key`,
    provider: `${id}-provider`, modelA: 'fixture-a', modelB: 'fixture-b' };
  const privateFacts = { configKey: 'compression-http-config-secret-fixture-only',
    providerKey: 'compression-http-provider-secret-fixture-only', pool: `${id}-private-pool`,
    scope: `${id}-private-organization`, observationKey: `${id}-private-observation-key` };
  const fingerprint = createHash('sha256').update(privateFacts.observationKey).digest('hex').slice(0, 16);
  const upstreamAttempts: string[] = [];
  const trap = createServer((_req, res) => { upstreamAttempts.push('configured-proxy'); res.writeHead(503); res.end(); });
  let app: FastifyInstance | undefined;
  let dbModule: typeof import('@dmr-x/db') | undefined;
  let auth: typeof import('../../apps/gateway/src/middleware/auth.middleware.js') | undefined;
  let quota: typeof import('@dmr-x/quota') | undefined;
  const nativeFetch = globalThis.fetch;
  let address = '';
  const guardedFetch: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!address || url.origin !== address) {
      upstreamAttempts.push('blocked-fetch');
      return Promise.reject(new Error('Fixture forbids non-application fetches'));
    }
    return nativeFetch(input, init);
  };
  const overrides: Record<string, string | undefined> = {
    NODE_ENV: 'test', LOG_LEVEL: 'silent', DMRX_DATA_DIR: dataDir, DMRX_DB_PATH: join(dataDir, 'data.db'),
    DMRX_ENCRYPTION_KEY: undefined, DMRX_LOCAL_MODE: 'false', DMRX_DEPLOYMENT_MODE: 'selfhosted',
    DMRX_ADMIN_API_KEY: tokens.globalAdmin, DMRX_PER_KEY_RATE_LIMIT: '1000',
    ANTHROPIC_API_KEY: 'compression-http-anthropic-fixture-only', HEADROOM_PROXY_URL: undefined,
  };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  let closed = false;
  let ownsDb = false;
  active = true;
  const close = async () => {
    if (closed) return;
    closed = true;
    const errors: unknown[] = [];
    for (const cleanup of [
      async () => { await app?.close(); },
      async () => { trap.closeAllConnections(); if (trap.listening) await new Promise<void>((ok, fail) =>
        trap.close(error => error ? fail(error) : ok())); },
      async () => { if (quota) { quota.quotaService.getCapacityManager().stopSweep();
        quota.quotaService.configureCapacityStore(new quota.SQLiteCapacityStore()); } },
      async () => { if (ownsDb) await dbModule?.closeDb(); },
    ]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    globalThis.fetch = nativeFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    auth?.refreshAdminKey();
    active = false;
    if (!globals.__dmrxSqlDb) {
      try { rmSync(dataDir, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Compression HTTP fixture cleanup failed');
  };
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    globalThis.fetch = guardedFetch;
    await new Promise<void>((ok, fail) => {
      trap.once('error', fail);
      trap.listen(0, '127.0.0.1', () => { trap.removeListener('error', fail); ok(); });
    });
    const proxyUrl = `http://127.0.0.1:${(trap.address() as { port: number }).port}`;
    process.env.HEADROOM_PROXY_URL = proxyUrl;
    options.onStage?.('db-import');
    dbModule = await import('@dmr-x/db');
    if (globals.__dmrxSqlDb || globals.__dmrxDbInit) throw new Error('DB initialized before fixture ownership');
    ownsDb = true;
    options.onStage?.('db-init');
    const db = await dbModule.initDb(); // Current production migrations and native runtime driver.
    options.onStage?.('db-ready');
    const { hashApiKey, hashApiKeyWithSalt } = await import('@dmr-x/utils');
    options.onStage?.('auth-import');
    auth = await import('../../apps/gateway/src/middleware/auth.middleware.js');
    options.onStage?.('auth-ready');
    if (auth.LOCAL_MODE || auth.DEPLOYMENT_MODE !== 'selfhosted') {
      throw new Error('Auth was already frozen in another mode; use a fresh isolated worker');
    }
    auth.refreshAdminKey();
    if (auth.cachedAdminKey !== tokens.globalAdmin) throw new Error('Fixture admin key was not installed');
    const tenantHash = hashApiKeyWithSalt(tokens.tenant);
    const adminHash = hashApiKeyWithSalt(tokens.tenantAdmin);
    db.transaction(() => {
      db.prepare('INSERT INTO tenants (id,name,compression_enabled,compression_algorithm,compression_reversible) VALUES (?,?,1,?,1)')
        .run(ids.tenant, 'Compression HTTP fixture', 'rtk');
      for (const [keyId, key, salted, role] of [
        [ids.tenantKey, tokens.tenant, tenantHash, 'developer'],
        [ids.tenantAdminKey, tokens.tenantAdmin, adminHash, 'admin'],
      ]) db.prepare(`INSERT INTO api_keys (id,tenant_id,name,key_hash,key_lookup_hash,role,is_active,
          compression_enabled,compression_algorithm,compression_reversible) VALUES (?,?,?,?,?,?,1,1,'caveman',1)`)
        .run(keyId, ids.tenant, keyId, salted, hashApiKey(key), role);
      db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('compression_config', JSON.stringify({
        enabled: true, engine: 'headroom', reversible: true, minTokensToCompress: 1,
        proxyUrl, apiKey: privateFacts.configKey,
      }));
      db.prepare(`INSERT INTO compression_cache (id,original_content,expires_at,tenant_id,api_key_id)
        VALUES (?,?,?, ?,?)`).run(`${id}-original`, 'fixture-original-must-not-change',
        '2999-01-01T00:00:00.000Z', ids.tenant, ids.tenantKey);
      db.prepare('INSERT INTO providers (id,name,adapter_type,base_url,config) VALUES (?,?,?,?,?)')
        .run(ids.provider, ids.provider, 'generic-openai', proxyUrl,
          JSON.stringify({ apiKey: privateFacts.providerKey, quotaPool: privateFacts.pool }));
      for (const [model, estimate] of [[ids.modelA, 1111], [ids.modelB, 7000]] as const) {
        db.prepare(`INSERT INTO model_classifications (provider_id,model_id,has_free_tier,monthly_budget)
          VALUES (?,?,1,5000)`).run(ids.provider, model);
        db.prepare(`INSERT INTO model_profiles (id,provider_id,model_id,modality,monthly_token_budget)
          VALUES (?,?,?,'llm',?)`).run(`${id}-${model}`, ids.provider, model, estimate);
        db.prepare(`INSERT INTO provider_key_rate_limits
          (id,key_id,provider_id,model_id,requests_limit,requests_remaining,tokens_limit,tokens_remaining,last_updated)
          VALUES (?,?,?,?,17,5,200,77,?)`).run(`${id}-obs-${model}`, fingerprint, ids.provider, model, new Date().toISOString());
      }
    });
    options.onStage?.('quota-import');
    quota = await import('@dmr-x/quota');
    options.onStage?.('quota-ready');
    const now = Date.now();
    for (const modelId of [ids.modelA, ids.modelB]) quota.quotaService.registerQuotaVector({
      providerId: ids.provider, modelId, keyId: fingerprint, poolId: privateFacts.pool, lastObservedAtMs: now,
      dimensions: [{ unit: 'total_tokens', scope: 'organization', scopeId: privateFacts.scope,
        limit: 200, remaining: 77, state: 'available', confidence: 1, replenishment: 'fixed_window',
        observedAtMs: now, staleAfterMs: 3_600_000, resetAtMs: null }],
    });
    options.onStage?.('fastify-import');
    const { default: Fastify } = await import('fastify');
    options.onStage?.('routes-import');
    const { compressionRoutes } = await import('../../apps/gateway/src/routes/compression.routes.js');
    const { compressionService } = await import('../../apps/gateway/src/services/compression.js');
    app = Fastify({ logger: false, forceCloseConnections: true });
    options.onStage?.('auth-register');
    await app.register(auth.authMiddleware); // Production skip-override makes the central hook global.
    options.onStage?.('routes-register');
    await app.register(compressionRoutes, { prefix: '/v1' }); // No auth or budget dependency replacements.
    options.onStage?.('listen');
    address = await app.listen({ host: '127.0.0.1', port: 0 });
    options.onStage?.('listening');
    const request = (path: string, payload?: unknown, token?: FixtureToken, header = 'authorization') => {
      if (!path.startsWith('/v1/')) throw new Error('Fixture request must target /v1/');
      return fetch(address + path, {
        method: payload === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json',
          ...(token ? { [header]: header === 'authorization' ? `Bearer ${token}` : token } : {}) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(5000),
      });
    };
    const readback = () => ({
      settings: db.prepare('SELECT * FROM settings ORDER BY key').all(),
      tenants: db.prepare('SELECT * FROM tenants ORDER BY id').all(),
      apiKeys: db.prepare('SELECT * FROM api_keys ORDER BY id').all().map((row: Record<string, unknown>) => {
        const { last_used_at: _legitimateAuthMutation, ...stable } = row; return stable;
      }),
      originals: db.prepare('SELECT * FROM compression_cache ORDER BY id').all(),
      providers: db.prepare('SELECT * FROM providers ORDER BY id').all(),
      models: db.prepare('SELECT * FROM model_profiles ORDER BY id').all(),
      classifications: db.prepare('SELECT * FROM model_classifications ORDER BY provider_id,model_id').all(),
      observations: db.prepare('SELECT * FROM provider_key_rate_limits ORDER BY id').all(),
      liveConfig: compressionService.getGlobalConfig(),
      vectors: [ids.modelA, ids.modelB].map(model => quota!.quotaService.getCapacityManager()
        .getVector(ids.provider, model, fingerprint)),
    });
    return { address, tokens, ids, db, dataDir, request, readback, upstreamAttempts, close,
      privateMarkers: [privateFacts.configKey, privateFacts.providerKey, privateFacts.pool, privateFacts.scope,
        privateFacts.observationKey, fingerprint, tenantHash, adminHash, ...Object.values(tokens)] };
  } catch (error) {
    try { await close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Fixture startup and cleanup failed');
    }
    throw error;
  }
}

export type CompressionHttpFixture = Awaited<ReturnType<typeof createFixture>>;
