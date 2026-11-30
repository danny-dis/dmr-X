export type BudgetFreshnessPolicy = 'measured-quota' | 'administrative-concurrency' | 'row-metadata-only';

export interface BudgetModelFact {
  providerId: string;
  providerName: string;
  modelId: string;
  healthy: boolean;
  freeTier: boolean | null;
  monthlyTokenEstimate: number | null;
}
export interface BudgetQuotaFact {
  providerId: string;
  modelId: string | null;
  poolId: string | null;
  unit: string;
  scope: string;
  remaining: number | null;
  limit: number | null;
  resetAtMs: number | null;
  state: string;
  observedAtMs: number;
  staleAfterMs: number;
  source: 'quota-vector' | 'response-headers';
  freshnessPolicy?: BudgetFreshnessPolicy;
}
export interface BudgetMeasurement {
  id: string;
  providerId: string;
  unit: string;
  scope: string;
  remaining: number | null;
  limit: number | null;
  resetAtMs: number | null;
  observedAtMs: number;
  state: string;
  modelCount: number;
  source: BudgetQuotaFact['source'];
  freshnessPolicy: BudgetFreshnessPolicy;
}
export interface BudgetProvider {
  id: string;
  name: string;
  healthy: boolean;
  modelCount: number;
  freeTier: 'catalog-listed' | 'not-listed' | 'unknown';
  monthlyTokenEstimate: number | null;
  budgetBasis: 'largest-model-estimate-not-additive' | 'unknown';
  pooling: 'explicit-quota-pools' | 'unknown';
  termsRisk: 'unverified';
}
export interface BudgetPresentation {
  generatedAtMs: number;
  monthlyEntitlementTokens: null;
  providers: BudgetProvider[];
  pools: BudgetMeasurement[];
  unpooledObservations: BudgetMeasurement[];
  truncated: boolean;
}

const amount = (value: number | null): number | null =>
  value !== null && Number.isFinite(value) && value >= 0 ? value : null;
const policy = (fact: BudgetQuotaFact): BudgetFreshnessPolicy =>
  fact.source === 'response-headers' ? 'row-metadata-only' : fact.freshnessPolicy ?? 'measured-quota';
const administrative = (fact: BudgetQuotaFact): boolean =>
  policy(fact) === 'administrative-concurrency' && fact.source === 'quota-vector' &&
  fact.unit === 'concurrency' && fact.scope === 'upstream' && fact.resetAtMs === null &&
  amount(fact.limit) !== null && fact.limit! > 0;

export function buildBudgetPresentation(
  models: BudgetModelFact[], facts: BudgetQuotaFact[], now: number, truncated = false,
): BudgetPresentation {
  const groups = new Map<string, BudgetQuotaFact[]>();
  const unpooled: BudgetQuotaFact[] = [];
  for (const fact of facts) {
    if (!fact.poolId) { unpooled.push(fact); continue; }
    // Only an explicit runtime identity establishes sharing, never equal RPM/TPM.
    const key = JSON.stringify([fact.providerId, fact.poolId, fact.unit, fact.scope, fact.resetAtMs, policy(fact)]);
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  const measure = (group: BudgetQuotaFact[], id: string): BudgetMeasurement => {
    const first = group[0];
    const invalidPolicy = group.some(f =>
      !(Number.isFinite(f.staleAfterMs) && f.staleAfterMs > 0) &&
      !(f.staleAfterMs === Infinity && administrative(f)));
    const stale = group.some(f => !Number.isFinite(now) || !Number.isFinite(f.observedAtMs) ||
      f.observedAtMs < 0 || f.observedAtMs > now || now - f.observedAtMs >= f.staleAfterMs ||
      (f.resetAtMs !== null && (!Number.isFinite(f.resetAtMs) || f.resetAtMs <= now)));
    const unknown = invalidPolicy || group.some(f => policy(f) === 'row-metadata-only' ||
      (policy(f) === 'administrative-concurrency' && !administrative(f)) ||
      amount(f.remaining) === null || !['available', 'exhausted'].includes(f.state));
    const state = stale ? 'stale' : unknown ? 'unknown'
      : group.some(f => f.state === 'exhausted' || f.remaining === 0) ? 'exhausted' : 'available';
    return { id, providerId: first.providerId, unit: first.unit, scope: first.scope,
      remaining: stale || unknown ? null : Math.min(...group.map(f => amount(f.remaining)!)),
      limit: group.every(f => amount(f.limit) !== null) ? Math.min(...group.map(f => amount(f.limit)!)) : null,
      resetAtMs: first.resetAtMs, observedAtMs: Math.min(...group.map(f => f.observedAtMs)),
      state, modelCount: new Set(group.map(f => f.modelId).filter(Boolean)).size, source: first.source,
      freshnessPolicy: policy(first) };
  };
  const pools = [...groups.values()].map((group, index) => measure(group, `pool-${index + 1}`));
  const providers = new Map<string, BudgetModelFact[]>();
  for (const model of models) {
    const group = providers.get(model.providerId) ?? [];
    group.push(model); providers.set(model.providerId, group);
  }
  return {
    generatedAtMs: now, monthlyEntitlementTokens: null, pools, truncated,
    unpooledObservations: unpooled.map((fact, i) => measure([fact], `observation-${i + 1}`)),
    providers: [...providers.entries()].map(([id, group]) => {
      const estimates = group.map(m => amount(m.monthlyTokenEstimate)).filter((n): n is number => n !== null && n > 0);
      return { id, name: group[0].providerName, healthy: group.every(m => m.healthy),
        modelCount: new Set(group.map(m => m.modelId)).size,
        freeTier: group.some(m => m.freeTier === true) ? 'catalog-listed'
          : group.some(m => m.freeTier === null) ? 'unknown' : 'not-listed',
        monthlyTokenEstimate: estimates.length ? Math.max(...estimates) : null,
        budgetBasis: estimates.length ? 'largest-model-estimate-not-additive' : 'unknown',
        pooling: pools.some(p => p.providerId === id) ? 'explicit-quota-pools' : 'unknown',
        termsRisk: 'unverified' };
    }),
  };
}
