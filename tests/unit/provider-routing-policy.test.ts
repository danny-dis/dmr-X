import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createProviderRoutingPolicy } from '../../services/registry/src/provider-routing-policy.js';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec: (sql: string) => sqlite.exec(sql),
    prepare: (sql: string) => sqlite.prepare(sql),
    close: () => sqlite.close(),
    transaction: (work: () => void) => {
      sqlite.exec('BEGIN');
      try { work(); sqlite.exec('COMMIT'); }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  db.exec(`CREATE TABLE providers (id TEXT PRIMARY KEY); INSERT INTO providers VALUES ('mercury'), ('baseline'), ('unrelated');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT);
    CREATE TABLE admin_audit_log (id TEXT PRIMARY KEY, timestamp TEXT, admin_key_hash TEXT NOT NULL,
      action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT, details TEXT);`);
  let id = 0;
  const deps = { now: () => '2026-10-20T00:00:00.000Z', newId: () => `audit-${++id}` };
  const policy = createProviderRoutingPolicy(db, deps);
  const intent = { providerId: 'mercury', enabled: true, actorHash: '0123456789abcdef', source: 'activate' as const };
  return { db, deps, policy, intent };
}

describe('durable explicit provider routing policy', () => {
  it('keeps baseline allowlist enforced for unrelated providers and default credential rotations', () => {
    const f = fixture();
    try {
      expect(f.policy.isAllowed('mercury', 'inception', ['baseline'])).toBe(false);
      f.policy.set(f.intent);
      expect(f.policy.isAllowed('mercury', 'inception', ['baseline'])).toBe(true);
      expect(f.policy.isAllowed('unrelated', 'other', ['baseline'])).toBe(false);
      expect(f.policy.isAllowed('baseline', 'baseline', ['baseline'])).toBe(true);
      const restarted = createProviderRoutingPolicy(f.db, f.deps);
      expect(restarted.isAllowed('mercury', 'inception', ['baseline'])).toBe(true);
      const audit = f.db.prepare('SELECT * FROM admin_audit_log').get() as { details: string; resource_id: string };
      expect(audit.resource_id).toBe('mercury');
      expect(JSON.parse(audit.details)).toEqual({ enabled: true, source: 'activate' });
    } finally { f.db.close(); }
  });

  it('gives explicit deny precedence over baseline or unrestricted configuration', () => {
    const f = fixture();
    try {
      f.policy.set({ ...f.intent, enabled: false, source: 'apikey' });
      expect(f.policy.isAllowed('mercury', 'inception', ['inception'])).toBe(false);
      expect(f.policy.isAllowed('mercury', 'inception', [])).toBe(false);
      expect(f.policy.isAllowed('unrelated', 'other', [])).toBe(true);
    } finally { f.db.close(); }
  });

  it('fails closed on malformed durable policy, without treating it as allowlist bypass', () => {
    const f = fixture();
    try {
      f.policy.set(f.intent);
      f.db.exec("UPDATE settings SET value = '{broken'");
      expect(f.policy.isAllowed('mercury', 'inception', [])).toBe(false);
      f.db.exec(`UPDATE settings SET value = '{"version":1,"enabled":"false"}'`);
      expect(f.policy.isAllowed('mercury', 'inception', [])).toBe(false);
    } finally { f.db.close(); }
  });

  it('validates explicit intent and known provider before any durable write', () => {
    const f = fixture();
    try {
      for (const bad of [
        { ...f.intent, providerId: 'missing' }, { ...f.intent, enabled: 'true' },
        { ...f.intent, actorHash: '' }, { ...f.intent, source: 'credential-store' },
      ]) {
        expect(() => f.policy.set(bad as typeof f.intent)).toThrow();
      }
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM admin_audit_log').get()).toEqual({ n: 0 });
    } finally { f.db.close(); }
  });

  it('rolls back authorization when durable audit insert fails', () => {
    const f = fixture();
    try {
      f.db.exec(`CREATE TRIGGER block_audit BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'audit blocked'); END;`);
      expect(() => f.policy.set(f.intent)).toThrow('audit blocked');
      expect(f.policy.isAllowed('mercury', 'inception', ['baseline'])).toBe(false);
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
    } finally { f.db.close(); }
  });
});
