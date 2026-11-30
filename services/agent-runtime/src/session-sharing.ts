import { getDb } from '@dmr-x/db';

const MAX_ID_LENGTH = 200;
const MAX_GRANT_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_GRANT_MS = 7 * 24 * 60 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export interface SharedSessionMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface SharedSessionView {
  id: string;
  agentInstanceId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  messages: SharedSessionMessage[];
}

export interface SessionShareGrant {
  recipientTenantId: string;
  expiresAt: string;
  createdAt: string;
}

function ensureSharingTable(): void {
  // This feature is intentionally additive: the runtime session schema is not
  // modified. CREATE IF NOT EXISTS lets this service work with existing DBs.
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS agent_session_shares (
      conversation_id TEXT NOT NULL,
      owner_tenant_id TEXT NOT NULL,
      agent_instance_id TEXT NOT NULL,
      recipient_tenant_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, recipient_tenant_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_session_shares_recipient
      ON agent_session_shares(recipient_tenant_id, expires_at);
  `);
}

export function isValidSessionShareId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && ID_PATTERN.test(value);
}

function sessionForOwner(tenantId: string, instanceId: string, conversationId: string): any | null {
  if (![tenantId, instanceId, conversationId].every(isValidSessionShareId)) return null;
  const row = getDb().prepare(`
    SELECT s.id, s.tenant_id, s.agent_instance_id, s.state, s.status,
           s.created_at, s.updated_at, s.expires_at, i.tenant_id AS instance_tenant_id
    FROM agent_sessions s
    JOIN agent_instances i ON i.id = s.agent_instance_id
    WHERE s.id = ? AND s.tenant_id = ? AND s.agent_instance_id = ?
      AND i.tenant_id = ?
  `).get(conversationId, tenantId, instanceId, tenantId) as any;
  if (!row || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) return null;
  return row;
}

function resolveExpiry(expiresAt?: unknown): string | null {
  const now = Date.now();
  const ms = expiresAt === undefined
    ? now + DEFAULT_GRANT_MS
    : typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(ms) || ms <= now || ms > now + MAX_GRANT_MS) return null;
  return new Date(ms).toISOString();
}

export function createSessionShare(input: {
  ownerTenantId: string;
  agentInstanceId: string;
  conversationId: string;
  recipientTenantId: string;
  expiresAt?: unknown;
}): SessionShareGrant | null {
  if (!isValidSessionShareId(input.recipientTenantId) || input.recipientTenantId === input.ownerTenantId) return null;
  const session = sessionForOwner(input.ownerTenantId, input.agentInstanceId, input.conversationId);
  if (!session) return null;
  const recipient = getDb().prepare('SELECT id FROM tenants WHERE id = ?').get(input.recipientTenantId);
  const expiresAt = resolveExpiry(input.expiresAt);
  if (!recipient || !expiresAt) return null;
  ensureSharingTable();
  const createdAt = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO agent_session_shares
      (conversation_id, owner_tenant_id, agent_instance_id, recipient_tenant_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id, recipient_tenant_id) DO UPDATE SET
      owner_tenant_id = excluded.owner_tenant_id,
      agent_instance_id = excluded.agent_instance_id,
      expires_at = excluded.expires_at,
      created_at = excluded.created_at
  `).run(input.conversationId, input.ownerTenantId, input.agentInstanceId, input.recipientTenantId, expiresAt, createdAt);
  return { recipientTenantId: input.recipientTenantId, expiresAt, createdAt };
}

export function listSessionShares(input: {
  ownerTenantId: string;
  agentInstanceId: string;
  conversationId: string;
}): SessionShareGrant[] | null {
  if (!sessionForOwner(input.ownerTenantId, input.agentInstanceId, input.conversationId)) return null;
  ensureSharingTable();
  const rows = getDb().prepare(`
    SELECT recipient_tenant_id, expires_at, created_at
    FROM agent_session_shares
    WHERE conversation_id = ? AND owner_tenant_id = ? AND agent_instance_id = ? AND expires_at > ?
    ORDER BY recipient_tenant_id
  `).all(input.conversationId, input.ownerTenantId, input.agentInstanceId, new Date().toISOString()) as any[];
  return rows.map((row) => ({
    recipientTenantId: String(row.recipient_tenant_id),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
  }));
}

export function revokeSessionShare(input: {
  ownerTenantId: string;
  agentInstanceId: string;
  conversationId: string;
  recipientTenantId: string;
}): boolean | null {
  if (!sessionForOwner(input.ownerTenantId, input.agentInstanceId, input.conversationId)) return null;
  if (!isValidSessionShareId(input.recipientTenantId)) return null;
  ensureSharingTable();
  getDb().prepare(`
    DELETE FROM agent_session_shares
    WHERE conversation_id = ? AND owner_tenant_id = ? AND agent_instance_id = ? AND recipient_tenant_id = ?
  `).run(input.conversationId, input.ownerTenantId, input.agentInstanceId, input.recipientTenantId);
  return true;
}

function textOnlyContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  return content
    .filter((part): part is { type: 'text'; text: string } =>
      !!part && typeof part === 'object' && (part as any).type === 'text' && typeof (part as any).text === 'string')
    .map((part) => part.text)
    .join('');
}

export function getSharedSession(recipientTenantId: string, conversationId: string): SharedSessionView | null {
  if (!isValidSessionShareId(recipientTenantId) || !isValidSessionShareId(conversationId)) return null;
  ensureSharingTable();
  const row = getDb().prepare(`
    SELECT s.id, s.agent_instance_id, s.tenant_id, s.state, s.status,
           s.created_at, s.updated_at, s.expires_at AS session_expires_at,
           g.owner_tenant_id, g.agent_instance_id AS granted_instance_id, g.expires_at AS grant_expires_at
    FROM agent_session_shares g
    JOIN agent_sessions s ON s.id = g.conversation_id
    JOIN agent_instances i ON i.id = s.agent_instance_id
    WHERE g.conversation_id = ? AND g.recipient_tenant_id = ?
      AND g.expires_at > ? AND g.owner_tenant_id = s.tenant_id
      AND g.agent_instance_id = s.agent_instance_id AND i.tenant_id = s.tenant_id
      AND (s.expires_at IS NULL OR s.expires_at > ?)
  `).get(conversationId, recipientTenantId, new Date().toISOString(), new Date().toISOString()) as any;
  if (!row) return null;

  let state: any;
  try {
    state = JSON.parse(String(row.state));
  } catch {
    return null;
  }
  const messages: SharedSessionMessage[] = [];
  if (Array.isArray(state?.messages)) {
    for (const message of state.messages) {
      if (
        !message ||
        (message.role !== 'user' && message.role !== 'assistant') ||
        message.tool_calls !== undefined ||
        message.function_call !== undefined
      ) continue;
      const content = textOnlyContent(message.content);
      if (content !== null) messages.push({ role: message.role, content });
    }
  }
  return {
    id: String(row.id),
    agentInstanceId: String(row.agent_instance_id),
    status: String(row.status),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    messages,
  };
}
