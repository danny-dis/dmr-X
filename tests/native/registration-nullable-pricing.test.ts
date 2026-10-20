import { afterAll, expect, mock, test } from 'bun:test';
import { makeProviderDatabase } from './fixtures/provider-availability-db.js';

const db = makeProviderDatabase();
db.exec(`
 ALTER TABLE providers ADD COLUMN adapter_type TEXT;
 ALTER TABLE providers ADD COLUMN base_url TEXT;
 ALTER TABLE providers ADD COLUMN api_key_ref TEXT;
 ALTER TABLE providers ADD COLUMN config TEXT;
 ALTER TABLE providers ADD COLUMN tier TEXT;
 ALTER TABLE model_profiles ADD COLUMN display_name TEXT;
`);
const model = (modelId: string, inputCostPer1M: number | null) => ({
 modelId, displayName: modelId, modality: 'llm', contextWindow: null,
 maxOutputTokens: null, inputCostPer1M, outputCostPer1M: inputCostPer1M,
 costPerImage: null, capabilities: ['streaming'], specializations: [],
});
const catalogModel = (id: string, price?: number) => ({
 id, modalities: ['llm'], capabilities: ['tool_use'], specializations: [],
 inputCostPer1M: price, outputCostPer1M: price,
});
mock.module('@dmr-x/db', () => ({ getDb: () => ({ prepare: (sql: string) => db.prepare(sql) }) }));
mock.module('../../services/registry/src/provider-catalog.js', () => ({
 PROVIDER_CATALOG: [{ id: 'fixture-pricing', envKey: '', baseUrl: 'https://fixture.invalid',
  apiFormat: 'openai', models: [catalogModel('catalog-unknown'),
   catalogModel('explicit-free', 8), catalogModel('catalog-priced', 6)] }],
 getBenchmarkIntelligenceRank: () => undefined,
}));
mock.module('../../services/registry/src/model-discovery.js', () => ({
 OPENROUTER_VIRTUAL_MODEL_IDS: new Set(),
 discoverOpenAIModels: async () => [model('unknown', null), model('catalog-unknown', null),
  model('explicit-free', 0), model('catalog-priced', null), model('discovered-paid', 4)],
}));
const { autoRegisterProviders } = await import('../../services/registry/src/auto-register.js');
afterAll(() => db.close());
test('auto-registration preserves unknown, explicit zero and confirmed catalog prices in SQLite', async () => {
 expect(await autoRegisterProviders()).toEqual(['fixture-pricing']);
 const rows = db.query('SELECT model_id, input_cost_per_1k AS input, output_cost_per_1k AS output, cost_per_image AS image FROM model_profiles ORDER BY model_id').all();
 expect(rows).toEqual([
  { model_id: 'catalog-priced', input: 0.006, output: 0.006, image: null },
  { model_id: 'catalog-unknown', input: null, output: null, image: null },
  { model_id: 'discovered-paid', input: 0.004, output: 0.004, image: null },
  { model_id: 'explicit-free', input: 0, output: 0, image: null },
  { model_id: 'unknown', input: null, output: null, image: null },
 ]);
});
