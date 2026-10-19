/**
 * DMR-X Claude Code settings writer.
 *
 * Writes the real, documented Claude Code `settings.json` `env` keys only:
 *
 *  - `ANTHROPIC_BASE_URL`  — DMR-X gateway ROOT. Claude Code's SDK appends
 *    `/v1/messages` itself, so a trailing `/v1` is stripped (and only that).
 *  - `ANTHROPIC_API_KEY`   — the DMR-X **gateway client** key. Never an
 *    upstream provider key; never logged or echoed by this module.
 *  - `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_OPUS_MODEL` /
 *    `ANTHROPIC_DEFAULT_SONNET_MODEL` / `ANTHROPIC_DEFAULT_HAIKU_MODEL`
 *    — gateway meta-alias defaults (`auto-coding`, `auto-agentic`).
 *
 * Guarantees:
 *  - Unrelated top-level keys and unrelated `env` entries are preserved.
 *  - Existing files are backed up before any change.
 *  - Malformed JSON (or a non-object `env`) fails WITHOUT writing.
 *  - No undocumented `projectSettings.<provider>` entries are created.
 *  - No output: this module never prints values, so keys cannot leak.
 */

import { existsSync, readFileSync } from 'node:fs';
import { persistClaudeSettings } from './client-claude-receipt';

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export interface ClaudeSettingsInput {
  /** Absolute path of `settings.json`. Tests pass a temp path; the CLI passes `~/.claude/settings.json`. */
  settingsPath: string;
  /** Gateway base URL (root or root + `/v1`). */
  baseUrl: string;
  /** Gateway client key. Without it, credentials are reused only for the unchanged endpoint. */
  apiKey?: string;
  /** Overrides for the gateway meta-alias defaults (defaults shown in the consts below). */
  model?: string;
  opusModel?: string;
  sonnetModel?: string;
  haikuModel?: string;
}

export interface ClaudeSettingsResult {
  /** The settings file that was written. */
  file: string;
  /** Path of the pre-write backup; only set when the file already existed. */
  backup?: string;
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                    */
/* -------------------------------------------------------------------------- */

/** Default model for Claude Code's main slot — gateway meta alias. */
export const DEFAULT_CLAUDE_MODEL = 'auto-coding';
/** Opus role → agentic meta alias (heavier multi-step routing). */
export const DEFAULT_CLAUDE_OPUS_MODEL = 'auto-agentic';
/** Sonnet role → coding meta alias. */
export const DEFAULT_CLAUDE_SONNET_MODEL = 'auto-coding';
/** Haiku role → coding meta alias. */
export const DEFAULT_CLAUDE_HAIKU_MODEL = 'auto-coding';

/* -------------------------------------------------------------------------- */
/* URL normalization                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Reduce a gateway base URL to its root so Claude Code can append
 * `/v1/messages`. Strips ONLY a trailing `/v1` (with optional trailing
 * slash); every other path segment and suffix (e.g. `/v1beta`) is kept.
 */
export function anthropicBaseRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  const match = trimmed.match(/^(.*?)\/v1\/?$/);
  if (match && match[1]) return match[1];
  return trimmed;
}

/* -------------------------------------------------------------------------- */
/* Writer                                                                      */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merge DMR-X keys into a Claude Code settings file.
 *
 * Read + validation happen before any filesystem mutation: malformed JSON or
 * a non-object `env` throws without writing and without creating a backup.
 */
export function writeClaudeSettings(input: ClaudeSettingsInput): ClaudeSettingsResult {
  const { settingsPath } = input;

  const baseUrl = input.baseUrl?.trim() ?? '';
  if (!baseUrl) {
    throw new Error('baseUrl is required to configure Claude Code');
  }

  /* 1. Read + parse (no writes on failure). ------------------------------- */
  let config: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, 'utf-8').trim();
    if (!raw) throw new Error(`Invalid JSON in ${settingsPath}`);
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new Error(`Invalid JSON in ${settingsPath}`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Invalid JSON in ${settingsPath}: expected a JSON object`);
      }
      config = parsed;
    }
  }

  /* 2. Validate env shape before touching the disk (no writes on failure). - */
  let env: Record<string, unknown>;
  if (config.env === undefined) {
    env = {};
  } else if (isPlainObject(config.env)) {
    env = { ...config.env };
  } else {
    throw new Error(`Invalid "env" in ${settingsPath}: expected a JSON object`);
  }

  /* 3. Merge DMR-X keys (unrelated env entries kept as-is). ---------------- */
  const nextRoot = anthropicBaseRoot(baseUrl);
  const apiKey = input.apiKey?.trim();
  const oldRoot = typeof env.ANTHROPIC_BASE_URL === 'string' ? anthropicBaseRoot(env.ANTHROPIC_BASE_URL) : '';
  if (env.ANTHROPIC_AUTH_TOKEN && oldRoot !== nextRoot) {
    throw new Error('Remove the existing Claude auth token before changing the endpoint');
  }
  if (!apiKey && (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) && oldRoot !== nextRoot) {
    throw new Error('Provide a gateway client key before changing an authenticated Claude endpoint');
  }
  env.ANTHROPIC_BASE_URL = nextRoot;
  if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  env.ANTHROPIC_MODEL = input.model ?? DEFAULT_CLAUDE_MODEL;
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = input.opusModel ?? DEFAULT_CLAUDE_OPUS_MODEL;
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = input.sonnetModel ?? DEFAULT_CLAUDE_SONNET_MODEL;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = input.haikuModel ?? DEFAULT_CLAUDE_HAIKU_MODEL;

  const next: Record<string, unknown> = { ...config, env };

  return persistClaudeSettings(settingsPath, config, next, Boolean(apiKey));
}
