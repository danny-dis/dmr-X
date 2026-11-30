import { createHash } from 'node:crypto';
import { calculateQuotaStatus, type KeyQuotaStatus } from './dynamic-limits.js';

type ObservationRow = {
  key_id: string;
  provider_id: string;
  model_id: string | null;
  last_updated: string;
  observation_order?: number;
  requests_limit: number | null;
  requests_remaining: number | null;
  tokens_limit: number | null;
  tokens_remaining: number | null;
  requests_reset_at: string | null;
  tokens_reset_at: string | null;
};

function timestamp(value: string | null): number | undefined {
  if (!value) return undefined;
  const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z' : value;
  const result = Date.parse(utc);
  return Number.isFinite(result) ? result : undefined;
}

/** Legacy storage mixed raw credentials and untagged fingerprints. Never use this heuristic at ingress. */
function historicalFingerprint(key: string): string {
  return /^[a-f0-9]{16}$/.test(key) ? key : fingerprintQuotaKey(key);
}

/** Projects old observations without rewriting/deleting history or returning raw identities. */
export function selectQuotaObservations(
  rows: unknown[],
  options: {
    providerId: string;
    modelId?: string;
    now: number;
    resolveProvider?: (id: string) => string;
  },
): KeyQuotaStatus[] {
  const resolve = options.resolveProvider ?? ((id: string) => id);
  const providerId = resolve(options.providerId);
  const newest = new Map<string, ObservationRow>();
  for (const row of rows as ObservationRow[]) {
    if (resolve(row.provider_id) !== providerId) continue;
    if (row.model_id !== null && row.model_id !== options.modelId) continue;
    const updated = timestamp(row.last_updated);
    if (updated === undefined || updated > options.now || options.now - updated >= 300_000) continue;
    const keyId = historicalFingerprint(row.key_id);
    const scope = JSON.stringify([keyId, row.model_id]);
    const previous = newest.get(scope);
    const previousTime = previous ? timestamp(previous.last_updated)! : -Infinity;
    if (!previous || updated > previousTime ||
        (updated === previousTime && (row.observation_order ?? 0) > (previous.observation_order ?? 0))) {
      newest.set(scope, { ...row, key_id: keyId });
    }
  }
  const statuses = new Map<string, KeyQuotaStatus>();
  for (const row of newest.values()) {
    const status = calculateQuotaStatus({
      keyId: row.key_id, providerId, modelId: options.modelId,
      headers: {
        requestsLimit: row.requests_limit ?? undefined,
        requestsRemaining: row.requests_remaining ?? undefined,
        tokensLimit: row.tokens_limit ?? undefined,
        tokensRemaining: row.tokens_remaining ?? undefined,
        requestsResetMs: timestamp(row.requests_reset_at),
        tokensResetMs: timestamp(row.tokens_reset_at),
      },
    });
    const previous = statuses.get(row.key_id);
    if (!previous) statuses.set(row.key_id, status);
    else {
      // A provider-wide exhausted scope still constrains a model-specific healthy scope.
      const prefer = status.isExhausted && !previous.isExhausted ||
        status.isExhausted === previous.isExhausted && status.percentRemaining < previous.percentRemaining;
      const selected = prefer ? status : previous;
      statuses.set(row.key_id, {
        ...selected,
        resetAtMs: Math.max(status.resetAtMs ?? 0, previous.resetAtMs ?? 0) || null,
      });
    }
  }
  return [...statuses.values()];
}

export type QuotaKeyFormat = 'credential' | 'fingerprint';

export function findQuotaObservationId(
  db: { prepare(sql: string): { get(...params: (string | null)[]): unknown } },
  providerId: string,
  keyId: string,
  modelId?: string,
): string {
  const existing = db.prepare(`
    SELECT id FROM provider_key_rate_limits
    WHERE provider_id = ? AND key_id = ? AND model_id IS ?
    ORDER BY julianday(last_updated) DESC, rowid DESC LIMIT 1
  `).get(providerId, keyId, modelId ?? null) as { id: string } | undefined;
  return existing?.id ?? quotaObservationId(providerId, keyId, modelId);
}

export function quotaObservationId(providerId: string, keyId: string, modelId?: string): string {
  return createHash('sha256').update(JSON.stringify([providerId, keyId, modelId ?? null])).digest('hex');
}

/** Matches KeyRotationService.hashKey. Format must be explicit at ingress. */
export function fingerprintQuotaKey(key: string, format: QuotaKeyFormat = 'credential'): string {
  if (format === 'fingerprint') {
    if (!/^[a-f0-9]{16}$/.test(key)) throw new Error('Invalid quota key fingerprint');
    return key;
  }
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}
