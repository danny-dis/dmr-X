/**
 * Tracer 1 — DMR-X Claude Code settings writer (packages/cli/src/lib/client-claude.ts)
 *
 * Tests use temporary directories only; they never touch the real user home.
 * Secret-looking values here are fake fixtures, never real keys.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  anthropicBaseRoot,
  DEFAULT_CLAUDE_HAIKU_MODEL,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CLAUDE_OPUS_MODEL,
  DEFAULT_CLAUDE_SONNET_MODEL,
  writeClaudeSettings,
} from '../../packages/cli/src/lib/client-claude';

/** Fresh temp path whose parent directories do not exist yet. */
function tempSettingsPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dmrx-client-setup-claude-'));
  return join(dir, 'claude-home', '.claude', 'settings.json');
}

function backupsIn(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.startsWith('settings.json.backup.'));
}

describe('client-claude: URL normalization', () => {
  it('strips only a trailing /v1 from the gateway base URL', () => {
    expect(anthropicBaseRoot('http://127.0.0.1:47113/v1')).toBe('http://127.0.0.1:47113');
    expect(anthropicBaseRoot('http://127.0.0.1:47113/v1/')).toBe('http://127.0.0.1:47113');
    expect(anthropicBaseRoot('http://127.0.0.1:47113')).toBe('http://127.0.0.1:47113');
    expect(anthropicBaseRoot('http://gateway.local/api/v1')).toBe('http://gateway.local/api');
    expect(anthropicBaseRoot('http://gateway.local/v1beta')).toBe('http://gateway.local/v1beta');
  });
});

describe('writeClaudeSettings: preservation + URL (tracer 1)', () => {
  it('writes env.ANTHROPIC_BASE_URL as gateway root, keeps unrelated settings, backs up first', () => {
    const settingsPath = tempSettingsPath();
    mkdirSync(dirname(settingsPath), { recursive: true });
    const original = {
      model: 'claude-sonnet-4-5',
      permissions: { allow: ['Bash(git *)'], deny: [] },
      env: {
        UNRELATED_VAR: 'keep-me',
        ANTHROPIC_BASE_URL: 'http://old-gateway.invalid/v1',
      },
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
    };
    writeFileSync(settingsPath, JSON.stringify(original, null, 2), 'utf-8');

    const result = writeClaudeSettings({
      settingsPath,
      baseUrl: 'http://127.0.0.1:47113/v1',
    });

    // Returned file/backup flow back into the existing CLI SetupStep.
    expect(result.file).toBe(settingsPath);
    expect(result.backup).toBeDefined();
    expect(existsSync(result.backup as string)).toBe(true);
    expect(readFileSync(result.backup as string, 'utf-8')).toBe(
      JSON.stringify(original, null, 2),
    );

    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    const env = written.env as Record<string, string>;

    // URL: root only — Claude Code's SDK appends /v1/messages itself.
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:47113');

    // Unrelated top-level and env settings survive the merge.
    expect(written.model).toBe('claude-sonnet-4-5');
    expect(written.permissions).toEqual({ allow: ['Bash(git *)'], deny: [] });
    expect(written.$schema).toBe('https://json.schemastore.org/claude-code-settings.json');
    expect(env.UNRELATED_VAR).toBe('keep-me');

    // No undocumented projectSettings provider entry is created.
    expect(written.projectSettings).toBeUndefined();
    expect(backupsIn(dirname(settingsPath))).toHaveLength(1);
  });
});

describe('writeClaudeSettings: gateway credential + model roles', () => {
  it('creates the file with the gateway key and auto-coding/auto-agentic role aliases, printing nothing', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const settingsPath = tempSettingsPath(); // parent dirs intentionally absent

      const result = writeClaudeSettings({
        settingsPath,
        baseUrl: 'http://127.0.0.1:47113', // already a root
        apiKey: 'gw-fake-client-key-000',
      });

      expect(result.file).toBe(settingsPath);
      expect(result.backup).toBeUndefined(); // nothing existed to back up

      const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
      const env = written.env as Record<string, string>;

      // Credential: DMR-X gateway client key, root base URL untouched.
      expect(env.ANTHROPIC_API_KEY).toBe('gw-fake-client-key-000');
      expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:47113');

      // Model roles: gateway meta aliases.
      expect(env.ANTHROPIC_MODEL).toBe(DEFAULT_CLAUDE_MODEL);
      expect(env.ANTHROPIC_MODEL).toBe('auto-coding');
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(DEFAULT_CLAUDE_OPUS_MODEL);
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('auto-agentic');
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(DEFAULT_CLAUDE_SONNET_MODEL);
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(DEFAULT_CLAUDE_HAIKU_MODEL);

      expect(written.projectSettings).toBeUndefined();

      // Secrets must never be echoed to any console channel.
      expect(logSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('refuses to reuse a credential when changing the authenticated endpoint', () => {
    const settingsPath = tempSettingsPath();
    mkdirSync(dirname(settingsPath), { recursive: true });
    const original = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://old-provider.invalid', ANTHROPIC_API_KEY: 'fixture-upstream-credential' } });
    writeFileSync(settingsPath, original);
    expect(() => writeClaudeSettings({ settingsPath, baseUrl: 'http://127.0.0.1:47113' })).toThrow(/gateway client key/i);
    expect(readFileSync(settingsPath, 'utf8')).toBe(original);
    expect(backupsIn(dirname(settingsPath))).toHaveLength(0);
  });

  it('keeps an existing ANTHROPIC_API_KEY for the unchanged gateway when no key is provided', () => {
    const settingsPath = tempSettingsPath();
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:47113', ANTHROPIC_API_KEY: 'gw-existing-key', OTHER: 'x' } }, null, 2),
      'utf-8',
    );

    writeClaudeSettings({ settingsPath, baseUrl: 'http://127.0.0.1:47113/v1' });

    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    const env = written.env as Record<string, string>;
    expect(env.ANTHROPIC_API_KEY).toBe('gw-existing-key');
    expect(env.OTHER).toBe('x');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:47113');
  });
});

describe('writeClaudeSettings: malformed input fails without writing', () => {
  it('throws on invalid JSON, leaving the file byte-identical and creating no backup', () => {
    const settingsPath = tempSettingsPath();
    mkdirSync(dirname(settingsPath), { recursive: true });
    const malformed = '{"env": {"ANTHROPIC_BASE_URL": "http://half-written';
    writeFileSync(settingsPath, malformed, 'utf-8');

    expect(() =>
      writeClaudeSettings({ settingsPath, baseUrl: 'http://127.0.0.1:47113/v1' }),
    ).toThrow(/Invalid JSON/);

    // Nothing was written, nothing was backed up.
    expect(readFileSync(settingsPath, 'utf-8')).toBe(malformed);
    expect(backupsIn(dirname(settingsPath))).toHaveLength(0);
  });

  it('throws when env is not an object, without writing', () => {
    const settingsPath = tempSettingsPath();
    mkdirSync(dirname(settingsPath), { recursive: true });
    const original = JSON.stringify({ env: 'not-an-object', keep: 1 });
    writeFileSync(settingsPath, original, 'utf-8');

    expect(() =>
      writeClaudeSettings({ settingsPath, baseUrl: 'http://127.0.0.1:47113/v1' }),
    ).toThrow(/Invalid "env"/);

    expect(readFileSync(settingsPath, 'utf-8')).toBe(original);
    expect(backupsIn(dirname(settingsPath))).toHaveLength(0);
  });
});
