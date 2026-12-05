import { beforeEach, expect, test, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
let db = new Database(':memory:');
mock.module('@dmr-x/db', () => ({ getDb: () => db }));
const sharing = await import('../../services/agent-runtime/src/session-sharing.ts');
db.exec(`CREATE TABLE tenants (id TEXT PRIMARY KEY);
CREATE TABLE agent_instances (id TEXT PRIMARY KEY, tenant_id TEXT);
CREATE TABLE agent_sessions (id TEXT PRIMARY KEY,tenant_id TEXT,agent_instance_id TEXT,state TEXT,status TEXT,created_at TEXT,updated_at TEXT,expires_at TEXT);`);
function createSession(id='conversation') {
 db.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id,'owner','agent',JSON.stringify({messages:[{role:'user',content:'private'}]}),'completed','same-timestamp','same-timestamp',null);
}
beforeEach(() => {
 db.exec('DELETE FROM agent_sessions; DELETE FROM agent_instances; DELETE FROM tenants;');
 try { db.exec('DELETE FROM agent_session_shares;'); } catch { /* The first test creates the sharing table lazily. */ }
 for (const id of ['owner','reader','outsider']) db.prepare('INSERT INTO tenants VALUES (?)').run(id);
 db.prepare('INSERT INTO agent_instances VALUES (?,?)').run('agent','owner');
 createSession();
});
function grant() { return sharing.createSessionShare({ownerTenantId:'owner',agentInstanceId:'agent',conversationId:'conversation',recipientTenantId:'reader'}); }
test('valid grant gives the named reader a text-only read', () => {
 expect(grant()).not.toBeNull();expect(sharing.getSharedSession('reader','conversation')?.messages).toEqual([{role:'user',content:'private'}]);expect(sharing.getSharedSession('outsider','conversation')).toBeNull();
});
test('deletion and same-timestamp ID reuse cannot inherit grants', () => {
 grant();db.prepare('DELETE FROM agent_sessions WHERE id=?').run('conversation');createSession();expect(sharing.getSharedSession('reader','conversation')).toBeNull();
});
test('owner reassignment and restoration cannot resurrect grants', () => {
 grant();db.prepare('UPDATE agent_sessions SET tenant_id=? WHERE id=?').run('outsider','conversation');db.prepare('UPDATE agent_sessions SET tenant_id=? WHERE id=?').run('owner','conversation');expect(sharing.getSharedSession('reader','conversation')).toBeNull();
});
test('instance reassignment and restoration cannot resurrect grants', () => {
 grant();db.prepare('UPDATE agent_sessions SET agent_instance_id=? WHERE id=?').run('other','conversation');db.prepare('UPDATE agent_sessions SET agent_instance_id=? WHERE id=?').run('agent','conversation');expect(sharing.getSharedSession('reader','conversation')).toBeNull();
});
test('instance ownership reassignment and restoration cannot resurrect a grant', () => {
 grant(); db.prepare('UPDATE agent_instances SET tenant_id=? WHERE id=?').run('outsider','agent');
 expect(sharing.getSharedSession('reader','conversation')).toBeNull();
 db.prepare('UPDATE agent_instances SET tenant_id=? WHERE id=?').run('owner','agent');
 expect(sharing.getSharedSession('reader','conversation')).toBeNull();
});
test('revoke removes recipient access without deleting conversation', () => {
 grant();expect(sharing.revokeSessionShare({ownerTenantId:'owner',agentInstanceId:'agent',conversationId:'conversation',recipientTenantId:'reader'})).toBe(true);expect(sharing.getSharedSession('reader','conversation')).toBeNull();expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get('conversation')).not.toBeNull();
});

test('durable grant survives a database reopen but not subsequent ID reuse', () => {
 grant();const image=db.serialize();db.close();db=Database.deserialize(image);
 expect(sharing.getSharedSession('reader','conversation')).not.toBeNull();
 db.prepare('DELETE FROM agent_sessions WHERE id=?').run('conversation');createSession();
 expect(sharing.getSharedSession('reader','conversation')).toBeNull();
});
test('legacy grants without a generation fail closed without deleting customer sessions', () => {
 grant();db.exec('DROP TABLE agent_session_shares; CREATE TABLE agent_session_shares (conversation_id TEXT,owner_tenant_id TEXT,agent_instance_id TEXT,recipient_tenant_id TEXT,expires_at TEXT,created_at TEXT, PRIMARY KEY(conversation_id,recipient_tenant_id));');
 db.prepare('INSERT INTO agent_session_shares VALUES (?,?,?,?,?,?)').run('conversation','owner','agent','reader',new Date(Date.now()+60000).toISOString(),new Date().toISOString());
 expect(sharing.getSharedSession('reader','conversation')).toBeNull();
 expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get('conversation')).not.toBeNull();
 expect(grant()).not.toBeNull();expect(sharing.getSharedSession('reader','conversation')).not.toBeNull();
});
