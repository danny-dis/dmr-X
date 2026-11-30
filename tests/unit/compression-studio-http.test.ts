import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFixture, type CompressionHttpFixture } from './compression-studio-http.fixture.js';
import type { CompressionPreview } from '../../apps/gateway/src/services/compression-preview.js';
import type { BudgetPresentation } from '../../apps/gateway/src/services/compression-budget.js';

let f: CompressionHttpFixture;
let before: ReturnType<CompressionHttpFixture['readback']>;
const preview = '/v1/compression/preview';
const alias = '/v1/admin/compression/preview';
const budgets = '/v1/admin/compression/budgets';
const body = { text: 'small fixture text', minTokensToCompress: 100 };
async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return await response.json() as T;
}
function noPrivateValues(value: unknown) {
  const text = JSON.stringify(value);
  for (const marker of f.privateMarkers) expect(text.includes(marker)).toBe(false);
  expect(text).not.toMatch(/"(?:key_id|keyId|key_hash|key_lookup_hash|apiKey|poolId|scopeId)"\s*:/);
}
function accounting(result: CompressionPreview) {
  expect(result.tokenBasis).toBe('characters-divided-by-four');
  expect(result.originalTokens).toBe(Math.ceil(result.input.length / 4));
  expect(result.compressedTokens).toBe(Math.ceil(result.output.length / 4));
  expect(result.saved).toBe(result.originalTokens - result.compressedTokens);
  expect(result.saved).toBeGreaterThanOrEqual(0);
  expect(result.ratio).toBe(result.originalTokens ? result.saved / result.originalTokens : 0);
  expect(result.saved).toBe(result.stages.reduce((sum, stage) => sum + stage.dropped, 0));
  let tokens = result.originalTokens;
  for (const stage of result.stages) {
    expect(stage.tokensIn).toBe(tokens);
    expect(stage.kept).toBe(stage.tokensOut);
    expect(stage.dropped).toBe(stage.tokensIn - stage.tokensOut);
    expect(stage.outputSnippet.length).toBeLessThanOrEqual(400);
    tokens = stage.tokensOut;
  }
  expect(tokens).toBe(result.compressedTokens);
}

// A real socket, real native DB + current migrations, and unmocked central authentication.
// Frozen auth modes cannot safely be varied in-process; run this file in an isolated worker.
describe('Compression Studio integrated production-auth loopback HTTP', { concurrent: false }, () => {
  // Cold source imports have their own budget; each HTTP request still has a five-second deadline.
  beforeAll(async () => { f = await createFixture(); }, 60_000);
  afterAll(async () => {
    if (!f) return;
    const dir = f.dataDir;
    await f.close();
    expect(existsSync(dir)).toBe(false);
  });
  beforeEach(() => { before = f.readback(); });
  afterEach(() => {
    expect(f.readback()).toEqual(before); // Excludes only legitimate auth.last_used_at.
    expect(f.upstreamAttempts).toEqual([]);
  });

  it('rejects anonymous and wrong keys centrally before schema validation', async () => {
    for (const token of [undefined, f.tokens.wrong]) {
      for (const path of [preview, alias, budgets]) {
        const response = await f.request(path, path === budgets ? undefined : { text: 123 }, token);
        expect(response.status).toBe(401);
        const rejected = await response.json() as { code?: string };
        expect(rejected.code).toBe('AUTHENTICATION_ERROR');
        noPrivateValues(rejected);
      }
    }
  });

  it('authenticates salted tenant keys without promoting tenant admins', async () => {
    expect(f.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    for (const token of [f.tokens.tenant, f.tokens.tenantAdmin]) {
      expect(await json(await f.request(preview, body, token))).toMatchObject({
        input: body.text, output: body.text, saved: 0, skipped: 'below-threshold', stages: [],
      });
      for (const path of [alias, budgets]) {
        const response = await f.request(path, path === budgets ? undefined : body, token);
        expect(response.status).toBe(401);
        noPrivateValues(await response.json());
      }
    }
    const stored = f.db.prepare('SELECT key_hash,key_lookup_hash,last_used_at FROM api_keys WHERE id=?')
      .get(f.ids.tenantKey)!;
    expect(stored.key_hash).toMatch(/^[a-f0-9]{32}:[a-f0-9]{64}$/);
    expect(stored.key_lookup_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.last_used_at).toBeTruthy();
    expect(await json(await f.request(preview, body, f.tokens.tenant, 'x-api-key'))).toMatchObject({ output: body.text });
  });

  it('checks the salted verifier even when the indexed lookup hash matches', async () => {
    const stored = f.db.prepare('SELECT key_hash FROM api_keys WHERE id=?').get(f.ids.tenantKey)!;
    try {
      f.db.prepare('UPDATE api_keys SET key_hash=? WHERE id=?').run('0'.repeat(64), f.ids.tenantKey);
      const response = await f.request(preview, body, f.tokens.tenant);
      expect(response.status).toBe(401);
      noPrivateValues(await response.json());
    } finally {
      f.db.prepare('UPDATE api_keys SET key_hash=? WHERE id=?').run(stored.key_hash, f.ids.tenantKey);
    }
  });

  it('accepts the global-admin alias, not the tenant-only path, with identical preview output', async () => {
    const tenant = await json<CompressionPreview>(await f.request(preview, body, f.tokens.tenant));
    const admin = await json<CompressionPreview>(await f.request(alias, body, f.tokens.globalAdmin));
    expect(admin).toEqual(tenant);
    expect(await json(await f.request(alias, body, f.tokens.globalAdmin, 'x-api-key'))).toEqual(admin);
    // The real central middleware treats non-admin preview as a tenant-key route.
    const rejected = await f.request(preview, body, f.tokens.globalAdmin);
    expect(rejected.status).toBe(401);
    await rejected.arrayBuffer();
  });

  it('returns complete local-engine output and stable accounting without touching live Headroom config', async () => {
    const text = Array.from({ length: 90 }, (_, i) => `const item_${i} = "literal-${i}"; // remove-${i}\n`).join('');
    const expected = Array.from({ length: 90 }, (_, i) => `const item_${i} = "literal-${i}"; \n`).join('');
    const payload = { text, engine: 'comment-strip', minTokensToCompress: 0,
      commentStripOptions: { language: 'javascript' } };
    const first = await json<CompressionPreview>(await f.request(preview, payload, f.tokens.tenant));
    expect(first.input).toBe(text);
    expect(first.output).toBe(expected);
    expect(first.output.length).toBeGreaterThan(400);
    expect(first.resolvedEngines).toEqual(['comment-strip']);
    expect(first.stages[0].outputSnippet).toBe(first.output.slice(0, 400));
    accounting(first);
    for (let i = 0; i < 3; i++) {
      expect(await json(await f.request(preview, payload, f.tokens.tenant))).toEqual(first);
      expect(await json(await f.request(alias, payload, f.tokens.globalAdmin))).toEqual(first);
    }
    for (const [engine, text, resolved] of [
      ['rtk', 'git status\n' + 'repeated diagnostic\n'.repeat(100), 'rtk'],
      ['caveman', 'This is an explanation that can be shortened. '.repeat(100), 'caveman'],
      ['auto', 'git status\n' + 'repeated diagnostic\n'.repeat(100), 'rtk'],
    ]) {
      const result = await json<CompressionPreview>(await f.request(preview, { text, engine, minTokensToCompress: 0 }, f.tokens.tenant));
      expect(result.engine).toBe(engine);
      expect(result.resolvedEngines).toEqual([resolved]);
      expect(result.input).toBe(text);
      accounting(result);
    }
  });

  it('enforces schema bounds/options, rejects Headroom with 422, and never substitutes an engine', async () => {
    const invalid = [
      {}, { text: '' }, { text: 'x'.repeat(50_001) }, { text: 123 },
      { text: 'x', enabled: true }, { text: 'x', engine: 'remote' },
      { text: 'x', minTokensToCompress: -1 }, { text: 'x', minTokensToCompress: 0.5 },
      { text: 'x', minTokensToCompress: 1_000_001 },
      { text: 'x', rtkOptions: { maxItems: 0 } }, { text: 'x', rtkOptions: { maxRepeated: 1001 } },
      { text: 'x', rtkOptions: { unknown: true } }, { text: 'x', cavemanOptions: { aggressiveness: 4 } },
      { text: 'x', cavemanOptions: { maxLineLength: 0 } },
      { text: 'x', commentStripOptions: { language: 'not-a-language' } },
      { text: 'x', commentStripOptions: { unknown: true } },
    ];
    for (const [path, token] of [[preview, f.tokens.tenant], [alias, f.tokens.globalAdmin]] as const) {
      for (const payload of invalid) {
        const rejected = await json<{ error: string }>(await f.request(path, payload, token), 400);
        expect(rejected.error).toBe('Invalid request');
        expect(rejected).not.toHaveProperty('output');
      }
      const unavailable = await json<{ error: string }>(await f.request(path, { text: 'text', engine: 'headroom' }, token), 422);
      expect(unavailable.error).toContain('No remote request was made');
      expect(unavailable).not.toHaveProperty('output');
    }
    const defaults = await json<CompressionPreview>(await f.request(preview, { text: 'tiny' }, f.tokens.tenant));
    expect(defaults).toMatchObject({ engine: 'auto', output: 'tiny', skipped: 'below-threshold' });
    const upperBound = await json<CompressionPreview>(await f.request(preview,
      { text: 'x'.repeat(50_000), minTokensToCompress: 1_000_000 }, f.tokens.tenant));
    expect(upperBound.output).toBe(upperBound.input);
    expect(upperBound.output).toHaveLength(50_000);
    accounting(upperBound);
    const tooLarge = await f.request(preview, { text: 'x'.repeat(260_000) }, f.tokens.tenant);
    expect(tooLarge.status).toBe(413);
    await tooLarge.arrayBuffer();
  });

  it('reads actual current-schema budget facts with conservative balances and no private identities', async () => {
    const result = await json<BudgetPresentation>(await f.request(budgets, undefined, f.tokens.globalAdmin));
    expect(result.monthlyEntitlementTokens).toBeNull();
    expect(result.truncated).toBe(false);
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0]).toMatchObject({ id: f.ids.provider, modelCount: 2, healthy: true,
      monthlyTokenEstimate: 7000, budgetBasis: 'largest-model-estimate-not-additive',
      freeTier: 'catalog-listed', pooling: 'explicit-quota-pools', termsRisk: 'unverified' });
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]).toMatchObject({ id: 'pool-1', unit: 'total_tokens', remaining: 77,
      limit: 200, modelCount: 2, state: 'available', source: 'quota-vector' });
    expect(result.unpooledObservations).toHaveLength(2);
    for (const observation of result.unpooledObservations) expect(observation).toMatchObject({
      unit: 'requests', remaining: null, limit: 17, source: 'response-headers',
      state: 'unknown', freshnessPolicy: 'row-metadata-only',
    });
    expect(Number.isFinite(result.generatedAtMs)).toBe(true);
    noPrivateValues(result);
    const again = await json<BudgetPresentation>(await f.request(budgets, undefined, f.tokens.globalAdmin));
    expect({ ...again, generatedAtMs: 0 }).toEqual({ ...result, generatedAtMs: 0 });
  });

  it('declares partial coverage at the real reader model/identity caps without inventing totals', async () => {
    try {
      f.db.transaction(() => {
        for (let i = 0; i < 499; i++) f.db.prepare(`INSERT INTO model_classifications
          (provider_id,model_id,has_free_tier,monthly_budget) VALUES (?,?,1,1)`)
          .run(f.ids.provider, `limit-model-${String(i).padStart(4, '0')}`);
        for (let i = 0; i < 1999; i++) f.db.prepare(`INSERT INTO provider_key_rate_limits
          (id,key_id,provider_id,model_id,requests_limit,requests_remaining,last_updated)
          VALUES (?,?,?,NULL,9,0,?)`).run(`limit-observation-${i}`, `limit-private-${i}`, f.ids.provider,
            '2000-01-01T00:00:00.000Z');
      });
      const result = await json<BudgetPresentation>(await f.request(budgets, undefined, f.tokens.globalAdmin));
      expect(result.truncated).toBe(true);
      expect(result.monthlyEntitlementTokens).toBeNull();
      expect(result.providers[0].modelCount).toBe(500);
      expect(result.unpooledObservations).toHaveLength(2000);
      expect(result.pools).toHaveLength(1);
      expect(result.unpooledObservations.every(row => row.remaining === null)).toBe(true);
      expect(JSON.stringify(result)).not.toContain('limit-private-');
      noPrivateValues(result);
    } finally {
      f.db.transaction(() => {
        f.db.prepare('DELETE FROM model_classifications WHERE provider_id=? AND model_id LIKE ?')
          .run(f.ids.provider, 'limit-model-%');
        f.db.prepare('DELETE FROM provider_key_rate_limits WHERE provider_id=? AND id LIKE ?')
          .run(f.ids.provider, 'limit-observation-%');
      });
    }
  });

  it('returns 503 rather than fake budget estimates when the real schema source is unavailable', async () => {
    f.db.exec('ALTER TABLE model_classifications RENAME TO fixture_unavailable_classifications');
    try {
      const result = await json<{ error: string }>(await f.request(budgets, undefined, f.tokens.globalAdmin), 503);
      expect(result).toEqual({ error: 'Budget facts unavailable; no entitlement estimate was substituted' });
      noPrivateValues(result);
      expect(JSON.stringify(result)).not.toContain('model_classifications');
      expect(result).not.toHaveProperty('providers');
    } finally {
      f.db.exec('ALTER TABLE fixture_unavailable_classifications RENAME TO model_classifications');
    }
    await json(await f.request(budgets, undefined, f.tokens.globalAdmin));
  });
});
