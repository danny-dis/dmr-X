/**
 * Rate Limit Tracker for DMR-X
 *
 * Tracks real-time rate limit state from provider responses.
 * Integrates with the base adapter to extract headers after each request.
 */

import { getDb } from '@dmr-x/db';
import { createLogger } from '@dmr-x/utils';
import crypto from 'node:crypto';
import { fingerprintQuotaKey, findQuotaObservationId, selectQuotaObservations, type QuotaKeyFormat } from './quota-observation-state.js';
import { parseRateLimitHeaders, type RateLimitHeaders, type KeyQuotaStatus } from './dynamic-limits.js';

// Re-export KeyQuotaStatus for consumers
export type { KeyQuotaStatus } from './dynamic-limits.js';

const logger = createLogger('quota:rate-limit-tracker');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TrackRateLimitParams {
  keyId: string;
  keyIdFormat?: QuotaKeyFormat;
  providerId: string;
  modelId?: string;
  response: Response;
  tokenUsage?: {
    promptTokens?: number;
    completionTokens?: number;
  };
}

export interface GetQuotaStatusParams {
  keyId: string;
  keyIdFormat?: QuotaKeyFormat;
  providerId: string;
  modelId?: string;
}

// ---------------------------------------------------------------------------
// Rate Limit Tracker
// ---------------------------------------------------------------------------

export class RateLimitTracker {
  constructor(private readonly options: { providerAliases?: Readonly<Record<string, string>> } = {}) {}

  private canonicalProvider(providerId: string): string {
    return this.options.providerAliases?.[providerId] ?? providerId;
  }

  /**
   * Track rate limit headers from a successful response
   */
  trackResponse(params: TrackRateLimitParams): KeyQuotaStatus | null {
    const { keyId: inputKeyId, keyIdFormat, providerId: inputProviderId, modelId, response, tokenUsage } = params;
    const keyId = fingerprintQuotaKey(inputKeyId, keyIdFormat);
    const providerId = this.canonicalProvider(inputProviderId);

    try {
      if (tokenUsage) {
        this.recordTokenUsage({
          keyId, keyIdFormat: 'fingerprint', providerId, modelId,
          promptTokens: tokenUsage.promptTokens ?? 0,
          completionTokens: tokenUsage.completionTokens ?? 0,
        });
      }
      // Parse headers
      const headers = parseRateLimitHeaders(response.headers, providerId);
      
      // Check if we got any rate limit data
      if (headers.requestsLimit === undefined && headers.tokensLimit === undefined &&
          headers.requestsRemaining === undefined && headers.tokensRemaining === undefined) {
        return null;
      }

      // Store in database
      this.updateKeyUsage({
        keyId,
        providerId,
        modelId,
        headers,
      });

      const status = this.getQuotaStatus({ keyId, keyIdFormat: 'fingerprint', providerId, modelId });
      if (!status) return null;

      // Log significant changes
      if (status.percentRemaining < 10) {
        logger.warn({
          keyId: keyId.slice(0, 8) + '...',
          providerId,
          modelId,
          percentRemaining: status.percentRemaining,
          requestsRemaining: status.requestsRemaining,
          tokensRemaining: status.tokensRemaining,
        }, 'Rate limit nearly exhausted');
      }

      return status;
    } catch {
      logger.debug({ providerId }, 'Failed to track rate limit headers');
      return null;
    }
  }

  /**
   * Get current quota status for a key
   */
  getQuotaStatus(params: GetQuotaStatusParams): KeyQuotaStatus | null {
    const keyId = fingerprintQuotaKey(params.keyId, params.keyIdFormat);
    return this.getKeysWithQuota(params.providerId, params.modelId)
      .find(status => status.keyId === keyId) ?? null;
  }

  /**
   * Get all keys with remaining quota for a provider (for smart rotation)
   */
  getKeysWithQuota(providerId: string, modelId?: string): KeyQuotaStatus[] {
    const canonical = this.canonicalProvider(providerId);
    const aliases = Object.keys(this.options.providerAliases ?? {})
      .filter(alias => this.canonicalProvider(alias) === canonical);
    const scope = [...new Set([canonical, ...aliases])];
    const rows = getDb().prepare(`
      SELECT rowid AS observation_order, * FROM provider_key_rate_limits
      WHERE provider_id IN (${scope.map(() => '?').join(',')})
        AND (model_id = ? OR model_id IS NULL)
        AND julianday(last_updated) > julianday('now', '-5 minutes')
    `).all(...scope, modelId ?? null);
    return selectQuotaObservations(rows, {
      providerId: canonical, modelId, now: Date.now(),
      resolveProvider: id => this.canonicalProvider(id),
    });
  }

  /**
   * Record a token usage (for tracking daily aggregates)
   */
  recordTokenUsage(params: {
    keyId: string;
    keyIdFormat?: QuotaKeyFormat;
    providerId: string;
    modelId?: string;
    promptTokens: number;
    completionTokens: number;
  }): void {
    const db = getDb();
    const { keyId: inputKeyId, keyIdFormat, providerId: inputProviderId, modelId, promptTokens, completionTokens } = params;
    const keyId = fingerprintQuotaKey(inputKeyId, keyIdFormat);
    const providerId = this.canonicalProvider(inputProviderId);
    const totalTokens = promptTokens + completionTokens;

    // Update daily aggregates
    db.prepare(`
      INSERT INTO provider_key_rate_limits (id, key_id, provider_id, model_id, requests_today, tokens_today, last_updated, last_request_at)
      VALUES (?, ?, ?, ?, 1, ?, '1970-01-01T00:00:00.000Z', datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        requests_today = CASE WHEN date(last_request_at) = date('now') THEN COALESCE(requests_today, 0) ELSE 0 END + 1,
        tokens_today = CASE WHEN date(last_request_at) = date('now') THEN COALESCE(tokens_today, 0) ELSE 0 END + ?,
        last_request_at = datetime('now')
    `).run(findQuotaObservationId(db, providerId, keyId, modelId), keyId, providerId, modelId ?? null, totalTokens, totalTokens);
  }

  /**
   * Reset daily aggregates (called at midnight)
   */
  resetDailyAggregates(): void {
    const db = getDb();
    db.prepare(`
      UPDATE provider_key_rate_limits
      SET requests_today = 0, tokens_today = 0
      WHERE date(last_request_at) < date('now') OR date(last_request_at) IS NULL
    `).run();
  }

  /**
   * Learn a new limit from error messages
   */
  learnLimitFromError(params: {
    keyId: string;
    keyIdFormat?: QuotaKeyFormat;
    providerId: string;
    modelId?: string;
    limit: number;
    axis: 'rpm' | 'tpm' | 'rpd' | 'tpd';
  }): void {
    const db = getDb();
    const { keyId: inputKeyId, keyIdFormat, providerId: inputProviderId, modelId, limit, axis } = params;
    const keyId = fingerprintQuotaKey(inputKeyId, keyIdFormat);
    const providerId = this.canonicalProvider(inputProviderId);

    // Only lower limits, never raise them
    const column = `learned_${axis}`;
    
    // Check current learned limit
    const current = db.prepare(`
      SELECT ${column} FROM provider_key_rate_limits
      WHERE key_id = ? AND provider_id = ? AND (model_id = ? OR (model_id IS NULL AND ? IS NULL))
    `).get(keyId, providerId, modelId ?? null, modelId ?? null) as any;

    if (current && current[column] !== null && current[column] <= limit) {
      // Current limit is already lower or equal, don't update
      return;
    }

    // Update learned limit
    db.prepare(`
      INSERT INTO provider_key_rate_limits (id, key_id, provider_id, model_id, ${column}, last_updated)
      VALUES (?, ?, ?, ?, ?, '1970-01-01T00:00:00.000Z')
      ON CONFLICT(id) DO UPDATE SET
        ${column} = ?
    `).run(findQuotaObservationId(db, providerId, keyId, modelId), keyId, providerId, modelId ?? null, limit, limit);

    // Log discovery
    db.prepare(`
      INSERT INTO rate_limit_discovery_log (id, key_id, provider_id, model_id, discovery_method, new_limit, limit_type)
      VALUES (?, ?, ?, ?, 'error_message', ?, ?)
    `).run(crypto.randomUUID(), keyId, providerId, modelId || null, limit, axis);

    logger.info({
      keyId: keyId.slice(0, 8) + '...',
      providerId,
      modelId,
      axis,
      limit,
    }, 'Learned new rate limit from error');
  }

  // -------------------------------------------------------------------------
  // Private Helpers
  // -------------------------------------------------------------------------

  private updateKeyUsage(params: {
    keyId: string;
    providerId: string;
    modelId?: string;
    headers: RateLimitHeaders;
  }): void {
    const db = getDb();
    const { keyId, providerId, modelId, headers } = params;

    const requestsLimit = headers.requestsLimit ?? null;
    const requestsRemaining = headers.requestsRemaining ?? null;
    const tokensLimit = headers.tokensLimit ?? null;
    const tokensRemaining = headers.tokensRemaining ?? null;
    const resetAt = headers.requestsResetMs !== undefined
      ? new Date(headers.requestsResetMs).toISOString() : null;
    const tokensResetAt = headers.tokensResetMs !== undefined
      ? new Date(headers.tokensResetMs).toISOString() : null;

    // Persist freshness in the same clock domain used by quota selection.
    // SQLite VFS time can be ahead of Date.now(), making a fresh row look future-dated.
    const observedAt = new Date(Date.now()).toISOString();

    // Upsert the rate limit state
    db.prepare(`
      INSERT INTO provider_key_rate_limits 
        (id, key_id, provider_id, model_id, requests_limit, requests_remaining, requests_reset_at,
         tokens_limit, tokens_remaining, tokens_reset_at, last_updated, last_request_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        requests_limit = COALESCE(?, requests_limit),
        requests_remaining = COALESCE(?, requests_remaining),
        requests_reset_at = COALESCE(?, requests_reset_at),
        tokens_limit = COALESCE(?, tokens_limit),
        tokens_remaining = COALESCE(?, tokens_remaining),
        tokens_reset_at = COALESCE(?, tokens_reset_at),
        requests_today = CASE WHEN date(last_request_at) = date('now') THEN COALESCE(requests_today, 0) ELSE 0 END,
        tokens_today = CASE WHEN date(last_request_at) = date('now') THEN COALESCE(tokens_today, 0) ELSE 0 END,
        last_updated = ?,
        last_request_at = datetime('now')
    `).run(
      findQuotaObservationId(db, providerId, keyId, modelId), keyId, providerId, modelId ?? null,
      requestsLimit, requestsRemaining, resetAt,
      tokensLimit, tokensRemaining, tokensResetAt, observedAt,
      requestsLimit, requestsRemaining, resetAt,
      tokensLimit, tokensRemaining, tokensResetAt, observedAt
    );


  }

  private calculatePercentRemaining(row: any): number {
    let percent = 100;
    
    if (row.requests_limit !== null && row.requests_remaining !== null) {
      percent = Math.min(percent, (row.requests_remaining / row.requests_limit) * 100);
    }
    if (row.tokens_limit !== null && row.tokens_remaining !== null) {
      percent = Math.min(percent, (row.tokens_remaining / row.tokens_limit) * 100);
    }
    
    return Math.max(0, Math.min(100, percent));
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let instance: RateLimitTracker | null = null;

export function getRateLimitTracker(): RateLimitTracker {
  if (!instance) {
    instance = new RateLimitTracker();
  }
  return instance;
}
