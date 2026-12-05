// Test-only frozen schema/import shims. Actual registered admin routes and
// actual reconciliation/credential loaders are imported below, never mirrored.
import { mock } from 'bun:test';
import { createRequire } from 'node:module';
import { Database } from 'bun:sqlite';
import { createProviderRoutingPolicy } from '../../../services/registry/src/provider-routing-policy.js';

function makeProviderDatabase() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT, is_healthy INTEGER DEFAULT 1,
      auth_method TEXT DEFAULT 'api_key'
    );
    CREATE TABLE provider_keys (id TEXT PRIMARY KEY, provider_id TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE model_classifications (
      provider_id TEXT, model_id TEXT, pricingTier TEXT,
      PRIMARY KEY (provider_id, model_id)
    );
    CREATE TABLE model_profiles (
      id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, modality TEXT DEFAULT 'llm',
      is_active INTEGER DEFAULT 1, operator_disabled INTEGER DEFAULT 0,
      intelligence_layer TEXT, capability_tier TEXT DEFAULT 'balanced',
      quality_score REAL DEFAULT 0.5, elo_rating REAL, avg_latency_ms REAL,
      input_cost_per_1k REAL, output_cost_per_1k REAL, cost_per_image REAL,
      supports_streaming INTEGER DEFAULT 1, supports_vision INTEGER DEFAULT 0,
      supports_tool_use INTEGER DEFAULT 1, supports_json_mode INTEGER DEFAULT 0,
      supports_function_call INTEGER DEFAULT 0, supports_reasoning INTEGER DEFAULT 0,
      max_output_tokens INTEGER DEFAULT 131072, context_window INTEGER DEFAULT 1000000,
      rate_limit_rpm INTEGER, rate_limit_rpd INTEGER, rate_limit_tpm INTEGER, rate_limit_tpd INTEGER,
      monthly_token_budget INTEGER, intelligence_rank INTEGER, speed_rank INTEGER,
      subscription_only INTEGER DEFAULT 0, architecture TEXT, task_categories TEXT,
      context_tier TEXT, deployment TEXT, reasoning_mode TEXT, safety_tier TEXT, agentic_level TEXT
    );
  `);
  return db;
}

function makeAdminDatabase() {
 const db = makeProviderDatabase();
 db.exec(`
 ALTER TABLE settings ADD COLUMN updated_at TEXT;
 ALTER TABLE providers ADD COLUMN config TEXT DEFAULT '{}';
 ALTER TABLE providers ADD COLUMN adapter_type TEXT DEFAULT 'inception';
 ALTER TABLE providers ADD COLUMN base_url TEXT DEFAULT 'https://fixture.invalid/v1';
 ALTER TABLE providers ADD COLUMN api_key_ref TEXT;
 ALTER TABLE providers ADD COLUMN oauth_access_token TEXT;
 ALTER TABLE providers ADD COLUMN oauth_refresh_token TEXT;
 ALTER TABLE providers ADD COLUMN oauth_token_expires_at TEXT;
 ALTER TABLE providers ADD COLUMN consecutive_failures INTEGER DEFAULT 0;
 ALTER TABLE providers ADD COLUMN tier TEXT DEFAULT 'paid';
 ALTER TABLE providers ADD COLUMN updated_at TEXT;
 ALTER TABLE provider_keys ADD COLUMN label TEXT;
 ALTER TABLE provider_keys ADD COLUMN tier TEXT DEFAULT 'paid';
 ALTER TABLE provider_keys ADD COLUMN api_key_encrypted TEXT;
 ALTER TABLE provider_keys ADD COLUMN oauth_access_token_encrypted TEXT;
 ALTER TABLE provider_keys ADD COLUMN oauth_refresh_token_encrypted TEXT;
 ALTER TABLE provider_keys ADD COLUMN oauth_token_expires_at TEXT;
 ALTER TABLE provider_keys ADD COLUMN auth_method TEXT DEFAULT 'api_key';
 ALTER TABLE provider_keys ADD COLUMN priority INTEGER DEFAULT 0;
 ALTER TABLE provider_keys ADD COLUMN last_used_at TEXT;
 ALTER TABLE provider_keys ADD COLUMN created_at TEXT DEFAULT '';
 ALTER TABLE provider_keys ADD COLUMN updated_at TEXT;
 ALTER TABLE model_profiles ADD COLUMN display_name TEXT;
 ALTER TABLE model_profiles ADD COLUMN updated_at TEXT;
 CREATE UNIQUE INDEX model_identity ON model_profiles(provider_id, model_id);
 CREATE TABLE admin_audit_log (id TEXT, timestamp TEXT, admin_key_hash TEXT, action TEXT, resource_type TEXT, resource_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT);
`);
 return db;
}
export let db = makeAdminDatabase();
export function closeDatabase() { db.close(); }
export const wrapper = { prepare: (sql: string) => db.prepare(sql), transaction: (work: () => void) => { db.transaction(work)(); } };
export const state = {
 pool: [] as string[], calls: [] as string[], failInitialize: false, failPublish: false,
 discovery: async () => [{ modelId: 'new-model', displayName: 'New', modality: 'llm', contextWindow: null,
  maxOutputTokens: null, inputCostPer1M: null, outputCostPer1M: null, costPerImage: null,
  capabilities: ['streaming'], specializations: [] }],
};
export const catalog = [{ id: 'inception', apiFormat: 'openai', envKey: 'INCEPTION_API_KEY',
 baseUrl: 'https://fixture.invalid/v1', models: [{ id: 'new-model', modalities: ['llm'],
 capabilities: ['tool_use', 'reasoning'], specializations: [], contextWindow: 10000 }] }];
mock.module('@dmr-x/db', () => ({ getDb: () => wrapper, createNamespacedCache: () => ({}) }));
mock.module('@dmr-x/registry', () => ({ PROVIDER_CATALOG: catalog,
 createProviderRoutingPolicy, registryService: {}, discoverOpenAIModels: async () => {
  state.calls.push('discovery'); return state.discovery();
 } }));
mock.module('@dmr-x/core', () => ({ ValidationError: class extends Error {} }));
const noop = () => {};
mock.module('@dmr-x/utils', () => ({ logger: { info: noop, warn: noop, error: noop, debug: noop },
 createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
 encrypt: (x: string) => `fixture:${x}`, decrypt: (x: string) => x.replace(/^fixture:/, ''),
 encryptConfigApiKey: (x: unknown) => x, eventBus: {}, SystemEvents: {} }));
for (const [name, member] of [['federation','federationService'],['quota','quotaService'],['sandbox','sandboxService'],['workers','workersService']]) {
 mock.module(`@dmr-x/${name}`, () => ({ [member!]: {} }));
}
mock.module('@dmr-x/memory', () => ({ memoryService: {}, retentionManager: {} }));
const tokens = () => ({ accessToken:'oauth-current',refreshToken:'oauth-refresh',expiresAt:new Date('2030-01-01') });
mock.module('@dmr-x/oauth', () => ({ OAuthService: class {
 handleClientCredentials = async () => tokens();
 handleAuthorizationCode = async () => tokens();
 refreshAccessToken = async () => tokens();
 pollDeviceCode = async () => tokens();
} }));
mock.module('@dmr-x/adapters', () => ({ GenericOpenAIAdapter: class {
 providerId: string;
 constructor(name: string) { this.providerId = name; }
 setKeys(keys: string[]) { state.pool = [...keys]; }
} }));
mock.module('../../../apps/gateway/src/admin-events.js', () => ({ dashboardStatsEvents: {},
 publishDashboardStatsUpdate: noop, publishDashboardStatsThrottled: noop, recordTelemetryEvent: noop,
 registerDashboardStatsComputer: noop, telemetryBuffer: [], telemetryEvents: {}, trimTelemetryBuffer: noop }));
mock.module('../../../apps/gateway/src/services/compression.js', () => ({ compressionService: {} }));
mock.module('../../../apps/gateway/src/services/savings.js', () => ({ computeSavings: noop }));
mock.module('../../../apps/gateway/src/middleware/auth.middleware.js', () => ({ refreshAdminKey: noop }));
mock.module('../../../apps/gateway/src/routes/admin-ssrf.js', () => ({ validateBaseUrlForSSRF: async () => ({}) }));
const require = createRequire(new URL('../../../apps/gateway/package.json', import.meta.url));
const Fastify = require('fastify');
// No top-level await here: bun test may execute the test body while this
// module is suspended at a TLA import, leaving later consts in the TDZ.
// Start the (mock-registered) import now and await it inside appFixture.
const adminRoutesPromise = import('../../../apps/gateway/src/routes/admin.routes.js')
 .then(m => m.adminRoutes);
export function reset() {
 db.close();
 db = makeAdminDatabase();
 db.prepare('INSERT INTO providers(id, name, config) VALUES (?,?,?)').run('p1', 'inception', JSON.stringify({ apiKey: 'fixture:legacy-stale' }));
 state.pool=[]; state.calls=[]; state.failInitialize=false; state.failPublish=false;
}
export function key(id: string, value: string, active = 1) {
 db.prepare('INSERT INTO provider_keys(id,provider_id,label,api_key_encrypted,is_active) VALUES (?,?,?,?,?)')
 .run(id,'p1',id === 'default' ? 'Default' : id,`fixture:${value}`,active);
}
export async function appFixture() {
 const adminRoutes = await adminRoutesPromise;
 const app = Fastify();
 const adapter = { setKeys: (keys: string[]) => { state.calls.push('pool'); state.pool=[...keys]; } };
 app.decorate('adapterRegistry', {
  get: () => undefined, // Open serving circuit must not block reconciliation.
  peek: () => adapter,
  register: () => {},
  initialize: async (_name: string, config: {apiKey?: string}) => {
   state.calls.push('initialize'); if(state.failInitialize) throw new Error('fixture private error');
   state.pool = config.apiKey ? [config.apiKey] : [];
  },
 });
 app.decorate('refreshCandidates', async () => {
  state.calls.push('publish'); if(state.failPublish) throw new Error('fixture private publish');
 });
 await app.register(adminRoutes);
 return app;
}
