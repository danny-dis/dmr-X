import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';

let db: Database;
mock.module('@dmr-x/db', () => ({ getDb: () => db }));
mock.module('@dmr-x/utils', () => ({ logger: { warn() {} } }));

const { AgentSessionStore } = await import('../../services/agent-runtime/src/agent-session.store.ts');
const store = new AgentSessionStore();
const validState = { id: 'conversation', messages: [], status: 'in_progress', createdAt: 1, updatedAt: 1 };

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_sessions (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, agent_instance_id TEXT NOT NULL,
      agent_definition_id TEXT, state TEXT NOT NULL, status TEXT NOT NULL,
      status_reason TEXT, last_turn INTEGER, loaded_skills TEXT, metadata TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT
    );
    CREATE TABLE session_steps (conversation_id TEXT NOT NULL, detail TEXT NOT NULL);
  `);
});

afterEach(() => db.close());

function seed(state: string, expiresAt: string | null = null, loadedSkills = '[]') {
  db.prepare(`INSERT INTO agent_sessions
    (id, tenant_id, agent_instance_id, agent_definition_id, state, status, last_turn,
     loaded_skills, created_at, updated_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('conversation', 'owner', 'instance', 'definition', state, 'in_progress', 0,
      loadedSkills, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', expiresAt);
  db.prepare('INSERT INTO session_steps VALUES (?, ?)').run('conversation', 'step-one');
  db.prepare('INSERT INTO session_steps VALUES (?, ?)').run('conversation', 'step-two');
}

function snapshot() {
  return {
    session: db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get('conversation'),
    steps: db.prepare('SELECT * FROM session_steps WHERE conversation_id = ? ORDER BY detail').all('conversation'),
  };
}

describe('durable agent session corruption', () => {
  test('repeated corrupt reads fail explicitly and preserve the session and every step', () => {
    seed('{invalid synthetic state');
    const before = snapshot();
    for (let i = 0; i < 2; i++) {
      expect(() => store.get('owner', 'conversation')).toThrow('Corrupt agent session state');
      expect(snapshot()).toEqual(before);
    }
  });

  test('a load-or-create caller cannot mistake corruption for an absent session', () => {
    seed('{invalid synthetic state');
    const before = snapshot();
    let created = false;
    const loadOrCreate = () => {
      const existing = store.get('owner', 'conversation');
      if (!existing) {
        created = true;
        store.upsert({ tenantId: 'owner', conversationId: 'conversation', instanceId: 'instance',
          agentDefinitionId: 'definition', state: validState as any });
      }
    };
    expect(loadOrCreate).toThrow('Corrupt agent session state');
    expect(created).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  test('the corruption error does not include raw state or conversation identifiers', () => {
    seed('{invalid synthetic state');
    try {
      store.get('owner', 'conversation');
      throw new Error('Expected corruption error');
    } catch (error) {
      expect((error as Error).message).toBe('Corrupt agent session state');
    }
  });

  test('a foreign tenant cannot observe corruption or change records', () => {
    seed('{invalid synthetic state');
    const before = snapshot();
    expect(store.get('other', 'conversation')).toBeNull();
    expect(snapshot()).toEqual(before);
  });

  test('valid state is loaded unchanged', () => {
    seed(JSON.stringify(validState));
    expect(store.get('owner', 'conversation')?.state).toEqual(validState);
    expect(snapshot().steps).toHaveLength(2);
  });

  test('expired session reads retain existing deletion behavior', () => {
    seed(JSON.stringify(validState), '2000-01-01T00:00:00.000Z');
    expect(store.get('owner', 'conversation')).toBeNull();
    expect(snapshot()).toEqual({ session: null, steps: [] });
  });

  test('explicit deletion still removes a valid session and its steps', () => {
    seed(JSON.stringify(validState));
    store.delete('conversation');
    expect(snapshot()).toEqual({ session: null, steps: [] });
  });

  test('invalid loaded skills fail rather than deleting or treating the session as absent', () => {
    seed(JSON.stringify(validState), null, '{invalid synthetic skills');
    const before = snapshot();
    expect(() => store.get('owner', 'conversation')).toThrow();
    expect(snapshot()).toEqual(before);
  });
});
