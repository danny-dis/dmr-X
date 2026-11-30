/** Minimal read-only catalog surface, supported by the gateway DB wrapper. */
interface OutputLimitCatalog {
  prepare(sql: string): { get(...params: string[]): unknown };
}

/**
 * Authoritative dispatch-time lookup. Model IDs are exact provider-local IDs;
 * do not strip prefixes, borrow another provider's profile, or use context size.
 * UUID wins over a coincidentally identical provider name. A missing/NULL value
 * is unknown; preserve malformed values so the executor can reject them rather
 * than silently interpreting invalid catalog metadata as a verified limit.
 */
export function createModelOutputLimitResolver(db: OutputLimitCatalog): (providerId: string, modelId: string) => unknown {
  const statement = db.prepare(`
    SELECT mp.max_output_tokens AS maxOutputTokens
    FROM model_profiles mp
    WHERE mp.provider_id = COALESCE(
      (SELECT id FROM providers WHERE id = ?),
      (SELECT id FROM providers WHERE name = ?)
    ) AND mp.model_id = ?
  `);
  return (providerId, modelId) => {
    const row = statement.get(providerId, providerId, modelId) as { maxOutputTokens: unknown } | undefined;
    return row?.maxOutputTokens;
  };
}
