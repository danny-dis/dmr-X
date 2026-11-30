import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createCandidatePublisher } from '../../apps/gateway/src/lib/candidate-publication.js';
import { compileBootClosures, barrier, bounded } from './fixtures/boot-source-closures-v2.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
function fixture(options: { env?: string; legacy?: string; keyless?: boolean; failPrepare?: boolean;
  candidateLoader?: () => any; failure?: 'before' | 'after'; missingBaseUrl?: boolean; nextProvider?: boolean } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE providers(id TEXT PRIMARY KEY,name TEXT,config TEXT,base_url TEXT,api_key_ref TEXT,
    adapter_type TEXT,auth_method TEXT,oauth_access_token TEXT,oauth_refresh_token TEXT,oauth_token_expires_at TEXT,
    is_healthy INTEGER DEFAULT 0,consecutive_failures INTEGER DEFAULT 7,tier TEXT DEFAULT 'free',updated_at TEXT);
    CREATE TABLE provider_keys(id TEXT PRIMARY KEY,provider_id TEXT,label TEXT,tier TEXT,api_key_encrypted TEXT,
    oauth_access_token_encrypted TEXT,auth_method TEXT,priority INTEGER DEFAULT 0,is_active INTEGER,
    created_at TEXT,updated_at TEXT);
    CREATE TABLE model_profiles(id TEXT PRIMARY KEY,provider_id TEXT,model_id TEXT,is_active INTEGER,
    operator_disabled INTEGER DEFAULT 0,updated_at TEXT);`);
  db.prepare(`INSERT INTO providers(id,name,config,base_url,api_key_ref,adapter_type,auth_method)
    VALUES ('p1','fixture',?,?,'FIXTURE_KEY','openai','api_key')`)
    .run(JSON.stringify(options.legacy ? { apiKey: options.legacy } : {}), options.missingBaseUrl ? null : 'https://fixture.invalid/v1');
  if (options.nextProvider) db.exec(`INSERT INTO providers(id,name,config,base_url,adapter_type)
    VALUES ('p2','fixture-second','{}','https://fixture.invalid/v1','openai')`);
  const calls: string[] = [];
  const adapter = { keys: options.env ? [options.env] : [],
    setKeys(keys: string[]) { calls.push('pool'); this.keys = [...keys]; } };
  const secondAdapter = { keys: ['ambient-next'], setKeys(keys: string[]) { this.keys = [...keys]; } };
  let installed: any[] = [{ providerId: 'old', modelId: 'stale' }];
  const candidates = [{ providerId: 'p1', modelId: 'm1', freeTierMetadata: { rateLimits: { rpm: 2 } } }];
  const warnings: any[][] = [];
  let publications = 0;
  const secondPublication = barrier();
  const adapters = { get: (name: string) => name === 'fixture-second' ? secondAdapter : adapter,
    peek: (name: string) => name === 'fixture-second' ? secondAdapter : adapter,
    register: () => {},
    initialize: async (name: string, config: any) => {
      if (name === 'fixture-second') { calls.push('initialize-next-provider'); secondAdapter.keys = ['ambient-next']; return; }
      calls.push(`initialize:${config.apiKey || ''}`);
      if (options.failure === 'before') throw new Error('fixture before mutation');
      // Partially failed initialize must genuinely overwrite the pre-clear.
      adapter.keys = [config.apiKey || options.env || 'ambient-default'];
      if (options.failure === 'after') throw new Error('fixture after mutation');
    } };
  const dependencies = {
    db,
    createCandidatePublisher: (deps: Parameters<typeof createCandidatePublisher>[0]) => {
      const publish = createCandidatePublisher(deps);
      return () => { if (++publications === 2) secondPublication.resolve(); return publish(); };
    },
    PROVIDER_CATALOG: [{ id: 'fixture', envKey: options.keyless ? '' : 'FIXTURE_KEY',
      baseUrl: options.missingBaseUrl ? undefined : 'https://fixture.invalid/v1', apiFormat: 'openai', models: [{ freeTier: true }] }],
    process: { env: options.env ? { FIXTURE_KEY: options.env } : {} },
    encrypt: (value: string) => `fixture:${value}`,
    decrypt: (value: string) => value.replace(/^fixture:/, ''),
    decryptConfigApiKey: (_config: object) => {},
    loadAllActiveProviderKeys: (id: string) => db.prepare(`SELECT api_key_encrypted FROM provider_keys
      WHERE provider_id=? AND is_active=1 AND api_key_encrypted IS NOT NULL
      ORDER BY priority DESC, created_at ASC`).all(id).map((r: any) => r.api_key_encrypted.replace(/^fixture:/, ''))
      .filter((value: string) => value !== 'unreadable'),
    loadActiveProviderCredential: () => ({ apiKey: options.env || '', accessToken: '', authMethod: 'api_key' }),
    adapterRegistry: adapters,
    registryService: { getCandidates: () => { calls.push('load'); return options.candidateLoader?.() ?? candidates; } },
    router: { setCandidates: (next: any[]) => { calls.push(`install:${next.length}`); installed = next; } },
    getRateLimitService: () => ({
      setConfig: () => { calls.push('catalog-limits'); if (options.failPrepare) throw new Error('fixture limit failure'); },
      mergeLearnedLimits: () => { calls.push('learned-limits'); },
    }),
    logger: { info: () => {}, warn: (...args: any[]) => { warnings.push(args); }, debug: () => {} },
    autoRegisterProviders: async () => [], syncClassifications: () => {}, classifyFreeProviderModels: () => {},
    discoverMissingModels: async () => 0, enrichExistingModels: async () => 0, repairModelProfiles: async () => 0,
    setInterval: () => 0,
  };
  const boot = compileBootClosures(dependencies);
  cleanups.push(async () => { await boot.drain(); db.close(); });
  const key = (id: string, value: string, active = 1, priority = 0) => db.prepare(`INSERT INTO provider_keys
    (id,provider_id,api_key_encrypted,is_active,priority,created_at) VALUES (?,'p1',?,?,?,'2026-01-01')`)
    .run(id, `fixture:${value}`, active, priority);
  return { db, calls, warnings, adapter, secondAdapter, key, boot, secondPublication,
    get installed() { return installed; }, get publicationRequests() { return publications; }, run: () => boot.run() };
}

test('boot does not reseed env when every existing vault key is explicitly disabled', async () => {
  const f = fixture({ env: 'ambient' }); f.key('operator-disabled', 'revoked', 0);
  await f.run();
  expect(f.db.prepare('SELECT id,is_active FROM provider_keys').all()).toEqual([{ id: 'operator-disabled', is_active: 0 }]);
  expect(f.adapter.keys).toEqual([]);
});

test('boot retains legitimate first-time env bootstrap and does not duplicate it on restart', async () => {
  const f = fixture({ env: 'ambient' }); await f.run();
  expect(f.db.prepare('SELECT is_active FROM provider_keys').all()).toEqual([{ is_active: 1 }]);
  expect(f.adapter.keys).toEqual(['ambient']);
  await f.run();
  expect(f.db.prepare('SELECT id FROM provider_keys').all()).toHaveLength(1);
});

for (const keys of [['vault-first'], ['vault-first', 'vault-second']]) {
  test(`boot replaces ambient credentials with authoritative ${keys.length}-key vault`, async () => {
    const f = fixture({ env: 'ambient', legacy: 'legacy' });
    keys.forEach((value, index) => f.key(`k${index}`, value, 1, 10-index));
    f.key('disabled', 'disabled-secret', 0); await f.run();
    expect(f.adapter.keys).toEqual(keys);
    expect(f.calls).toContain('initialize:vault-first');
  });
}

test('an existing but unreadable vault does not fall back to env or legacy credentials', async () => {
  const f = fixture({ env: 'ambient', legacy: 'legacy' }); f.key('broken', 'unreadable');
  await f.run(); expect(f.adapter.keys).toEqual([]);
});

test('empty no-env fresh install clears any pre-existing ambient adapter pool', async () => {
  const f = fixture(); f.adapter.keys = ['stale-from-initialization'];
  await f.run(); expect(f.adapter.keys).toEqual([]);
});

test('legacy no-vault providers remain usable without an env key', async () => {
  const f = fixture({ legacy: 'legacy' }); await f.run(); expect(f.adapter.keys).toEqual(['legacy']);
});

test('keyless fresh install remains initializable with an empty pool', async () => {
  const f = fixture({ keyless: true }); await f.run();
  expect(f.calls).toContain('initialize:'); expect(f.adapter.keys).toEqual([]);
});

for (const failure of ['before', 'after'] as const) {
  test(`${failure}-mutation initialize failure restores disabled vault and continues to the next provider/publication`, async () => {
    const f = fixture({ env: 'ambient', failure, nextProvider: true });
    f.key('disabled', 'revoked', 0);
    await f.run();
    expect(f.adapter.keys).toEqual([]);
    expect(f.secondAdapter.keys).toEqual([]);
    expect(f.calls).toContain('initialize-next-provider');
    expect(f.calls).toContain('load');
    expect(f.calls).toContain('install:1');
    expect(f.warnings.length).toBeGreaterThan(0);
  });
}

test('missing row AND catalog baseURL still clears a disabled authoritative vault without initialize', async () => {
  const f = fixture({ env: 'ambient', missingBaseUrl: true });
  f.key('disabled', 'revoked', 0);
  await f.run();
  expect(f.adapter.keys).toEqual([]);
  expect(f.calls.some(call => call.startsWith('initialize:'))).toBe(false);
  expect(f.calls).toContain('install:1');
});

test('boot preserves every inactive model and operator curation even when the provider has no active models', async () => {
  const f = fixture({ env: 'ambient' });
  f.db.exec(`INSERT INTO model_profiles VALUES ('curated','p1','curated',0,0,NULL),
    ('disabled','p1','disabled',0,1,NULL);`);
  await f.run(); expect(f.db.prepare('SELECT id,is_active FROM model_profiles ORDER BY id').all())
    .toEqual([{ id: 'curated', is_active: 0 }, { id: 'disabled', is_active: 0 }]);
});

for (const mode of ['env-seed', 'env-existing', 'keyless'] as const) {
  test(`${mode} is configuration, not evidence to reset unhealthy status or serving failures`, async () => {
    const f = fixture(mode === 'keyless' ? { keyless: true } : { env: 'ambient' });
    if (mode === 'env-existing') f.key('vault', 'vault');
    await f.run(); expect(f.db.prepare('SELECT is_healthy,consecutive_failures FROM providers').get())
      .toEqual({ is_healthy: 0, consecutive_failures: 7 });
  });
}

test('background boot prepares catalog and learned limits before canonical candidate installation', async () => {
  const f = fixture(); await f.run();
  expect(f.calls.filter(c => /load|limits|install/.test(c)))
    .toEqual(['load', 'catalog-limits', 'learned-limits', 'install:1']);
});

test('background boot fails closed instead of publishing candidates when limit preparation fails', async () => {
  const f = fixture({ failPrepare: true }); await f.run();
  expect(f.installed).toEqual([]); expect(f.calls).not.toContain('install:1');
});

test('background boot uses the SAME serialized publisher as an overlapping admin refresh', async () => {
  const release = barrier<any[]>(); let loads = 0;
  const f = fixture({ candidateLoader: () => {
    loads++; return loads === 1 ? release.promise : [{ providerId: 'p1', modelId: 'new', freeTierMetadata: { rateLimits: { rpm: 1 } } }];
  } });
  const admin = f.boot.refreshCandidates();
  const background = f.run();
  try {
    // Explicit call-boundary barrier: boot really requested the shared publisher.
    // No arbitrary microtask count and no logger-completion proxy.
    await bounded(Promise.race([f.secondPublication.promise, background]));
    expect(f.publicationRequests).toBe(2);
    expect(loads).toBe(1);
  } finally {
    release.resolve([]); await Promise.allSettled([admin, background]);
  }
  await admin; await background;
  expect(loads).toBe(2); expect(f.installed[0]?.modelId).toBe('new');
});
