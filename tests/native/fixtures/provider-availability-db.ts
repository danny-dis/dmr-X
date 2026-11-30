import { Database } from 'bun:sqlite';

export function makeProviderDatabase() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT, is_healthy INTEGER DEFAULT 1,
      auth_method TEXT DEFAULT 'api_key'
    );
    CREATE TABLE provider_keys (id TEXT PRIMARY KEY, provider_id TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE model_classifications (
      provider_id TEXT, model_id TEXT, pricingTier TEXT,
      PRIMARY KEY (provider_id, model_id)
    );
    CREATE TABLE model_profiles (
      id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, modality TEXT DEFAULT 'llm',
      is_active INTEGER DEFAULT 1, operator_disabled INTEGER DEFAULT 0,
      intelligence_layer TEXT, capability_tier TEXT DEFAULT 'balanced',
      quality_score REAL DEFAULT 0.5, elo_rating REAL, avg_latency_ms REAL,
      input_cost_per_1k REAL, output_cost_per_1k REAL, cost_per_image REAL,
      supports_streaming INTEGER DEFAULT 1, supports_vision INTEGER DEFAULT 0,
      supports_tool_use INTEGER DEFAULT 1, supports_json_mode INTEGER DEFAULT 0,
      supports_function_call INTEGER DEFAULT 0, supports_reasoning INTEGER DEFAULT 0,
      max_output_tokens INTEGER DEFAULT 131072, context_window INTEGER DEFAULT 1000000,
      rate_limit_rpm INTEGER, rate_limit_rpd INTEGER, rate_limit_tpm INTEGER, rate_limit_tpd INTEGER,
      monthly_token_budget INTEGER, intelligence_rank INTEGER, speed_rank INTEGER,
      subscription_only INTEGER DEFAULT 0, architecture TEXT, task_categories TEXT,
      context_tier TEXT, deployment TEXT, reasoning_mode TEXT, safety_tier TEXT, agentic_level TEXT
    );
  `);
  return db;
}

export function seedProviderModel(
  db: Database,
  options: { name?: string; model?: string; tier?: string; disabled?: boolean } = {},
) {
  const name = options.name ?? 'inception';
  const provider = `${name}-test-provider`;
  const model = options.model ?? 'mercury-3';
  db.query('INSERT OR IGNORE INTO providers(id, name) VALUES (?, ?)').run(provider, name);
  db.query('INSERT OR IGNORE INTO provider_keys(id, provider_id) VALUES (?, ?)').run(`${provider}-key`, provider);
  db.query(`INSERT INTO model_profiles(id, provider_id, model_id, operator_disabled,
    input_cost_per_1k, output_cost_per_1k) VALUES (?, ?, ?, ?, ?, ?)`).run(
    `${provider}-${model}`, provider, model, options.disabled ? 1 : 0, null, null,
  );
  if (options.tier) {
    db.query('INSERT INTO model_classifications(provider_id, model_id, pricingTier) VALUES (?, ?, ?)')
      .run(provider, model, options.tier);
  }
  return { provider, model };
}
