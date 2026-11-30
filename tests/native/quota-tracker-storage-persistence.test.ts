import { afterAll, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

if (!process.env.TMPDIR) throw new Error('Hermes scratch TMPDIR is required');
const directory = mkdtempSync(join(process.env.TMPDIR, 'quota-storage-'));
const databasePath = join(directory, 'fixture.sqlite');
let db = new Database(databasePath);
mock.module('@dmr-x/db', () => ({ getDb: () => db }));
mock.module('@dmr-x/utils', () => ({ createLogger: () => ({ warn() {}, info() {}, debug() {} }) }));
const { RateLimitTracker } = await import('../../services/quota/src/rate-limit-tracker.ts');
db.exec(readFileSync(new URL('../../packages/db/src/migrations/030_dynamic_rate_limits.sql', import.meta.url), 'utf8'));
afterAll(() => {
  db.close();
  Bun.gc(true);
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('real tracker persists canonical scoped exhaustion and usage across SQLite close/reopen', () => {
  const params = { keyId: 'fixture-storage-only', providerId: 'fixture-storage-provider', modelId: 'model-a' };
  const first = new RateLimitTracker();
  expect(first.trackResponse({ ...params, response: new Response(null, { headers: {
    'x-ratelimit-remaining-requests': '0', 'x-ratelimit-limit-requests': '100',
    'x-ratelimit-reset-requests': '60',
  } }), tokenUsage: { promptTokens: 3, completionTokens: 2 } })?.isExhausted).toBe(true);
  const stored = db.query('SELECT id,key_id,last_updated FROM provider_key_rate_limits').get() as any;
  expect(stored.key_id).not.toBe(params.keyId);
  db.close();
  db = new Database(databasePath);
  const recovered = new RateLimitTracker();
  expect(recovered.getQuotaStatus(params)?.isExhausted).toBe(true);
  expect(recovered.getQuotaStatus({ ...params, modelId: 'model-b' })).toBeNull();
  expect(recovered.getQuotaStatus({ ...params, providerId: 'other-account' })).toBeNull();
  recovered.trackResponse({ ...params, response: new Response(null), tokenUsage: { promptTokens: 1 } });
  expect(db.query('SELECT id,key_id,last_updated FROM provider_key_rate_limits').get()).toEqual(stored);
  expect(db.query('SELECT requests_today,tokens_today FROM provider_key_rate_limits').get())
    .toEqual({ requests_today: 2, tokens_today: 6 });
  expect(db.query('SELECT COUNT(*) AS n FROM provider_key_rate_limits').get()).toEqual({ n: 1 });
});
