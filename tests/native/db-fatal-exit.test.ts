import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// This harness deliberately never imports product DB code: its fatal listeners
// must not be able to turn parent assertion failures into exit0 test results.
const root = fileURLToPath(new URL('../../', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/db-fatal-child.mjs', import.meta.url));
// Node resolution mirrors the Bun pin below: env wins, then the running
// Node executable, then a PATH search (children run with a restricted PATH,
// so a bare `node` does not resolve), then the platform default. A hardcoded
// Windows path as the only default breaks Linux CI.
function resolveNodeExecutable(): string {
  if (process.env.DMRX_NODE_PATH) return process.env.DMRX_NODE_PATH;
  if (/node(?:\.exe)?$/i.test(process.execPath)) return process.execPath;
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, exeName);
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'C:/Program Files/nodejs/node.exe' : 'node';
}
const node: string = resolveNodeExecutable();
// Mirror tests/unit/mcp-startup-discovery.test.ts: pinned env wins, then the
// test runner's own Bun executable, then PATH lookup. Requiring an env pin
// made the native suite fail under a plain `bun test` invocation.
const bun: string = process.env.DMRX_TEST_BUN ?? process.env.DMRX_BUN_PATH
  ?? (/bun(?:\.exe)?$/i.test(process.execPath) ? process.execPath : 'bun');
const scratchRoot = process.env.TMPDIR ?? tmpdir();
const evidence = process.env.DMRX_FATAL_EVIDENCE_DIR;
const secretSentinel = 'FATAL_FIXTURE_PRIVATE_CREDENTIAL_DO_NOT_LOG';

type Journal = { event: string; at: number; category?: string; exitCode?: number; code?: number; entry?: string };
type ChildResult = {
  runtime: string; mode: string; directory: string; entry: string;
  stdout: string; stderr: string; code: number | null; signal: string | null;
  exitCode: number | null; exitSignal: string | null; killedByHarness: boolean;
  elapsedMs: number; journal: Journal[];
};

function saveEvidence(label: string, value: unknown) {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, label + '.json'), JSON.stringify(value, null, 2) + '\n');
}

async function child(runtime: 'node' | 'bun', mode: string): Promise<ChildResult> {
  const directory = mkdtempSync(join(scratchRoot, 'db-fatal-'));
  const executable = runtime === 'node' ? node : bun!;
  const entry = resolve(root, runtime === 'node' ? 'packages/db/dist/client.js' : 'packages/db/src/client.ts');
  const env: Record<string, string> = {};
  for (const name of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE']) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  for (const folder of ['home', 'data', 'temp', 'appdata', 'localappdata']) mkdirSync(join(directory, folder));
  Object.assign(env, {
    PATH: [dirname(bun!), dirname(node), join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:/Windows', 'System32')].join(delimiter),
    DMRX_BUN_PATH: bun!, DMRX_NODE_PATH: node, NODE_ENV: 'test',
    HOME: join(directory, 'home'), USERPROFILE: join(directory, 'home'),
    APPDATA: join(directory, 'appdata'), LOCALAPPDATA: join(directory, 'localappdata'),
    TMPDIR: join(directory, 'temp'), TMP: join(directory, 'temp'), TEMP: join(directory, 'temp'),
    DMRX_DATA_DIR: join(directory, 'data'), DMRX_DB_PATH: join(directory, 'data', 'data.db'),
    DMRX_FATAL_ENTRY: entry, DMRX_FATAL_DIRECTORY: directory, NO_COLOR: '1',
  });
  const args = runtime === 'bun' ? ['--no-env-file', fixture, mode] : [fixture, mode];
  const started = performance.now();
  const result = await new Promise<ChildResult>((resolveResult, reject) => {
    const processChild = spawn(executable, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let killedByHarness = false;
    // Test-only watchdog, not a success path. Product cleanup must finish/exit
    // before this, including its fixed five-second asynchronous-flush fuse.
    const watchdog = setTimeout(() => { killedByHarness = true; processChild.kill('SIGKILL'); }, 10_000);
    processChild.stdout.on('data', chunk => { stdout += String(chunk); });
    processChild.stderr.on('data', chunk => { stderr += String(chunk); });
    processChild.once('exit', (code, signal) => { exitCode = code; exitSignal = signal; });
    processChild.once('error', error => { clearTimeout(watchdog); reject(error); });
    processChild.once('close', (code, signal) => {
      clearTimeout(watchdog);
      const journalPath = join(directory, 'journal.jsonl');
      const journal = existsSync(journalPath)
        ? readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Journal)
        : [];
      resolveResult({ runtime, mode, directory, entry, stdout, stderr, code, signal, exitCode, exitSignal, killedByHarness, elapsedMs: performance.now() - started, journal });
    });
  });
  saveEvidence(`${runtime}-${mode}-child`, { executable, args, envKeys: Object.keys(env).sort(), ...result });
  return result;
}

function validSetup(result: ChildResult) {
  assert.equal(result.killedByHarness, false, `Harness killed ${result.runtime}/${result.mode}: ${result.stderr}`);
  assert.equal(result.code, result.exitCode, 'exit and close must agree');
  assert.equal(result.signal, result.exitSignal, 'exit and close signals must agree');
  assert.equal(result.journal.some(row => row.event === 'setup-failed'), false, 'Setup failure is not a fatal regression');
  assert.ok(result.journal.some(row => row.event === 'imported' && row.entry === result.entry), 'Actual DB entry import receipt missing');
  if (result.mode !== 'import-only') assert.ok(result.journal.some(row => row.event === 'ready'), 'Real SQLite initialization/commit did not finish');
  assert.ok(result.journal.some(row => row.event === 'exit' && row.code === result.code), 'Synchronous exit journal missing');
}

function readBack(result: ChildResult) {
  const db = new Database(join(result.directory, 'data', 'data.db'), { readonly: true });
  try {
    const row = db.query('SELECT marker FROM fatal_fixture WHERE id = 1').get();
    assert.deepEqual(row, { marker: 'committed-before-fatal' });
    assert.deepEqual(db.query('PRAGMA integrity_check').get(), { integrity_check: 'ok' });
    saveEvidence(`${result.runtime}-${result.mode}-readback`, { row, integrity: 'ok' });
  } finally { db.close(); }
}

async function checked(runtime: 'node' | 'bun', mode: string, check: (result: ChildResult) => void) {
  let result: ChildResult | undefined;
  try {
    result = await child(runtime, mode);
    validSetup(result);
    check(result);
    saveEvidence(`${runtime}-${mode}-assertions`, { passed: true });
  } catch (error) {
    // Explicitly persist and rethrow parent assertion errors; no product fatal
    // listener is registered in this harness to swallow their failure status.
    saveEvidence(`${runtime}-${mode}-assertions`, { passed: false, error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    if (result) rmSync(result.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

for (const runtime of ['node', 'bun'] as const) {
  for (const mode of ['import-only', 'explicit-close', 'handled', 'before-exit', 'sigint', 'sigterm']) {
    test(`${runtime}: ${mode} preserves ordinary zero exit and flush behavior`, async () => {
      await checked(runtime, mode, result => {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stderr.includes('[dmr-x] Fatal '), false);
        assert.equal(result.journal.some(row => row.event === 'fatal-observed'), false);
        if (mode !== 'import-only') {
          assert.ok(result.journal.some(row => row.event === 'flush-start'), 'Existing flush was not attempted');
          readBack(result);
        }
      });
    });
  }

  for (const mode of ['exception', 'rejection', 'keepalive', 'flush-failure', 'flush-hang', 'overlap', 'log-failure', 'duplicate-registration']) {
    test(`${runtime}: fatal ${mode} exits nonzero boundedly without losing committed data`, async () => {
      await checked(runtime, mode, result => {
        assert.equal(result.code, 1, 'Fatal event must never produce exit0');
        assert.equal(result.signal, null);
        assert.ok(result.journal.some(row => row.event === 'flush-start'), 'Existing emergency flush did not reach its I/O boundary');
        const observed = result.journal.filter(row => row.event === 'fatal-observed');
        assert.ok(observed.length > 0, 'No actual uncaught/rejection event was observed');
        assert.ok(observed.every(row => row.exitCode === 1), 'Fatal exitCode must be nonzero before async cleanup');
        assert.equal(result.stderr.includes(secretSentinel), false, 'Fatal diagnostics leaked a private reason');
        assert.equal(result.stdout.includes(secretSentinel), false, 'Fatal diagnostics leaked a private reason');
        const fatalLines = result.stderr.split('\n').filter(line => line.includes('[dmr-x] Fatal '));
        assert.equal(fatalLines.length, mode === 'log-failure' ? 0 : 1, 'Expected one bounded fatal response');
        if (mode !== 'log-failure') assert.ok(fatalLines[0].includes(mode === 'rejection' ? 'unhandledRejection' : 'uncaughtException'));
        if (mode === 'overlap') {
          assert.deepEqual(observed.map(row => row.category).sort(), ['uncaughtException', 'unhandledRejection']);
          assert.equal(result.journal.filter(row => row.event === 'flush-start').length, 1, 'Overlapping fatals must share cleanup');
        }
        if (mode === 'flush-hang') {
          const ready = result.journal.find(row => row.event === 'ready')!;
          const exit = result.journal.find(row => row.event === 'exit')!;
          assert.ok(exit.at - ready.at >= 4500, 'Pending cleanup should get its five-second opportunity');
          assert.ok(exit.at - ready.at < 7000, 'Fatal fuse did not bound pending asynchronous cleanup');
        }
        readBack(result);
      });
    });
  }

  test(`${runtime}: caught parent/fixture assertions remain explicit failures, not fatal-hook GREEN`, async () => {
    await checked(runtime, 'harness-assertion', result => {
      assert.equal(result.code, 1);
      assert.ok(result.journal.some(row => row.event === 'harness-assertion-failed'));
      assert.equal(result.journal.some(row => row.event === 'fatal-observed'), false);
      assert.equal(result.stderr.includes('[dmr-x] Fatal '), false);
      readBack(result);
    });
  });
}
