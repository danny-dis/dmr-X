import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const location = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  homedir: () => location.home,
}));
import { createSetupCommand } from '../../packages/cli/src/commands/setup';

let oldShell: string | undefined;
let oldExit: typeof process.exitCode;
let logOutput: string[];
beforeEach(() => {
  location.home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-shell-multiline-'));
  oldShell = process.env.SHELL;
  oldExit = process.exitCode;
  process.env.SHELL = '/bin/bash';
  process.exitCode = 0;
  logOutput = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logOutput.push(args.join(' ')); });
});
afterEach(() => {
  if (oldShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = oldShell;
  process.exitCode = oldExit;
  vi.restoreAllMocks();
  fs.rmSync(location.home, { recursive: true, force: true });
});

async function setup(value: string, option = '--api-key'): Promise<void> {
  const args = ['--gemini', '--base-url', 'http://127.0.0.1:47113/v1'];
  if (option === '--base-url') args[2] = value;
  else args.push(option, value);
  await createSetupCommand().parseAsync(args, { from: 'user' });
}

function profileBackups(): string[] {
  return fs.readdirSync(location.home).filter(name => name.startsWith('.bashrc.backup.'));
}

const cases = [false, true].flatMap(existing =>
  ['--api-key', '--base-url'].flatMap(option =>
    [{ label: 'LF', separator: '\n' }, { label: 'CR', separator: '\r' }, { label: 'CRLF', separator: '\r\n' }]
      .map(({ label, separator }) => ({ existing, option, label, separator })),
  ),
);

describe('shell profile multiline refusal', () => {
  it.each(cases)('rejects $label in $option before profile mutation, existing=$existing', async ({ existing, option, separator }) => {
    const profile = path.join(location.home, '.bashrc');
    const original = Buffer.from('# preserved bytes\r\nexport GEMINI_API_KEY=old\r\n');
    if (existing) fs.writeFileSync(profile, original);
    const value = `fixture-private-prefix${separator}fixture-private-suffix`;

    await setup(value, option);

    expect.soft(process.exitCode).toBe(1);
    expect.soft(fs.existsSync(profile)).toBe(existing);
    if (existing) expect.soft(fs.readFileSync(profile)).toEqual(original);
    expect.soft(profileBackups()).toEqual([]);
    const output = logOutput.join('\n');
    const failure = output.split('\n').find(line => line.includes('Gemini CLI failed')) ?? '';
    expect.soft(failure).toMatch(/line break/i);
    expect.soft(failure).not.toContain('fixture-private-prefix');
    expect.soft(failure).not.toContain('fixture-private-suffix');
  });

  it.each([false, true])('rejects a payload then safely updates and sources the profile, existing=%s', async existing => {
    const profile = path.join(location.home, '.bashrc');
    const original = Buffer.from('# disposable home\nexport GEMINI_API_KEY=old\n');
    if (existing) fs.writeFileSync(profile, original);
    const marker = path.join(location.home, 'executed').replaceAll('\\', '/');
    const payload = `fixture\nprintf injected > "${marker}"\n#`;

    await setup(payload);

    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(profile)).toBe(existing);
    if (existing) expect(fs.readFileSync(profile)).toEqual(original);
    expect(profileBackups()).toEqual([]);
    process.exitCode = 0;
    const valid = `valid'$(printf injected > "${marker}")`;
    await setup(valid);
    expect(process.exitCode).toBe(0);
    const result = execFileSync('bash', [
      '--noprofile', '--norc', '-c',
      'source "$1"; printf "%s" "$GEMINI_API_KEY"', '--', profile,
    ], {
      encoding: 'utf8',
      env: { ...process.env, HOME: location.home, BASH_ENV: '' },
    });
    expect(result).toBe(valid);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
