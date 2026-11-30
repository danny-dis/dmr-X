import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CohereAdapter } from '@dmr-x/adapters';
import { Router } from '@dmr-x/router';
import type { ProviderModel, UnifiedRequest } from '@dmr-x/core';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { DatabaseSync } from 'node:sqlite';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';

let upstream: Server;
let payloads: Array<{ model: string; max_tokens?: number }>;
let adapter: CohereAdapter;
const candidate = (modelId: string, maxOutputTokens: number): ProviderModel => ({
  providerId: 'owned', providerName: 'owned', modelId, maxOutputTokens,
  modality: 'llm', intelligenceLayer: 'executor', capabilityTier: 'balanced', capabilities: ['tool_use'],
  costPerInputToken: 0, costPerOutputToken: 0, costPerImage: 0, qualityScore: .9, isHealthy: true,
  contextLength: 999999, pricingTier: 'free',
});
const request = (max_tokens: number): UnifiedRequest => ({ modality: 'llm', model: 'owned/auto', stream: false, max_tokens,
  messages: [{ role: 'user', content: 'owned fixture only' }], metadata: { freeTierStrategy: 'free_only' } });
beforeEach(async () => {
  payloads = [];
  upstream = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const payload = JSON.parse(body); payloads.push(payload);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'fixture answer' }] },
      finish_reason: 'COMPLETE', usage: { tokens: { input_tokens: 3, output_tokens: 2 } } }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  adapter = new CohereAdapter(); await adapter.initialize({
    baseUrl: `http://127.0.0.1:${(upstream.address() as {port: number}).port}`, apiKey: 'owned-synthetic',
  });
});
afterEach(async () => { upstream?.closeAllConnections(); await new Promise<void>(r => upstream?.close(() => r())); });

describe('actual selected model output limit at owned provider HTTP boundary', () => {
  it('looks up output metadata by exact provider identity and bare model, with id precedence', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT UNIQUE);
        CREATE TABLE model_profiles (provider_id TEXT, model_id TEXT, max_output_tokens, context_window INTEGER);
        INSERT INTO providers VALUES ('uuid-one', 'owned'), ('uuid-two', 'uuid-one');
        INSERT INTO model_profiles VALUES ('uuid-one','actual',257,999999), ('uuid-two','actual',7,999999),
          ('uuid-one','owned/actual',3,999999), ('uuid-one','unknown',NULL,999999);`);
      const lookup = createModelOutputLimitResolver(db);
      expect(lookup('uuid-one', 'actual')).toBe(257);
      expect(lookup('owned', 'actual')).toBe(257);
      expect(lookup('uuid-two', 'actual')).toBe(7);
      expect(lookup('missing', 'actual')).toBeUndefined();
      expect(lookup('owned', 'actual-missing')).toBeUndefined();
      expect(lookup('owned', 'unknown')).toBeNull();
      const executor = createGatewayAdapterExecutor(() => adapter, lookup);
      await executor.execute('owned', 'actual', request(32000));
      expect(payloads).toMatchObject([{ model: 'actual', max_tokens: 257 }]);
      db.prepare('UPDATE model_profiles SET max_output_tokens = 129 WHERE provider_id = ? AND model_id = ?').run('uuid-one','actual');
      await executor.execute('uuid-one', 'actual', request(32000));
      expect(payloads[1]).toMatchObject({ model: 'actual', max_tokens: 129 });
    } finally { db.close(); }
  });
  it('clamps an alias request using the selected candidate, not its context window', async () => {
    const router = new Router({ enableDecomposition: false });
    router.setCandidates([candidate('command-r7b-12-2024', 4096)]);
    router.setAdapterExecutor(createGatewayAdapterExecutor(() => adapter,
      (providerId, modelId) => router.getCandidate(providerId, modelId)?.maxOutputTokens));
    const input = request(32000);
    const result = await router.route(input, { path: '/v1/chat/completions' });
    expect(result.response?.message?.content).toBe('fixture answer');
    expect(payloads).toMatchObject([{ model: 'command-r7b-12-2024', max_tokens: 4096 }]);
    expect(input.max_tokens).toBe(32000);
  });
});
