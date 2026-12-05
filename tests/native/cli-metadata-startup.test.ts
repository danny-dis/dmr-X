import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Mirror tests/unit/mcp-startup-discovery.test.ts: pinned env wins, then the
// test runner's own Bun executable, then PATH lookup.
const bun: string = process.env.DMRX_TEST_BUN ?? process.env.DMRX_BUN_PATH
  ?? (/bun(?:\.exe)?$/i.test(process.execPath) ? process.execPath : 'bun');
const manifest = JSON.parse(readFileSync(new URL('../../packages/cli/package.json', import.meta.url), 'utf8')) as { version: string };
const preload = fileURLToPath(new URL('./fixtures/cli-command-load-canary.ts', import.meta.url));
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function invoke(kind: string, argv: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'dmrx-cli-metadata-'));
  directories.push(directory);
  const home = join(directory, 'home');
  mkdirSync(home);
  const before = readdirSync(directory, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/API_?KEY|TOKEN|PASSWORD|SECRET|ENCRYPTION_KEY|ADMIN_KEY/i.test(name),
  ));
  Object.assign(env, {
    NODE_ENV: 'test', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    TEMP: directory, TMP: directory, TMPDIR: directory,
    DMRX_DATA_DIR: join(directory, 'data'),
    DMRX_MCP_AUTOSTART: 'false', DMRX_GODMODE_AUTOSTART: 'false',
  });
  const entry = fileURLToPath(new URL(`../../packages/cli/${kind}`, import.meta.url));
  const started = performance.now();
  const result = spawnSync(bun, ['--no-env-file', '--preload', preload, entry, ...argv], {
    cwd: directory, env, encoding: 'utf8', timeout: 20_000, windowsHide: true,
  });
  console.log(JSON.stringify({ kind, argv, durationMs: performance.now() - started, status: result.status,
    errorCode: result.error && 'code' in result.error ? result.error.code : null,
    stdout: result.stdout, stderr: result.stderr, sandboxUnchanged: JSON.stringify(readdirSync(directory, { recursive: true })) === JSON.stringify(before) }));
  expect(result.error).toBeUndefined();
  expect(readdirSync(directory, { recursive: true })).toEqual(before);
  return result;
}

for (const kind of ['src/index.ts', 'dist/index.js']) {
  for (const flag of ['--version', '-V']) {
    test(`CLI ${kind} metadata ${flag} avoids command modules and user state`, () => {
      const result = invoke(kind, [flag]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${manifest.version}\n`);
      expect(result.stderr).toBe('');
    }, 30_000);
  }
  test(`CLI ${kind} canary positive control rejects normal parser startup`, () => {
    const result = invoke(kind, kind.startsWith('src/') ? ['--help'] : ['--version', '--help']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('DMRX_CLI_COMMAND_LOAD_CANARY');
    expect(result.stdout).toBe('');
  }, 30_000);
}
