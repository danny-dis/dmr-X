import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(readFileSync(new URL('../../packages/cli/package.json', import.meta.url), 'utf8')) as { version: string };
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

for (const kind of ['src/index.ts', 'dist/index.js']) {
  test(`CLI ${kind} reports its package version outside the workspace without initializing user state`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'dmrx-cli-version-'));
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
      DMRX_DATA_DIR: join(directory, 'data'),
      DMRX_MCP_AUTOSTART: 'false', DMRX_GODMODE_AUTOSTART: 'false',
    });
    const entry = fileURLToPath(new URL(`../../packages/cli/${kind}`, import.meta.url));
    const result = spawnSync(process.execPath, ['--no-env-file', entry, '--version'], {
      cwd: directory, env, encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(manifest.version);
    expect(readdirSync(directory, { recursive: true })).toEqual(before);
  });
}
