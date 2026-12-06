import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const location = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), homedir: () => location.home }));
import { createSetupCommand } from '../../packages/cli/src/commands/setup';
let oldShell: string | undefined;
beforeEach(() => { location.home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-shell-safe-')); oldShell = process.env.SHELL; process.env.SHELL = '/bin/bash'; vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { if (oldShell === undefined) delete process.env.SHELL; else process.env.SHELL = oldShell; vi.restoreAllMocks(); fs.rmSync(location.home, { recursive: true, force: true }); });
describe('CLI shell profile serialization', () => {
  it('reports configuration failures with a failure exit code, not Setup complete', async () => {
    const oldExit = process.exitCode;
    try {
      fs.mkdirSync(path.join(location.home, '.claude'));
      fs.writeFileSync(path.join(location.home, '.claude/settings.json'), '{invalid');
      process.exitCode = 0;
      await createSetupCommand().parseAsync(['--claude', '--base-url', 'http://127.0.0.1:47113/v1'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('Setup complete');
    } finally { process.exitCode = oldExit; }
  });
  it.each([false, true])('keeps shell metacharacters literal on existing=%s', async existing => {
    const profile = path.join(location.home, '.bashrc');
    if (existing) fs.writeFileSync(profile, 'export GEMINI_API_KEY="old"\n');
    const marker = path.join(location.home, 'executed').replaceAll('\\', '/');
    const value = `$(printf injected > "${marker}")'$&`;
    await createSetupCommand().parseAsync(['--gemini', '--base-url', 'http://127.0.0.1:47113/v1', '--api-key', value], { from: 'user' });
    const result = execFileSync('bash', ['-c', 'source "$1"; printf "%s" "$GEMINI_API_KEY"', '--', profile], { encoding: 'utf8' });
    expect(fs.existsSync(marker)).toBe(false);
    expect(result).toBe(value);
  });
  it.each(['# existing comment', 'echo existing\n# >>> interactive guard'])('adds exports on a separate executable line after %s', async initial => {
    const profile = path.join(location.home, '.bashrc');
    fs.writeFileSync(profile, initial);
    await createSetupCommand().parseAsync(['--gemini', '--base-url', 'http://127.0.0.1:47113/v1', '--api-key', 'fixture'], { from: 'user' });
    const result = execFileSync('bash', ['-c', 'source "$1" >/dev/null; printf "%s" "$GOOGLE_GEMINI_BASE_URL"', '--', profile], { encoding: 'utf8' });
    expect(result).toBe('http://127.0.0.1:47113');
  });
  it.each([false, true])('encodes Codex TOML strings without injecting assignments, existing=%s', async existing => {
    const config = path.join(location.home, '.codex/config.toml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    if (existing) fs.writeFileSync(config, '[provider.dmr-x]\nbase_url = "old"\napi_key = "old"\n');
    const value = 'fixture"\n[malicious]\nflag = "yes"\\tail';
    await createSetupCommand().parseAsync(['--codex', '--base-url', 'http://127.0.0.1:47113/v1', '--api-key', value], { from: 'user' });
    const content = fs.readFileSync(config, 'utf8');
    expect(content).toContain(`api_key = ${JSON.stringify(value)}`);
    expect(content.split('\n')).not.toContain('[malicious]');
  });
  it('refuses to overwrite a config when its backup cannot be written', async () => {
    const config = path.join(location.home, '.codex/config.toml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const original = '[provider.other]\nbase_url = "preserved"\n';
    fs.writeFileSync(config, original);
    vi.spyOn(Date, 'now').mockReturnValue(12345);
    fs.mkdirSync(config + '.backup.12345');
    const oldExit = process.exitCode;
    try {
      process.exitCode = 0;
      await createSetupCommand().parseAsync(['--codex', '--base-url', 'http://127.0.0.1:47113/v1'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(fs.readFileSync(config, 'utf8')).toBe(original);
      expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('Setup complete');
    } finally { process.exitCode = oldExit; }
  });

});
