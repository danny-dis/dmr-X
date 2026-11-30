import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { makeProviderDatabase, seedProviderModel } from './fixtures/provider-availability-db.js';

const db = makeProviderDatabase();
const previousAllowlist = process.env.DMRX_PROVIDER_ALLOWLIST;
mock.module('@dmr-x/db', () => ({
  getDb: () => db,
  createNamespacedCache: () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));
const { RegistryService } = await import('../../services/registry/src/registry.service.js');

beforeEach(() => {
  process.env.DMRX_PROVIDER_ALLOWLIST = 'inception';
  db.exec('DELETE FROM model_classifications; DELETE FROM model_profiles; DELETE FROM provider_keys; DELETE FROM providers;');
});
afterAll(() => {
  if (previousAllowlist === undefined) delete process.env.DMRX_PROVIDER_ALLOWLIST;
  else process.env.DMRX_PROVIDER_ALLOWLIST = previousAllowlist;
  db.close();
});

describe('persisted provider entitlement reaches routing candidates', () => {
  test('retains explicit free entitlement for a newly discovered model', () => {
    seedProviderModel(db, { tier: 'free' });
    const candidate = new RegistryService().getCandidates()[0];
    expect(candidate?.pricingTier).toBe('free');
  });

  test('preserves an explicit paid classification', () => {
    seedProviderModel(db, { tier: 'paid' });
    expect(new RegistryService().getCandidates()[0]?.pricingTier).toBe('paid');
  });

  test('does not invent free entitlement for an unknown unpriced model', () => {
    seedProviderModel(db);
    expect(new RegistryService().getCandidates()[0]?.pricingTier).toBe('unknown');
  });

  test('does not route a disabled model even when its active flag is stale', () => {
    seedProviderModel(db, { tier: 'free', disabled: true });
    expect(new RegistryService().getCandidates()).toHaveLength(0);
  });

  test('does not widen the provider allowlist merely because a key exists', () => {
    seedProviderModel(db, { name: 'unapproved-lab', tier: 'free' });
    expect(new RegistryService().getCandidates()).toHaveLength(0);
  });
});
