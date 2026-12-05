import { mock } from 'bun:test';
import { createRequire } from 'node:module';
import { makeProviderDatabase } from './provider-availability-db.js';
import { createProviderRoutingPolicy } from '../../../services/registry/src/provider-routing-policy.js';

export const db = makeProviderDatabase();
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
mock.module('@dmr-x/db', () => ({ getDb: () => wrapper }));
mock.module('@dmr-x/registry', () => ({ PROVIDER_CATALOG: catalog,
 createProviderRoutingPolicy, registryService: {}, discoverOpenAIModels: async () => {
  state.calls.push('discovery'); return state.discovery();
 } }));
mock.module('@dmr-x/core', () => ({ ValidationError: class extends Error {} }));
const noop = () => {};
mock.module('@dmr-x/utils', () => ({ logger: { info: noop, warn: noop, error: noop, debug: noop },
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
 db.exec('DELETE FROM settings; DELETE FROM admin_audit_log; DELETE FROM model_classifications; DELETE FROM model_profiles; DELETE FROM provider_keys; DELETE FROM providers;');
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
