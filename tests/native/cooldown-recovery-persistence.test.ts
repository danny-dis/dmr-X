import { afterAll, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE rate_limit_cooldowns (
    provider_id TEXT, model_id TEXT, cooldown_expiry INTEGER,
    penalty_points INTEGER, last_penalty_at INTEGER, hit_timestamps TEXT, updated_at TEXT,
    PRIMARY KEY (provider_id, model_id)
  );
  CREATE TABLE rate_limit_daily_caps (provider_id TEXT PRIMARY KEY, request_count INTEGER, window_start INTEGER);
`);
mock.module('@dmr-x/db', () => ({
  createNamespacedCache: () => ({ get: () => undefined, set() {}, delete() {} }),
  getDb: () => ({
    prepare: (sql: string) => db.query(sql),
    transaction: (operation: () => void) => db.transaction(operation)(),
  }),
}));
const { RateLimitService } = await import('../../services/quota/src/rate-limit.service.js');
const services: InstanceType<typeof RateLimitService>[] = [];
afterAll(() => { for (const service of services) service.stopDecay(); db.close(); });

test('a cleared cooldown does not reappear after service recovery', () => {
  const first = new RateLimitService(); services.push(first);
  first.setCooldown('lab-a', 'chat', 3_600_000);
  expect(first.isOnCooldown('lab-a', 'chat')).toBe(true);
  first.clearCooldown('lab-a', 'chat');
  expect(first.isOnCooldown('lab-a', 'chat')).toBe(false);
  const recovered = new RateLimitService(); services.push(recovered);
  expect(recovered.isOnCooldown('lab-a', 'chat')).toBe(false);
  expect(db.query('SELECT COUNT(*) AS count FROM rate_limit_cooldowns').get()).toEqual({ count: 1 });
});
