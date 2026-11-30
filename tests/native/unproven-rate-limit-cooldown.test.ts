import { afterAll, expect, mock, test } from 'bun:test';

mock.module('@dmr-x/db', () => ({
  createNamespacedCache: () => ({ get: () => undefined, set() {}, delete() {} }),
  getDb: () => ({
    prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0 }) }),
    transaction: (operation: () => void) => operation(),
  }),
}));
const { RateLimitService } = await import('../../services/quota/src/rate-limit.service.js');
const service = new RateLimitService();
afterAll(() => service.stopDecay());

test('repeated throttling without an upstream reset does not imply a day of exhaustion', () => {
  const durations = Array.from({ length: 4 }, () => service.recordRateLimitHit('multi-account-lab', 'chat'));
  expect(Math.max(...durations)).toBeLessThanOrEqual(90_000);
});

test('honors an explicit upstream reset instead of inventing a shorter quota window', () => {
  expect(service.recordRateLimitHit('upstream-verified', 'chat', 3_600_000)).toBe(3_600_000);
});
