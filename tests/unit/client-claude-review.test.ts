import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const location = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => location.home }));
import { writeClaudeSettings } from '../../packages/cli/src/lib/client-claude';
import { createOffCommand } from '../../packages/cli/src/commands/off';

let settings: string;
let exitCode: typeof process.exitCode;
beforeEach(() => {
  location.home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-claude-review-'));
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

// eslint-disable-next-line no-console
const output = () => vi.mocked(console.log).mock.calls.flat().join('\n');

describe('Claude client review regressions', () => {
  it.each([undefined, 'fixture-new-gateway-key'])('refuses endpoint switches that retain an existing bearer token (replacement key: %s)', apiKey => {
    const original = JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://original.invalid',
      ANTHROPIC_AUTH_TOKEN: 'fixture-original-bearer',
      OTHER: 'keep',
    } });
    fs.writeFileSync(settings, original);
    expect(() => writeClaudeSettings({ settingsPath: settings, baseUrl: 'http://127.0.0.1:47113/v1', apiKey })).toThrow(/authenticated Claude endpoint|auth token/i);
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
    expect(fs.readdirSync(path.dirname(settings))).toEqual(['settings.json']);
    expect(output()).not.toContain('fixture-original-bearer');
  });

  it('does not announce complete teardown when Claude fails but another target succeeds', async () => {
    const original = JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-unowned' } });
    fs.writeFileSync(settings, original);
    const opencode = path.join(location.home, '.config', 'opencode', 'config.json');
    fs.mkdirSync(path.dirname(opencode), { recursive: true });
    fs.writeFileSync(opencode, JSON.stringify({ modelProviders: { 'DMR-X': { url: 'http://127.0.0.1:47113/v1' }, other: { url: 'https://other.invalid' } } }));
    process.exitCode = 0;
    await createOffCommand().parseAsync(['--claude', '--opencode'], { from: 'user' });
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
    expect(JSON.parse(fs.readFileSync(opencode, 'utf8')).modelProviders).toEqual({ other: { url: 'https://other.invalid' } });
    expect(process.exitCode).toBe(1);
    expect(output()).not.toContain('Teardown complete.');
    expect(output()).toContain('Teardown incomplete: 1 target failed.');
    expect(output()).not.toContain('fixture-unowned');
  });
});
