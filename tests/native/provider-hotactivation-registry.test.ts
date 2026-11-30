import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { makeProviderDatabase, seedProviderModel } from './fixtures/provider-availability-db.js';
import { createProviderRoutingPolicy } from '../../services/registry/src/provider-routing-policy.js';

const db = makeProviderDatabase();
db.exec(`ALTER TABLE settings ADD COLUMN updated_at TEXT;
 CREATE TABLE admin_audit_log (id TEXT, timestamp TEXT, admin_key_hash TEXT, action TEXT, resource_type TEXT, resource_id TEXT, details TEXT);`);
const wrapper = {
 prepare: (sql: string) => db.prepare(sql),
 transaction: (work: () => void) => { db.transaction(work)(); },
};
mock.module('@dmr-x/db', () => ({ getDb: () => wrapper, createNamespacedCache: () => ({}) }));
const { RegistryService } = await import('../../services/registry/src/registry.service.js');
const { discoverOpenAIModels } = await import('../../services/registry/src/model-discovery.js');
const previous = process.env.DMRX_PROVIDER_ALLOWLIST;
const policy = () => createProviderRoutingPolicy(wrapper, { now: () => '2026-10-20', newId: () => crypto.randomUUID() });
beforeEach(() => {
 process.env.DMRX_PROVIDER_ALLOWLIST = 'inception';
 db.exec('DELETE FROM settings; DELETE FROM admin_audit_log; DELETE FROM model_classifications; DELETE FROM model_profiles; DELETE FROM provider_keys; DELETE FROM providers;');
});
afterAll(() => {
 if (previous === undefined) delete process.env.DMRX_PROVIDER_ALLOWLIST;
 else process.env.DMRX_PROVIDER_ALLOWLIST = previous;
 db.close();
});
test('explicit enable survives new registry instances without authorizing unrelated credentials', () => {
 const { provider } = seedProviderModel(db, { name: 'approved-lab', tier: 'paid' });
 seedProviderModel(db, { name: 'other-lab' });
 policy().set({ providerId: provider, enabled: true, actorHash: 'a'.repeat(16), source: 'activate' });
 expect(new RegistryService().getCandidates().map(x => x.providerId)).toEqual([provider]);
 expect(new RegistryService().getCandidates()[0]?.pricingTier).toBe('paid');
});
test('explicit deny wins over baseline and unrestricted deployment', () => {
 const { provider } = seedProviderModel(db);
 policy().set({ providerId: provider, enabled: false, actorHash: 'a'.repeat(16), source: 'apikey' });
 expect(new RegistryService().getCandidates()).toHaveLength(0);
 process.env.DMRX_PROVIDER_ALLOWLIST = '';
 expect(new RegistryService().getCandidates()).toHaveLength(0);
});
test('explicit keyless enable is not excluded by the baseline credential exemption', () => {
 const { provider } = seedProviderModel(db, { name: 'ollama' });
 db.exec('DELETE FROM provider_keys');
 policy().set({ providerId: provider, enabled: true, actorHash: 'a'.repeat(16), source: 'activate' });
 expect(new RegistryService().getCandidates().map(x => x.providerId)).toEqual([provider]);
});
test('raw discovery preserves unknown/invalid prices as null and explicit zero as zero', async () => {
 const models = await discoverOpenAIModels({ baseUrl: 'https://fixture.invalid/v1',
  isReachable: async () => true,
  fetchImpl: (async () => Response.json({ data: [
   { id: 'unknown' }, { id: 'invalid', pricing: { input: '', output: -1, image: true } },
   { id: 'free', pricing: { prompt: '0', completion: '0' } },
  ] })) as typeof fetch,
 });
 expect(models[0]).toMatchObject({ inputCostPer1M: null, outputCostPer1M: null, costPerImage: null });
 expect(models[1]).toMatchObject({ inputCostPer1M: null, outputCostPer1M: null, costPerImage: null });
 expect(models[2]).toMatchObject({ inputCostPer1M: 0, outputCostPer1M: 0, costPerImage: null });
});
test('strict activation discovery throws sanitized failures rather than reporting an empty success', async () => {
 for (const fetchImpl of [
  async () => new Response('', {status:503}),
  async () => { throw new Error('fixture upstream private details'); },
 ]) {
  await expect(discoverOpenAIModels({baseUrl:'https://fixture.invalid/v1',throwOnError:true,
   fetchImpl:fetchImpl as typeof fetch})).rejects.toThrow('Provider model discovery failed');
 }
});
