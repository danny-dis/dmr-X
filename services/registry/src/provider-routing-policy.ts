export interface RoutingPolicyDatabase {
  prepare(sql: string): {
    get(...params: string[]): unknown;
    run(...params: string[]): unknown;
  };
  transaction(work: () => void): void;
}

export interface ProviderRoutingIntent {
  providerId: string;
  enabled: boolean;
  actorHash: string;
  source: 'activate' | 'apikey';
}

interface RoutingDecision {
  version: 1;
  providerId: string;
  enabled: boolean;
  actorHash: string;
  source: ProviderRoutingIntent['source'];
  updatedAt: string;
}

const settingKey = (providerId: string) => `provider_routing_policy:v1:${providerId}`;

function validIntent(value: ProviderRoutingIntent): boolean {
  return typeof value.providerId === 'string' && value.providerId.length > 0
    && typeof value.enabled === 'boolean'
    && typeof value.actorHash === 'string' && /^[a-f0-9]{16,64}$/.test(value.actorHash)
    && (value.source === 'activate' || value.source === 'apikey');
}

export function createProviderRoutingPolicy(
  db: RoutingPolicyDatabase,
  deps: { now(): string; newId(): string },
) {
  return {
    isAllowed(providerId: string, providerName: string, baseline: readonly string[]): boolean {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(settingKey(providerId)) as
        { value: string } | undefined;
      if (!row) return baseline.length === 0 || baseline.includes(providerName);
      try {
        const decision = JSON.parse(row.value) as RoutingDecision;
        if (!decision || decision.version !== 1 || decision.providerId !== providerId
          || !validIntent(decision) || typeof decision.updatedAt !== 'string') return false;
        return decision.enabled;
      } catch {
        // Corrupt or unrecognized persisted policy cannot widen authorization.
        return false;
      }
    },

    set(intent: ProviderRoutingIntent): void {
      if (!intent || !validIntent(intent)) throw new Error('Invalid explicit provider routing intent');
      db.transaction(() => {
        if (!db.prepare('SELECT id FROM providers WHERE id = ?').get(intent.providerId)) {
          throw new Error('Unknown provider for routing policy');
        }
        const updatedAt = deps.now();
        const decision: RoutingDecision = {
          version: 1, providerId: intent.providerId, enabled: intent.enabled,
          actorHash: intent.actorHash, source: intent.source, updatedAt,
        };
        db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(settingKey(intent.providerId), JSON.stringify(decision), updatedAt);
        db.prepare(`INSERT INTO admin_audit_log
          (id, timestamp, admin_key_hash, action, resource_type, resource_id, details)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(deps.newId(), updatedAt, intent.actorHash, 'provider.routing_policy', 'provider',
            intent.providerId, JSON.stringify({ enabled: intent.enabled, source: intent.source }));
      });
    },
  };
}
