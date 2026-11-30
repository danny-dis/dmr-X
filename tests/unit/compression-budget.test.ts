import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { QuotaVector } from '@dmr-x/quota';
import { describe, expect, it } from 'vitest';
import { buildBudgetPresentation, type BudgetModelFact, type BudgetQuotaFact } from '../../apps/gateway/src/services/compression-budget.js';
import { readCompressionBudget } from '../../apps/gateway/src/services/compression-budget-source.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  const migrations = readFileSync(new URL('../../packages/db/src/migrations-data.ts', import.meta.url), 'utf8');
  for (const table of ['providers', 'model_profiles']) {
    const ddl = [...migrations.matchAll(new RegExp(`CREATE TABLE(?: IF NOT EXISTS)? ${table} \\([\\s\\S]*?\\n\\);`, 'g'))].at(-1)?.[0];
    if (!ddl) throw new Error(`Missing production DDL: ${table}`);
    db.exec(ddl);
  }
  for (const migration of ['030_dynamic_rate_limits.sql', '033_model_classifications.sql']) {
    db.exec(readFileSync(new URL(`../../packages/db/src/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO providers (id,name,adapter_type) VALUES ('p','Cloud','fixture'), ('q','Other','fixture');
    INSERT INTO model_classifications (provider_id,model_id,has_free_tier,monthly_budget)
    VALUES ('p','a',1,1000), ('p','b',1,1000)`);
  return db;
}
const current = '2026-10-21T11:00:00.000Z';
const now = Date.parse(current) + 1000;
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);
function insert(db: DatabaseSync, id: string, key: string, remaining: number, time = current,
  model: string | null = null, provider = 'p') {
  db.prepare(`INSERT INTO provider_key_rate_limits
    (id,key_id,provider_id,model_id,requests_limit,requests_remaining,last_updated)
    VALUES (?,?,?,?,100,?,?)`).run(id, key, provider, model, remaining, time);
}
function read(db: DatabaseSync, getVector: Parameters<typeof readCompressionBudget>[1] = () => undefined) {
  const before = db.prepare('SELECT * FROM provider_key_rate_limits ORDER BY rowid').all();
  const result = readCompressionBudget(db as unknown as Parameters<typeof readCompressionBudget>[0], getVector, now);
  expect(db.prepare('SELECT * FROM provider_key_rate_limits ORDER BY rowid').all()).toEqual(before);
  return result;
}
function vector(unit: QuotaVector['dimensions'][number]['unit'] = 'concurrency', staleAfterMs = 300_000): QuotaVector {
  return { providerId: 'p', modelId: 'a', keyId: 'private-fixture', poolId: 'private-pool', lastObservedAtMs: now,
    dimensions: [{ unit, scope: 'upstream', scopeId: 'p', limit: 4, remaining: 4, state: 'available',
      confidence: 1, replenishment: 'unknown', resetAtMs: null, observedAtMs: now, staleAfterMs }] };
}

const models: BudgetModelFact[] = [
  { providerId: 'p', providerName: 'Cloud', modelId: 'a', healthy: true, freeTier: true, monthlyTokenEstimate: 1000 },
  { providerId: 'p', providerName: 'Cloud', modelId: 'b', healthy: true, freeTier: true, monthlyTokenEstimate: 1000 },
  { providerId: 'q', providerName: 'Unknown', modelId: 'c', healthy: false, freeTier: null, monthlyTokenEstimate: null },
];
const fact: BudgetQuotaFact = { providerId: 'p', modelId: 'a', poolId: 'raw-organization-pool',
  unit: 'total_tokens', scope: 'organization', remaining: 100, limit: 200, resetAtMs: 5000,
  state: 'available', observedAtMs: 1000, staleAfterMs: 1000, source: 'quota-vector' };

describe('budget truth and pooling', () => {
  it('deduplicates only explicit identical pool/window/unit facts without adding model estimates', () => {
    const result = buildBudgetPresentation(models, [fact, { ...fact, modelId: 'b', remaining: 90 }], 1500);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]).toMatchObject({ remaining: 90, modelCount: 2 });
    expect(result.monthlyEntitlementTokens).toBeNull();
    expect(result.providers[0]).toMatchObject({ monthlyTokenEstimate: 1000, termsRisk: 'unverified' });
    expect(JSON.stringify(result)).not.toContain('raw-organization-pool');
  });
  it('does not guess sharing or uncapped/free entitlement for missing facts', () => {
    const result = buildBudgetPresentation(models, [{ ...fact, poolId: null }], 1500);
    expect(result.pools).toEqual([]); expect(result.unpooledObservations).toHaveLength(1);
    expect(result.providers[0].pooling).toBe('unknown');
    expect(result.providers[1]).toMatchObject({ freeTier: 'unknown', monthlyTokenEstimate: null, termsRisk: 'unverified' });
  });
  it('isolates windows and units, withholding stale or partially unknown balances', () => {
    expect(buildBudgetPresentation(models, [fact, { ...fact, resetAtMs: 6000 }, { ...fact, unit: 'requests' }], 1500).pools).toHaveLength(3);
    expect(buildBudgetPresentation(models, [fact], 2500).pools[0]).toMatchObject({ state: 'stale', remaining: null });
    expect(buildBudgetPresentation(models, [fact, { ...fact, remaining: null }], 1500).pools[0]).toMatchObject({ state: 'unknown', remaining: null });
    expect(buildBudgetPresentation(models, [{ ...fact, remaining: 0, state: 'exhausted' }], 1500).pools[0]).toMatchObject({ state: 'exhausted', remaining: 0 });
  });
  it('keeps truncated snapshots explicit', () => {
    expect(buildBudgetPresentation([], [], 1, true)).toMatchObject({ truncated: true, monthlyEntitlementTokens: null, pools: [], providers: [] });
  });
  it('reads the current schema, keeps header facts unpooled, and never exposes credential IDs', () => {
    const db = fixture();
    try {
      insert(db, 'header', 'private-key-fingerprint', 5, '1970-01-01T00:00:01.000Z', 'a');
      db.exec("UPDATE provider_key_rate_limits SET tokens_limit=200, tokens_remaining=100");
      const result = readCompressionBudget(db as unknown as Parameters<typeof readCompressionBudget>[0], () => undefined, 1500);
      expect(result.providers[0].monthlyTokenEstimate).toBe(1000);
      expect(result.pools).toHaveLength(0);
      expect(result.unpooledObservations).toHaveLength(2);
      expect(result.unpooledObservations.every(row => row.remaining === null && row.state === 'unknown')).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private-key-fingerprint');
    } finally { db.close(); }
  });
});

describe('required budget review regressions', () => {
  it('CB-01 selects one newest NULL-model row with rowid ties and mixed timestamp formats', () => {
    const db = fixture();
    try {
      insert(db, 'old', 'private-fixture', 90, '2026-10-21T10:00:00.000Z');
      insert(db, 'tie-first', 'private-fixture', 40, '2026-10-21 11:00:00');
      insert(db, 'tie-last', 'private-fixture', 0, current);
      db.exec("UPDATE provider_key_rate_limits SET requests_limit=17 WHERE id='tie-last'");
      const result = read(db);
      expect(result.truncated).toBe(false);
      expect(result.unpooledObservations).toHaveLength(1);
      expect(result.unpooledObservations[0]).toMatchObject({ observedAtMs: Date.parse(current), limit: 17 });
      expect(JSON.stringify(result)).not.toContain('private-fixture');
    } finally { db.close(); }
  });
  it('CB-01 normalizes historical raw/hash identities but never merges provider or model scopes', () => {
    const db = fixture();
    try {
      db.exec("INSERT INTO model_classifications (provider_id,model_id) VALUES ('q','a')");
      insert(db, 'legacy', 'private-fixture', 90, '2026-10-21T10:59:00Z');
      insert(db, 'hashed', fingerprint('private-fixture'), 0);
      insert(db, 'model', fingerprint('private-fixture'), 50, current, 'a');
      insert(db, 'provider', fingerprint('private-fixture'), 60, current, null, 'q');
      const result = read(db);
      expect(result.unpooledObservations).toHaveLength(3);
      expect(result.unpooledObservations.filter(row => row.providerId === 'p')).toHaveLength(2);
      let lookup = '';
      read(db, (_provider, _model, key) => { lookup = key; return undefined; });
      expect(lookup).toBe(fingerprint('private-fixture'));
      expect(JSON.stringify(result)).not.toContain(fingerprint('private-fixture'));
    } finally { db.close(); }
  });
  it('CB-01 deduplicates before the cap and filters invisible providers before limiting', () => {
    const db = fixture();
    try {
      db.exec('BEGIN');
      for (let i = 0; i < 2100; i++) {
        insert(db, `duplicate-${i}`, 'same-private-key', 90);
        insert(db, `invisible-${i}`, `invisible-${i}`, 90, current, null, 'q');
      }
      insert(db, 'other', 'other-private-key', 0, '2026-10-21T10:59:59Z');
      db.exec('COMMIT');
      const result = read(db);
      expect(result.unpooledObservations).toHaveLength(2);
      expect(result.truncated).toBe(false);
    } finally { db.close(); }
  });
  it('CB-01 does not truncate canonical raw/hash pairs across page boundaries', () => {
    const db = fixture();
    try {
      db.exec('BEGIN');
      for (let i = 0; i < 1100; i++) {
        insert(db, `raw-${i}`, `private-pair-${i}`, 90, '2026-10-21T10:59:59Z');
        insert(db, `hash-${i}`, fingerprint(`private-pair-${i}`), 0);
      }
      db.exec('COMMIT');
      const result = read(db);
      expect(result.unpooledObservations).toHaveLength(1100);
      expect(result.truncated).toBe(false);
      expect(result.unpooledObservations.every(row => row.observedAtMs === Date.parse(current))).toBe(true);
    } finally { db.close(); }
  });
  it('CB-01 caps unique canonical identities with honest partial coverage in parsed-time order', () => {
    const db = fixture();
    try {
      db.exec('BEGIN');
      insert(db, 'newest', 'newest-private-key', 0, '2026-10-21 11:00:00');
      for (let i = 0; i < 2000; i++) insert(db, `unique-${i}`, `unique-${i}`, 90, '2026-10-21T10:59:59.000Z');
      db.exec('COMMIT');
      const result = read(db);
      expect(result.unpooledObservations).toHaveLength(2000);
      expect(result.truncated).toBe(true);
      expect(result.unpooledObservations[0].observedAtMs).toBe(Date.parse(current));
    } finally { db.close(); }
  });
  it('CB-02 retains exhausted request and token header axes alongside a concurrency-only vector', () => {
    const db = fixture();
    try {
      insert(db, 'headers', fingerprint('private-fixture'), 0, current, 'a');
      db.exec('UPDATE provider_key_rate_limits SET tokens_remaining=0, tokens_limit=200');
      const result = read(db, () => vector());
      expect(result.pools).toHaveLength(1);
      expect(result.unpooledObservations.map(row => row.unit)).toEqual(['requests', 'total_tokens']);
      expect(result.unpooledObservations.every(row => row.remaining === null && row.state === 'unknown')).toBe(true);
    } finally { db.close(); }
  });
  it('CB-02 avoids a covered header axis without dropping different units or reset windows', () => {
    const db = fixture();
    try {
      insert(db, 'headers', fingerprint('private-fixture'), 0, current, 'a');
      db.exec('UPDATE provider_key_rate_limits SET tokens_remaining=100, tokens_limit=200');
      expect(read(db, () => vector('requests')).unpooledObservations.map(row => row.unit)).toEqual(['total_tokens']);
      db.exec("UPDATE provider_key_rate_limits SET requests_reset_at='2026-10-21T11:01:00Z'");
      expect(read(db, () => vector('requests')).unpooledObservations.map(row => row.unit)).toEqual(['requests', 'total_tokens']);
    } finally { db.close(); }
  });
  it('CB-03 requests-only COALESCE updates cannot refresh retained token entitlement', () => {
    const db = fixture();
    try {
      insert(db, 'partial', fingerprint('private-fixture'), 50, '2026-10-21T10:00:00Z', 'a');
      db.exec('UPDATE provider_key_rate_limits SET tokens_remaining=100, tokens_limit=200');
      db.prepare(`UPDATE provider_key_rate_limits SET requests_remaining=COALESCE(?,requests_remaining),
        tokens_remaining=COALESCE(?,tokens_remaining), tokens_reset_at=COALESCE(?,tokens_reset_at), last_updated=?
        WHERE id='partial'`).run(40, null, null, current);
      expect(db.prepare("SELECT tokens_remaining FROM provider_key_rate_limits WHERE id='partial'").get()).toEqual({ tokens_remaining: 100 });
      const token = read(db).unpooledObservations.find(row => row.unit === 'total_tokens');
      expect(token).toMatchObject({ state: 'unknown', remaining: null, freshnessPolicy: 'row-metadata-only' });
    } finally { db.close(); }
  });
  for (const ttl of [NaN, undefined, -1, 0, -Infinity, Infinity]) {
    it(`CB-04 rejects measured-quota TTL ${String(ttl)}`, () => {
      const result = buildBudgetPresentation(models, [{ ...fact, staleAfterMs: ttl as number }], 1500);
      expect(result.pools[0].state).not.toBe('available');
      expect(result.pools[0].remaining).toBeNull();
    });
  }
  it('CB-04 permits Infinity only for an explicit administrative concurrency policy', () => {
    const admin = { ...fact, unit: 'concurrency', scope: 'upstream', resetAtMs: null, staleAfterMs: Infinity,
      freshnessPolicy: 'administrative-concurrency' as const };
    expect(buildBudgetPresentation(models, [admin], 1500).pools[0]).toMatchObject({ state: 'available', remaining: 100,
      freshnessPolicy: 'administrative-concurrency' });
    for (const change of [{ unit: 'total_tokens' }, { scope: 'account' }, { source: 'response-headers' as const }]) {
      expect(buildBudgetPresentation(models, [{ ...admin, ...change }], 1500).pools[0].remaining).toBeNull();
    }
  });
  it('CB-04 distinguishes the existing configured bulkhead signature from measured Infinity', () => {
    const db = fixture();
    try {
      insert(db, 'runtime', fingerprint('private-fixture'), 0, current, 'a');
      expect(read(db, () => vector('concurrency', Infinity)).pools[0]).toMatchObject({ state: 'available', freshnessPolicy: 'administrative-concurrency' });
      expect(read(db, () => vector('total_tokens', Infinity)).pools[0].remaining).toBeNull();
      expect(read(db, () => vector('total_tokens', NaN)).pools[0].remaining).toBeNull();
    } finally { db.close(); }
  });
});
