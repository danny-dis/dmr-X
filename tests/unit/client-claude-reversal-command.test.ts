import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const location = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => location.home }));
import { createSetupCommand } from '../../packages/cli/src/commands/setup';
import { createOffCommand } from '../../packages/cli/src/commands/off';

let settings: string;
let exitCode: typeof process.exitCode;
beforeEach(() => {
  location.home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-claude-off-command-'));
  settings = path.join(location.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  exitCode = process.exitCode;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  fs.rmSync(location.home, { recursive: true, force: true });
});

const setup = () => createSetupCommand().parseAsync([
  '--claude', '--base-url', 'http://127.0.0.1:47113/v1', '--api-key', 'fixture-gateway',
], { from: 'user' });
const off = () => createOffCommand().parseAsync(['--claude'], { from: 'user' });
// eslint-disable-next-line no-console
const output = () => vi.mocked(console.log).mock.calls.flat().join('\n');

describe('Claude setup/off command regression (isolated home)', () => {
  it('restores prior Anthropic values without losing later unrelated settings', async () => {
    const original = { env: { ANTHROPIC_API_KEY: 'fixture-original', ANTHROPIC_BASE_URL: 'https://original.invalid', OTHER: 'keep' }, permissions: { allow: [] } };
    fs.writeFileSync(settings, JSON.stringify(original));
    await setup();
    const configured = JSON.parse(fs.readFileSync(settings, 'utf8'));
    expect(configured.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:47113');
    configured.permissions.allow.push('Read');
    fs.writeFileSync(settings, JSON.stringify(configured));
    await off();
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ ...original, permissions: { allow: ['Read'] } });
    expect(output()).toContain('Claude Code configuration removed');
    expect(output()).not.toContain('fixture-original');
    expect(output()).not.toContain('fixture-gateway');
    await off();
    expect(JSON.parse(fs.readFileSync(settings, 'utf8')).env).toEqual(original.env);
  });

  it('reports manual restoration for unreceipted modern keys without claiming clean', async () => {
    const text = JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-unowned', ANTHROPIC_MODEL: 'auto-coding' } });
    fs.writeFileSync(settings, text);
    process.exitCode = 0;
    await off();
    expect(fs.readFileSync(settings, 'utf8')).toBe(text);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Manual restore needed');
    expect(output()).not.toMatch(/already clean|Teardown complete|configuration removed/);
    expect(output()).not.toContain('fixture-unowned');
  });

  it('reports conflicts truthfully while preserving later user edits', async () => {
    await setup();
    const config = JSON.parse(fs.readFileSync(settings, 'utf8'));
    config.env.ANTHROPIC_API_KEY = 'fixture-edited';
    fs.writeFileSync(settings, JSON.stringify(config));
    vi.clearAllMocks();
    process.exitCode = 0;
    await off();
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ env: { ANTHROPIC_API_KEY: 'fixture-edited' } });
    expect(output()).toContain('preserved later user edits to ANTHROPIC_API_KEY; restored 5 owned fields');
    expect(output()).not.toMatch(/already clean|Teardown complete|configuration removed|fixture-edited/);
  });

  it.each(['{invalid', '{"env":[]}'])('reports malformed settings failure without claiming clean: %s', text => {
    fs.writeFileSync(settings, text);
    process.exitCode = 0;
    return off().then(() => {
      expect(process.exitCode).toBe(1);
      expect(fs.readFileSync(settings, 'utf8')).toBe(text);
      expect(output()).toContain('Claude Code failed');
      expect(output()).not.toMatch(/already clean|Teardown complete/);
    });
  });
});
