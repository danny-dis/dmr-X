import { beforeEach, afterEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const modulePath = '../../services/quota/src/quota-observation-state.ts';
const synthetic = 'fixture-only-observation-secret';
const now = Date.parse('2026-10-20T12:00:00Z');
let db: Database;
mock.module('@dmr-x/db', () => ({ getDb: () => db }));
mock.module('@dmr-x/utils', () => ({ createLogger: () => ({ warn() {}, info() {}, debug() {} }) }));
const { RateLimitTracker } = await import('../../services/quota/src/rate-limit-tracker.ts');
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(readFileSync(new URL('../../packages/db/src/migrations/030_dynamic_rate_limits.sql', import.meta.url), 'utf8'));
});
afterEach(() => db.close());
function insert(id: string, key: string, remaining: number, time: string, model: string | null = null, provider = 'fixture') {
  db.prepare(`INSERT INTO provider_key_rate_limits
    (id,key_id,provider_id,model_id,requests_limit,requests_remaining,last_updated)
    VALUES (?,?,?,?,100,?,?)`).run(id, key, provider, model, remaining, time);
}
function rows() { return db.prepare('SELECT rowid AS observation_order, * FROM provider_key_rate_limits').all(); }

describe('canonical observation helper', () => {
  test('production tracker projects legacy raw/hash duplicates and model scopes through this helper', () => {
    const tracker = new RateLimitTracker();
    const current = new Date(Date.now() - 1000).toISOString();
    const key = createHash('sha256').update(synthetic).digest('hex').slice(0, 16);
    insert('legacy', synthetic, 90, current);
    insert('canonical', key, 0, current);
    insert('model', key, 90, current, 'model-a');
    expect(tracker.getKeysWithQuota('fixture', 'model-a')).toHaveLength(1);
    expect(tracker.getQuotaStatus({ keyId: synthetic, providerId: 'fixture', modelId: 'model-a' })?.isExhausted).toBe(true);
    expect(tracker.getQuotaStatus({ keyId: synthetic, providerId: 'other-account', modelId: 'model-a' })).toBeNull();
  });
  test('production tracker excludes stale, invalid and future header ages and learned-limit writes', () => {
    const tracker = new RateLimitTracker();
    insert('stale', synthetic, 0, new Date(Date.now() - 600_000).toISOString());
    insert('invalid', 'invalid-fixture', 0, 'not a timestamp');
    insert('future', 'future-fixture', 0, new Date(Date.now() + 600_000).toISOString());
    tracker.learnLimitFromError({ keyId: synthetic, providerId: 'fixture', axis: 'rpm', limit: 2 });
    expect(tracker.getKeysWithQuota('fixture')).toHaveLength(0);
  });
  test('uses a stable provider/key/model state identity without NULL collisions', async () => {
    const { quotaObservationId } = await import(modulePath);
    const a = quotaObservationId('account-a', 'key-fingerprint');
    expect(a).toBe(quotaObservationId('account-a', 'key-fingerprint'));
    expect(a).not.toBe(quotaObservationId('account-b', 'key-fingerprint'));
    expect(a).not.toBe(quotaObservationId('account-a', 'key-fingerprint', 'model-a'));
    expect(a).not.toContain('key-fingerprint');
  });
  test('fingerprints credentials with the rotation SHA256 contract and explicit input format', async () => {
    const { fingerprintQuotaKey } = await import(modulePath);
    const expected = createHash('sha256').update(synthetic).digest('hex').slice(0, 16);
    expect(fingerprintQuotaKey(synthetic)).toBe(expected);
    expect(fingerprintQuotaKey(expected, 'fingerprint')).toBe(expected);
    expect(fingerprintQuotaKey('0123456789abcdef')).not.toBe('0123456789abcdef');
    expect(() => fingerprintQuotaKey('invalid', 'fingerprint')).toThrow();
  });
  test('selects newest NULL-model state, including raw/hash historical duplicates', async () => {
    const { fingerprintQuotaKey, selectQuotaObservations } = await import(modulePath);
    insert('old', synthetic, 90, '2026-10-20 11:59:00');
    insert('new', fingerprintQuotaKey(synthetic), 0, '2026-10-20T11:59:30.000Z');
    const statuses = selectQuotaObservations(rows(), { providerId: 'fixture', now });
    expect(statuses).toHaveLength(1);
    expect(statuses[0].isExhausted).toBe(true);
    expect(statuses[0].keyId).toBe(fingerprintQuotaKey(synthetic));
  });
  test('uses insertion order to break same-second legacy timestamp ties', async () => {
    const { selectQuotaObservations } = await import(modulePath);
    insert('z', synthetic, 90, '2026-10-20 11:59:00');
    insert('a', synthetic, 0, '2026-10-20 11:59:00');
    expect(selectQuotaObservations(rows(), { providerId: 'fixture', now })[0].isExhausted).toBe(true);
  });
  test('accepts exact explicit provider aliases without merging accounts by adapter type', async () => {
    const { selectQuotaObservations } = await import(modulePath);
    insert('alias', synthetic, 0, '2026-10-20 11:59:00', null, 'fixture-catalog');
    insert('unrelated', synthetic, 90, '2026-10-20 11:59:30', null, 'another-account');
    const resolveProvider = (id: string) => id === 'fixture-catalog' ? 'fixture-account-id' : id;
    const statuses = selectQuotaObservations(rows(), { providerId: 'fixture-account-id', resolveProvider, now });
    expect(statuses).toHaveLength(1);
    expect(statuses[0].providerId).toBe('fixture-account-id');
    expect(statuses[0].isExhausted).toBe(true);
  });
  test('excludes stale and invalid timestamps regardless of string timestamp format', async () => {
    const { selectQuotaObservations } = await import(modulePath);
    insert('stale', synthetic, 0, '2026-10-20T11:50:00.000Z');
    insert('invalid', 'another-fixture', 90, 'not a timestamp');
    expect(selectQuotaObservations(rows(), { providerId: 'fixture', now })).toHaveLength(0);
  });
  test('uses the later actual request/token reset column and preserves model exhaustion', async () => {
    const { selectQuotaObservations } = await import(modulePath);
    insert('general', synthetic, 90, '2026-10-20 11:59:00');
    insert('model', synthetic, 0, '2026-10-20 11:59:01', 'model-a');
    db.exec("UPDATE provider_key_rate_limits SET requests_reset_at='2026-10-20T12:01:00Z', tokens_reset_at='2026-10-20T12:02:00Z'");
    const status = selectQuotaObservations(rows(), { providerId: 'fixture', modelId: 'model-a', now });
    expect(status).toHaveLength(1);
    expect(status[0].isExhausted).toBe(true);
    expect(status[0].resetAtMs).toBe(Date.parse('2026-10-20T12:02:00Z'));
  });
  test('does not leak model-only exhaustion into a different model', async () => {
    const { selectQuotaObservations } = await import(modulePath);
    insert('model', synthetic, 0, '2026-10-20 11:59:01', 'model-a');
    expect(selectQuotaObservations(rows(), { providerId: 'fixture', modelId: 'model-b', now })).toHaveLength(0);
  });
});
