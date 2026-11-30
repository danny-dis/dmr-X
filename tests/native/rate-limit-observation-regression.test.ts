import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

let db: Database;
mock.module('@dmr-x/db', () => ({ getDb: () => db }));
const logger = { warn() {}, info() {}, debug() {} };
mock.module('@dmr-x/utils', () => ({ createLogger: () => logger, logger }));
const { RateLimitTracker } = await import('../../services/quota/src/rate-limit-tracker.ts');
const { KeyRotationService } = await import('../../services/quota/src/key-rotation.service.ts');
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);
const syntheticCredential = 'fixture-only-credential-never-valid';
const providerId = 'fixture-provider';
let tracker: InstanceType<typeof RateLimitTracker>;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync(new URL('../../packages/db/src/migrations/030_dynamic_rate_limits.sql', import.meta.url), 'utf8'));
  tracker = new RateLimitTracker();
});
afterEach(() => db.close());

function observe(remaining: number, modelId?: string) {
  return tracker.trackResponse({ keyId: syntheticCredential, providerId, modelId, response: new Response(null, { headers: {
    'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': String(remaining),
    'x-ratelimit-reset-requests': '60', 'x-ratelimit-limit-tokens': '1000',
    'x-ratelimit-remaining-tokens': '20', 'x-ratelimit-reset-tokens': '120',
  } }) });
}

// Exercise real production methods against the actual migration schema.
describe('real tracker observation regressions', () => {
  test('partial headers return persisted exhaustion, not an optimistic fresh projection', () => {
    observe(0);
    const status = tracker.trackResponse({ keyId: syntheticCredential, providerId,
      response: new Response(null, { headers: { 'x-ratelimit-limit-tokens': '1000' } }) });
    expect(status?.isExhausted).toBe(true);
    expect(status?.requestsRemaining).toBe(0);
    expect(status).toEqual(new RateLimitTracker().getQuotaStatus({ keyId: syntheticCredential, providerId }));
  });
  test('omitted headers retain counters and observation age while recording supplied usage', () => {
    observe(0);
    tracker.recordTokenUsage({ keyId: syntheticCredential, providerId, promptTokens: 3, completionTokens: 2 });
    const before = db.query('SELECT * FROM provider_key_rate_limits').get() as any;
    expect(tracker.trackResponse({ keyId: syntheticCredential, providerId, response: new Response(null),
      tokenUsage: { promptTokens: 4, completionTokens: 1 } })).toBeNull();
    const after = db.query('SELECT * FROM provider_key_rate_limits').get() as any;
    expect(after.last_updated).toBe(before.last_updated);
    expect(after.requests_remaining).toBe(0);
    expect(after.requests_today).toBe(2);
    expect(after.tokens_today).toBe(10);
    expect(tracker.getQuotaStatus({ keyId: syntheticCredential, providerId })?.isExhausted).toBe(true);
  });
  test('usage-only observations start and roll UTC daily counters without refreshing header age', () => {
    tracker.recordTokenUsage({ keyId: syntheticCredential, providerId, promptTokens: 3, completionTokens: 2 });
    const first = db.query('SELECT * FROM provider_key_rate_limits').get() as any;
    expect(first.last_request_at).not.toBeNull();
    db.exec("UPDATE provider_key_rate_limits SET requests_today=12,tokens_today=120,last_request_at=datetime('now','-1 day')");
    tracker.recordTokenUsage({ keyId: syntheticCredential, providerId, promptTokens: 4, completionTokens: 2 });
    const next = db.query('SELECT * FROM provider_key_rate_limits').get() as any;
    expect(next.requests_today).toBe(1);
    expect(next.tokens_today).toBe(6);
    expect(next.last_updated).toBe(first.last_updated);
    expect(tracker.getKeysWithQuota(providerId)).toHaveLength(0);
  });
  test('header usage rolls old counters and does not double count token usage', () => {
    observe(50);
    db.exec("UPDATE provider_key_rate_limits SET requests_today=12,tokens_today=120,last_request_at=datetime('now','-1 day')");
    tracker.trackResponse({ keyId: syntheticCredential, providerId,
      response: new Response(null, { headers: { 'x-ratelimit-remaining-requests': '49' } }),
      tokenUsage: { promptTokens: 3, completionTokens: 2 } });
    expect(db.query('SELECT requests_today,tokens_today FROM provider_key_rate_limits').get())
      .toEqual({ requests_today: 1, tokens_today: 5 });
  });
  test('the daily sweep recognizes ISO timestamps and unknown usage dates', () => {
    observe(50);
    db.exec("UPDATE provider_key_rate_limits SET requests_today=12,tokens_today=120,last_request_at=strftime('%Y-%m-%dT23:59:00Z','now','-1 day')");
    tracker.resetDailyAggregates();
    expect(db.query('SELECT requests_today,tokens_today FROM provider_key_rate_limits').get())
      .toEqual({ requests_today: 0, tokens_today: 0 });
    db.exec('UPDATE provider_key_rate_limits SET requests_today=12,tokens_today=120,last_request_at=NULL');
    tracker.resetDailyAggregates();
    expect(db.query('SELECT requests_today,tokens_today FROM provider_key_rate_limits').get())
      .toEqual({ requests_today: 0, tokens_today: 0 });
  });
  test('header exhaustion isolates key, provider and model through actual smart rotation', () => {
    const other = 'fixture-only-other-credential';
    observe(0, 'model-a');
    const rotation = new KeyRotationService();
    rotation.registerKeys(providerId, [syntheticCredential, other]);
    expect(rotation.getNextKey(providerId, 'model-a')).toBe(other);
    rotation.registerKeys('other-account', [syntheticCredential]);
    expect(rotation.getNextKey('other-account', 'model-a')).toBe(syntheticCredential);
    expect(tracker.getQuotaStatus({ keyId: syntheticCredential, providerId, modelId: 'model-b' })).toBeNull();
    expect(tracker.getQuotaStatus({ keyId: other, providerId, modelId: 'model-a' })).toBeNull();
    expect(new RateLimitTracker().getQuotaStatus({ keyId: syntheticCredential, providerId, modelId: 'model-a' })?.isExhausted).toBe(true);
  });
  test('provider-wide exhaustion persists without suppressing a distinct account sharing a key', () => {
    observe(0);
    tracker.trackResponse({ keyId: syntheticCredential, providerId: 'other-account',
      response: new Response(null, { headers: { 'x-ratelimit-remaining-requests': '50' } }) });
    expect(tracker.getQuotaStatus({ keyId: syntheticCredential, providerId, modelId: 'model-b' })?.isExhausted).toBe(true);
    expect(new RateLimitTracker().getQuotaStatus({ keyId: syntheticCredential, providerId: 'other-account' })?.isExhausted).toBe(false);
    expect(db.query('SELECT COUNT(*) AS n FROM provider_key_rate_limits').get()).toEqual({ n: 2 });
  });
  test('explicit fingerprint input and a sixteen-hex credential remain different identities', () => {
    const key = '0123456789abcdef';
    tracker.trackResponse({ keyId: key, providerId, response: new Response(null,
      { headers: { 'x-ratelimit-remaining-requests': '0' } }) });
    expect(tracker.getQuotaStatus({ keyId: key, providerId })?.keyId).toBe(fingerprint(key));
    expect(tracker.getQuotaStatus({ keyId: key, keyIdFormat: 'fingerprint', providerId })).toBeNull();
    expect(tracker.getQuotaStatus({ keyId: fingerprint(key), keyIdFormat: 'fingerprint', providerId })?.isExhausted).toBe(true);
  });
  test('normalizes explicitly registered provider aliases for writes and reads', () => {
    tracker = new RateLimitTracker({ providerAliases: { 'fixture-alias': providerId } });
    tracker.trackResponse({ keyId: syntheticCredential, providerId: 'fixture-alias', response: new Response(null, { headers: {
      'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '0',
    } }) });
    const row = db.query('SELECT provider_id FROM provider_key_rate_limits').get() as any;
    expect(row.provider_id).toBe(providerId);
    expect(tracker.getKeysWithQuota('fixture-alias')[0].isExhausted).toBe(true);
    expect(tracker.getKeysWithQuota(providerId)[0].isExhausted).toBe(true);
  });
  test('updates pre-existing fingerprint/model state without a uniqueness conflict', () => {
    db.prepare(`INSERT INTO provider_key_rate_limits
      (id,key_id,provider_id,model_id,requests_limit,requests_remaining,last_updated)
      VALUES ('legacy-id',?,?, 'model-a',100,90,datetime('now'))`).run(fingerprint(syntheticCredential), providerId);
    expect(observe(0, 'model-a')).not.toBeNull();
    expect(tracker.getKeysWithQuota(providerId, 'model-a')[0].isExhausted).toBe(true);
  });
  test('stores a canonical fingerprint rather than a credential', () => {
    observe(50);
    const rows = db.query('SELECT key_id FROM provider_key_rate_limits').all() as { key_id: string }[];
    expect(rows.every(row => row.key_id === fingerprint(syntheticCredential))).toBe(true);
  });
  test('does not create duplicate state rows for a NULL model', () => {
    observe(90); observe(0);
    expect(db.query('SELECT COUNT(*) AS n FROM provider_key_rate_limits').get()).toEqual({ n: 1 });
  });
  test('returns only the latest state rather than optimistic duplicates', () => {
    observe(90); observe(0);
    const statuses = tracker.getKeysWithQuota(providerId);
    expect(statuses).toHaveLength(1);
    expect(statuses[0].isExhausted).toBe(true);
  });
  test('reads reset timestamps from the actual independent schema columns', () => {
    const now = Date.now(); observe(0);
    const row = db.query('SELECT requests_reset_at, tokens_reset_at FROM provider_key_rate_limits').get() as any;
    expect(new Date(row.tokens_reset_at).getTime() - new Date(row.requests_reset_at).getTime()).toBe(60_000);
    expect(tracker.getQuotaStatus({ keyId: syntheticCredential, providerId })?.resetAtMs).toBeGreaterThan(now);
  });
  test('does not let token-only usage refresh an expired header observation', () => {
    observe(0);
    db.exec("UPDATE provider_key_rate_limits SET last_updated = datetime('now', '-10 minutes')");
    tracker.recordTokenUsage({ keyId: syntheticCredential, providerId, promptTokens: 1, completionTokens: 1 });
    expect(tracker.getKeysWithQuota(providerId)).toHaveLength(0);
  });
  test('canonicalizes discovery and usage identities too', () => {
    tracker.recordTokenUsage({ keyId: syntheticCredential, providerId, promptTokens: 1, completionTokens: 2 });
    tracker.learnLimitFromError({ keyId: syntheticCredential, providerId, limit: 2, axis: 'rpm' });
    for (const table of ['provider_key_rate_limits', 'rate_limit_discovery_log']) {
      const rows = db.query(`SELECT key_id FROM ${table}`).all() as { key_id: string }[];
      expect(rows.every(row => row.key_id === fingerprint(syntheticCredential))).toBe(true);
    }
  });
});
