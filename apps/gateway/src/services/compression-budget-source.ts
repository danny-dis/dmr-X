import { createHash } from 'node:crypto';
import type { getDb } from '@dmr-x/db';
import type { QuotaVector } from '@dmr-x/quota';
import { buildBudgetPresentation, type BudgetModelFact, type BudgetQuotaFact } from './compression-budget.js';

interface ModelRow {
  provider_id: string;
  provider_name: string;
  model_id: string;
  is_healthy: number;
  has_free_tier: number | null;
  monthly_token_budget: number | null;
}
interface ObservationRow {
  provider_id: string;
  model_id: string | null;
  key_id: string;
  requests_limit: number | null;
  requests_remaining: number | null;
  requests_reset_at: string | null;
  tokens_limit: number | null;
  tokens_remaining: number | null;
  tokens_reset_at: string | null;
  last_updated: string;
}
const epoch = (value: string | null): number | null => {
  if (!value) return null;
  const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z' : value;
  const time = Date.parse(utc);
  return Number.isFinite(time) ? time : null;
};

// Historical storage only: matches quota-observation-state.ts, never an ingress rule.
const historicalFingerprint = (key: string): string => /^[a-f0-9]{16}$/.test(key)
  ? key : createHash('sha256').update(key).digest('hex').slice(0, 16);

function readObservations(db: Pick<ReturnType<typeof getDb>, 'prepare'>, providers: string[]): ObservationRow[] {
  if (!providers.length) return [];
  const query = db.prepare(`
    WITH ranked AS (
      SELECT *, rowid AS observation_order,
        ROW_NUMBER() OVER (PARTITION BY provider_id, key_id, model_id
          ORDER BY julianday(last_updated) DESC, rowid DESC) AS tuple_rank
      FROM provider_key_rate_limits
      WHERE provider_id IN (${providers.map(() => '?').join(',')})
    )
    SELECT * FROM ranked WHERE tuple_rank = 1
    ORDER BY julianday(last_updated) DESC, observation_order DESC
    LIMIT 512 OFFSET ?
  `);
  const newest = new Map<string, ObservationRow>();
  // Page exact tuples until 2001 canonical identities, not 2001 raw rows.
  // This bounds retained memory without letting historical duplicates consume the cap.
  for (let offset = 0; ; offset += 512) {
    const page = query.all(...providers, offset) as ObservationRow[];
    for (const row of page) {
      const keyId = historicalFingerprint(row.key_id);
      const identity = JSON.stringify([row.provider_id, keyId, row.model_id]);
      if (!newest.has(identity)) newest.set(identity, { ...row, key_id: keyId });
      if (newest.size > 2000) return [...newest.values()];
    }
    if (page.length < 512) return [...newest.values()];
  }
}

function isAdministrativeBulkhead(dim: QuotaVector['dimensions'][number], providerId: string): boolean {
  // Recognize only the existing registerUpstreamBulkheadVector configuration policy.
  return dim.unit === 'concurrency' && dim.scope === 'upstream' && dim.scopeId === providerId &&
    dim.staleAfterMs === Infinity && dim.resetAtMs === null && dim.replenishment === 'unknown' &&
    dim.confidence === 1 && dim.limit !== null && Number.isFinite(dim.limit) && dim.limit > 0 &&
    dim.remaining === dim.limit;
}

export function readCompressionBudget(
  db: Pick<ReturnType<typeof getDb>, 'prepare'>,
  getVector: (providerId: string, modelId: string, keyId: string) => QuotaVector | undefined,
  now: number,
) {
  const rows = db.prepare(`
    SELECT mc.provider_id, mc.model_id, mc.has_free_tier,
      p.name AS provider_name, p.is_healthy,
      COALESCE(mp.monthly_token_budget, mc.monthly_budget) AS monthly_token_budget
    FROM model_classifications mc
    JOIN providers p ON p.id = mc.provider_id
    LEFT JOIN model_profiles mp ON mp.provider_id = mc.provider_id AND mp.model_id = mc.model_id
    ORDER BY mc.provider_id, mc.model_id LIMIT 501
  `).all() as ModelRow[];
  const models: BudgetModelFact[] = rows.slice(0, 500).map(row => ({
    providerId: row.provider_id, providerName: row.provider_name, modelId: row.model_id,
    healthy: row.is_healthy === 1,
    freeTier: row.has_free_tier === null ? null : row.has_free_tier === 1,
    monthlyTokenEstimate: row.monthly_token_budget,
  }));
  const observations = readObservations(db, [...new Set(models.map(m => m.providerId))]);
  const facts: BudgetQuotaFact[] = [];
  for (const row of observations.slice(0, 2000)) {
    const vector = row.model_id === null ? undefined : getVector(row.provider_id, row.model_id, row.key_id);
    const dimensions = vector?.dimensions ?? [];
    for (const dim of dimensions) facts.push({
      providerId: row.provider_id, modelId: row.model_id, poolId: vector?.poolId ?? null,
      unit: dim.unit, scope: dim.scope, remaining: dim.remaining, limit: dim.limit,
      resetAtMs: dim.resetAtMs, state: dim.state, observedAtMs: dim.observedAtMs,
      staleAfterMs: dim.staleAfterMs, source: 'quota-vector',
      freshnessPolicy: isAdministrativeBulkhead(dim, row.provider_id) ? 'administrative-concurrency' : 'measured-quota',
    });
    for (const axis of ['requests', 'tokens'] as const) {
      const remaining = axis === 'requests' ? row.requests_remaining : row.tokens_remaining;
      const limit = axis === 'requests' ? row.requests_limit : row.tokens_limit;
      const unit = axis === 'tokens' ? 'total_tokens' : 'requests';
      const resetAtMs = epoch(axis === 'requests' ? row.requests_reset_at : row.tokens_reset_at);
      if (remaining === null && limit === null) continue;
      if (dimensions.some(dim => dim.unit === unit && dim.resetAtMs === resetAtMs)) continue;
      // COALESCE retains absent axes. Row time cannot establish axis freshness, even for zero.
      facts.push({ providerId: row.provider_id, modelId: row.model_id, poolId: null,
        unit, scope: 'unverified', remaining: null, limit, resetAtMs, state: 'unknown',
        observedAtMs: epoch(row.last_updated) ?? 0, staleAfterMs: 300_000, source: 'response-headers',
        freshnessPolicy: 'row-metadata-only' });
    }
  }
  // Key fingerprints and raw pool/scope identifiers never leave this reader/helper boundary.
  return buildBudgetPresentation(models, facts, now, rows.length > 500 || observations.length > 2000);
}
