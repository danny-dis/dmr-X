import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// Mock ONLY the command transport; both transports delegate to real owned children.
// The real ServerManagerService methods, filesystem and healthCheck run unchanged.
const bridge = vi.hoisted(() => ({ dispatch: null as null | ((...args: any[]) => any) }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const deny = () => { throw new Error('UNEXPECTED EXTERNAL COMMAND'); };
  const guarded = {
    ...actual,
    spawn: (...args: any[]) => bridge.dispatch!('spawn', ...args),
    spawnSync: (...args: any[]) => bridge.dispatch!('spawnSync', ...args),
    // bunPath discovery only: return an existing executable, never run where/which.
    execSync: (cmd: string) => {
      if (cmd !== 'where bun' && cmd !== 'which bun') return deny();
      return process.execPath;
    },
    exec: deny, execFile: deny, execFileSync: deny, fork: deny,
  };
  return { ...guarded, default: guarded };
});
vi.mock('@dmr-x/db', () => ({ getDb: () => { throw new Error('NO DATABASE IN HELPER TEST'); } }));
vi.mock('@dmr-x/utils', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  resolveGatewayUrl: () => 'http://127.0.0.1:1',
}));
import { createServerManager } from '../../services/server-manager/src/server-manager.service.js';

type WorkOptions = { signal?: AbortSignal; timeoutMs?: number };
type Kind = 'clone' | 'install';
const FIXTURE = fileURLToPath(new URL('./fixtures/cold-start-owned-command.mjs', import.meta.url));
// The app remains under its caller runtime. Only owned synthetic command children
// use the explicitly supplied Bun toolchain, avoiding repeated Node startup cost.
const FIXTURE_RUNTIME = process.env.DMRX_BUN_PATH ?? process.execPath;
if (!path.isAbsolute(FIXTURE_RUNTIME) || !fs.statSync(FIXTURE_RUNTIME).isFile()) throw new Error('Owned fixture runtime must be an existing absolute executable');
const fixtureArgs = (...args: string[]) => [...(/^bun(?:\.exe)?$/i.test(path.basename(FIXTURE_RUNTIME)) ? ['--no-env-file'] : []), ...args];

// Independent child-side fuse; bounds even spawnSync on RED. The fuse starts
// when the held fixture process starts, so win32 needs headroom for the slow
// process spawns (init, remote) that precede a held clone fetch.
const GUARD_MS = process.platform === 'win32' ? 6000 : 1200;
let root: string;
let dir: string;
let holdVerb: string;
let failVerb: string;
let sequence: Array<{ verb: string; args: string[]; mode: string }>;
let commandOptions: any[];
let cleanupCalls: Array<{ pid: number; mode: string }>;
let owned: Map<number, import('node:child_process').ChildProcess>;
let real: typeof import('node:child_process');
let server: http.Server | undefined;
let intervals: Array<ReturnType<typeof setInterval>>;
let pending: Promise<unknown>[];
let waitEntries: number;
let fakeClock: number;
let clockAdvance: number;
let mutateAfterVerb: string;
let mutateOwnedPath: (() => void) | undefined;
let launchThrow: boolean;
let protocolFailure: string;
function leasePath(): string { return path.join(path.dirname(dir), '.g0dm0d3-preparation.lock'); }
function trackChild(child: import('node:child_process').ChildProcess): void {
  if(child.pid) owned.set(child.pid, child);
  child.once('close', () => { if(child.pid) owned.delete(child.pid); });
}

function ownedRoot(): void {
  const scratch = process.env.DMRX_COLD_START_TEST_SCRATCH || process.env.TMPDIR;
  if (!scratch) throw new Error('Set DMRX_COLD_START_TEST_SCRATCH to an owned scratch parent');
  root = fs.mkdtempSync(path.join(scratch, 'dmrx-cold-start-'));
  fs.writeFileSync(path.join(root, '.cold-start-owner'), 'test-owned\n');
  dir = path.join(root, '.dmrx-data', 'servers', 'g0dm0d3');
  vi.stubEnv('DMRX_REPO_ROOT', root);
}
function marker(name: string): boolean { return fs.existsSync(path.join(root, name)); }
function seedInstalled(): void {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"existing-owned-checkout"}\n');
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
// Default bound covers multi-spawn clone sequences; win32 process creation
// plus Defender scanning routinely exceeds 600ms before a held fetch starts.
async function waitFor(predicate: () => boolean, budget = process.platform === 'win32' ? 4000 : 600): Promise<void> {
  const deadline = performance.now() + budget;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('owned fixture condition exceeded bound');
    await new Promise((r) => setTimeout(r, 5));
  }
}
function call(kind: Kind, opts?: WorkOptions): Promise<unknown> {
  const manager = createServerManager();
  // Additional tests specify a PROPOSED optional contract, not an existing API.
  // Existing source legally ignores this JS argument and should fail assertions.
  const helper = kind === 'clone' ? manager.cloneIfNeeded.bind(manager) : manager.installDeps.bind(manager);
  const work = (helper as (options?: WorkOptions) => Promise<unknown>)(opts);
  pending.push(work); void work.catch(() => {}); // observed immediately, fully drained before teardown
  return work;
}
function holdFor(kind: Kind): void { holdVerb = kind === 'clone' ? 'fetch' : 'install'; }
function assertKilledWithoutFuse(): void {
  expect(marker('hold.started'), 'fixture really reached held work').toBe(true);
  expect(marker('hold.done'), 'operation must terminate the child before its independent fuse').toBe(false);
  expect(owned.size, 'helper must not settle before command AND cleanup children close').toBe(0);
  if (process.platform === 'win32') {
    const { pid } = JSON.parse(fs.readFileSync(path.join(root, 'hold.started'), 'utf8'));
    expect(cleanupCalls).toEqual([{ pid, mode: 'spawn' }]);
  }
}

// Model only the PowerShell control transport. Every synthetic Git/Bun command
// still runs as a real owned child; native Job containment is tested separately.
function modelOwnedSupervisor(config: any): any {
  const control: any = new EventEmitter();
  control.stdin = new PassThrough(); control.stdout = new PassThrough(); control.stderr = new PassThrough();
  let buffer = '', ready = false, launched = false, cancelled = false, done = false, closed = false, forceKilled = false;
  let child: import('node:child_process').ChildProcess | undefined;
  const close = (code: number | null, signal: string | null = null) => {
    if (closed) return; closed = true;
    control.stdin.destroy(); control.stdout.end(); control.stderr.end();
    queueMicrotask(() => control.emit('close', code, signal));
  };
  const noLaunch = () => {
    if (!ready || closed) return;
    control.stdout.write('NO-LAUNCH\n'); close(0);
  };
  const stop = () => {
    if (done || cancelled) return; cancelled = true;
    if (!launched) { noLaunch(); return; }
    if (child) { control.emit('message', { type: 'cancel', pid: child.pid }); child.kill('SIGKILL'); }
  };
  const decode = (line: string): string[] => {
    const out: string[] = []; let word = '', quoted = false, active = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') {
        let count = 0; while (line[i] === '\\') { count++; i++; }
        if (line[i] === '"') { word += '\\'.repeat(Math.floor(count / 2)); if (count % 2) word += '"'; else quoted = !quoted; }
        else { word += '\\'.repeat(count); i--; }
        active = true;
      } else if (line[i] === '"') { quoted = !quoted; active = true; }
      else if (/\s/.test(line[i]) && !quoted) { if (active) { out.push(word); word = ''; active = false; } }
      else { word += line[i]; active = true; }
    }
    if (quoted) throw new Error('malformed owned launch quoting');
    if (active) out.push(word); return out;
  };
  const frame = (line: string) => {
    if (launched) { stop(); return; }
    if (line === 'CANCEL') { stop(); return; }
    launched = true;
    const launch = JSON.parse(line), argv = decode(launch.line), app = argv.shift();
    if (app !== launch.app || !path.isAbsolute(app!)) throw new Error('unowned launch app');
    const env = Object.fromEntries((launch.environment as string).split('\0').filter(Boolean).map((item: string) => { const at = item.indexOf('='); return [item.slice(0, at), item.slice(at + 1)]; }));
    const git = /^git(?:\.exe)?$/i.test(path.basename(app!));
    const verb = git ? argv[0] : argv[0] === 'install' ? 'install' : '';
    if (!['init', 'remote', 'fetch', 'checkout', 'install'].includes(verb)) throw new Error('unowned launch verb');
    if (verb === 'init' && argv[1] !== config.dir || verb !== 'init' && launch.cwd !== config.dir) throw new Error('unowned launch cwd');
    control.emit('message', { type: 'launch', app, args: argv, cwd: launch.cwd, env, verb });
    if (config.protocolFailure === 'spawn') { done = true; control.stdout.write('UNSAFE\n'); close(70); return; }
    const job = { root: config.root, dir: config.dir, verb, args: argv, index: config.index, hold: verb === config.holdVerb, failVerb: config.failVerb, guardMs: config.guardMs };
    child = real.spawn(FIXTURE_RUNTIME, fixtureArgs(FIXTURE, JSON.stringify(job)), { cwd: config.root, env: { SystemRoot: process.env.SystemRoot }, shell: false, stdio: 'ignore' });
    trackChild(child);
    control.stdout.write('OWNED:' + child.pid + '\n');
    child.once('error', () => { done = true; control.stdout.write('UNSAFE\n'); close(70); });
    child.once('close', (code) => {
      done = true;
      setTimeout(() => {
        if (forceKilled) { close(null, 'SIGKILL'); return; }
        if (config.protocolFailure === 'missing-receipt') control.stdout.write('UNSAFE\n');
        else control.stdout.write('QUIESCENT:' + (code ?? 1) + '\n');
        close(config.protocolFailure ? 70 : 0);
      }, cancelled ? 25 : 0);
    });
  };
  control.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) { const end = buffer.indexOf('\n'); if (end < 0) break; const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); frame(line); }
  });
  control.stdin.on('finish', stop);
  control.kill = () => {
    forceKilled = true;
    if (child && !done) child.kill('SIGKILL'); else close(null, 'SIGKILL');
    return true;
  };
  queueMicrotask(() => { if (closed) return; ready = true; control.stdout.write('READY\n'); if (cancelled && !launched) noLaunch(); });
  return control;
}

beforeEach(async () => {
  real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  sequence = []; commandOptions = []; cleanupCalls = []; owned = new Map(); intervals = []; holdVerb = ''; failVerb = '';
  ownedRoot();
  pending=[]; waitEntries=0; fakeClock=0; clockAdvance=0; mutateAfterVerb=''; mutateOwnedPath=undefined; launchThrow=false; protocolFailure='';
  // Owned placeholder executables exercise discovery only; command transport NEVER executes them.
  const bin=path.join(root,'approved-bin'); fs.mkdirSync(bin);
  for(const name of ['git','bun']) fs.writeFileSync(path.join(bin,process.platform==='win32'?name+'.exe':name),'owned transport placeholder',{mode:0o700});
  vi.stubEnv('PATH',bin);
  const mkdir=fs.promises.mkdir.bind(fs.promises);
  vi.spyOn(fs.promises,'mkdir').mockImplementation(async (...args: any[]) => {
    try { return await (mkdir as any)(...args); }
    catch(error) { if((error as NodeJS.ErrnoException).code==='EEXIST' && String(args[0])===leasePath()) waitEntries++; throw error; }
  });
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const address = server?.address();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!address || typeof address === 'string' || url !== `http://127.0.0.1:${address.port}/v1/health`) {
      throw new Error('NON-OWNED NETWORK REFUSED');
    }
    return nativeFetch(input, init);
  });
  const bun = (globalThis as any).Bun;
  if (bun) {
    for (const method of ['spawn', 'spawnSync'] as const) {
      vi.spyOn(bun, method).mockImplementation(() => { throw new Error('UNGUARDED BUN COMMAND REFUSED'); });
    }
  }
  bridge.dispatch = (mode: string, command: string, args: string[] = [], options: any = {}) => {
    if(launchThrow) throw new Error('owned synchronous transport throw');
    if(/^powershell\.exe$/i.test(path.win32.basename(command))) {
      expect(command.toLowerCase()).toBe('c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe');
      expect(args.slice(0,4)).toEqual(['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand']);
      const script=Buffer.from(args[4],'base64').toString('utf16le');
      expect(script).toContain('AssignProcessToJobObject'); expect(script).not.toContain('taskkill');
      const config={root,dir,supervisor:true,holdVerb,failVerb,guardMs:GUARD_MS,index:sequence.length+1,protocolFailure};
      const supervisor=modelOwnedSupervisor(config);
      let verb='';
      supervisor.on('message',(message: any)=>{
        if(message.type==='launch') {
          verb=message.verb;
          sequence.push({verb,args:message.args,mode});
          // The legacy positive observes native TOOL stdio/environment, not protocol stdout.
          commandOptions.push({cwd:message.cwd,env:message.env,shell:false,stdio:'ignore'});
        } else if(message.type==='cancel') cleanupCalls.push({pid:message.pid,mode});
        else throw new Error('unknown owned protocol message');
      });
      trackChild(supervisor);
      supervisor.once('close',()=>{fakeClock+=clockAdvance;if(verb===mutateAfterVerb)mutateOwnedPath?.();});
      return supervisor;
    }
    // Historical baseline transport: real owned async/sync-shape cleanup child.
    // Faithful async/sync API shape: delegate to an owned Node cleanup child,
    // NEVER real taskkill. This still models direct-child cleanup only.
    if (/^taskkill(?:\.exe)?$/i.test(path.win32.basename(command))) {
      const pid = Number(args[args.indexOf('/PID') + 1]);
      if (!owned.has(pid) || !alive(pid)) throw new Error('REFUSED UNOWNED TASKKILL');
      if (options.shell) throw new Error('SHELL EXECUTION REFUSED');
      expect(args).toEqual(['/PID', String(pid), '/T', '/F']);
      cleanupCalls.push({ pid, mode });
      const env: NodeJS.ProcessEnv = {};
      for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP']) {
        if (process.env[key]) env[key] = process.env[key];
      }
      const safeOptions = { ...options, cwd: root, env, shell: false, stdio: 'ignore' as const };
      const cfg = { root, dir, cleanupPid: pid };
      if (mode === 'spawnSync') return real.spawnSync(FIXTURE_RUNTIME, fixtureArgs(FIXTURE, JSON.stringify(cfg)), safeOptions);
      const killer = real.spawn(FIXTURE_RUNTIME, fixtureArgs(FIXTURE, JSON.stringify(cfg)), safeOptions);
      if (killer.pid) owned.set(killer.pid, killer);
      killer.once('close', () => { if (killer.pid) owned.delete(killer.pid); });
      return killer;
    }
    const git = /^git(?:\.exe)?$/i.test(path.basename(command));
    const bun = command === process.execPath || /^bun(?:\.exe)?$/i.test(path.basename(command));
    const verb = git ? args[0] : bun && args[0] === 'install' ? 'install' : '';
    if (!['init', 'remote', 'fetch', 'checkout', 'install'].includes(verb)) {
      throw new Error(`REFUSED EXTERNAL COMMAND ${command} ${args[0]}`);
    }
    if (options.shell) throw new Error('SHELL EXECUTION REFUSED');
    if (git && verb === 'init' && args[1] !== dir) throw new Error('UNOWNED GIT INIT');
    if (verb !== 'init' && options.cwd !== dir) throw new Error('UNOWNED COMMAND CWD');
    commandOptions.push(options);
    sequence.push({ verb, args: [...args], mode });
    const cfg = { root, dir, verb, args, index: sequence.length, hold: verb === holdVerb, failVerb, guardMs: GUARD_MS };
    // Do NOT inherit provider secrets, NODE_OPTIONS, PYTHONPATH or package hooks.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const safeOptions = { ...options, cwd: root, env, shell: false, stdio: 'ignore' as const };
    const cmdArgs = fixtureArgs(FIXTURE, JSON.stringify(cfg));
    if (mode === 'spawnSync') return real.spawnSync(FIXTURE_RUNTIME, cmdArgs, safeOptions);
    const child = real.spawn(FIXTURE_RUNTIME, cmdArgs, safeOptions);
    if (child.pid) owned.set(child.pid, child);
    child.once('close', () => { if (child.pid) owned.delete(child.pid); fakeClock+=clockAdvance; if(verb===mutateAfterVerb) mutateOwnedPath?.(); });
    return child;
  };
});
afterEach(async () => {
  const failures: unknown[]=[];
  // Release and drain helpers BEFORE removing scratch or restoring any transport/FS mock.
  if(root && fs.existsSync(root)) {
    fs.writeFileSync(path.join(root,'release'),'finally helper drain');
    fs.writeFileSync(path.join(root,'cooperator.release'),'finally owner drain');
  }
  for (const interval of intervals) clearInterval(interval);
  await Promise.allSettled(pending);
  for (const child of owned.values()) child.kill('SIGKILL');
  try { await waitFor(() => owned.size===0); } catch(error) { failures.push(error); }
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Only remove the exact mkdtemp result after checking ownership, never scratch parent.
  if (!failures.length && root && fs.existsSync(path.join(root, '.cold-start-owner'))) fs.rmSync(root, { recursive: true, force: true });
  bridge.dispatch = null;
  if(failures.length) throw new AggregateError(failures,'owned fixture cleanup failed; scratch retained');
});

describe('real server-manager cold-start responsiveness', () => {
  for (const kind of ['clone', 'install'] as const) {
    it(`${kind}: timers and real healthCheck complete while owned child is still held`, async () => {
      if (kind === 'install') seedInstalled();
      holdFor(kind);
      let healthSawHeldChild = false;
      let timerSawHeldChild = false;
      server = http.createServer((req, res) => {
        if (req.url !== '/v1/health') { res.writeHead(404).end(); return; }
        healthSawHeldChild = marker('hold.started') && !marker('hold.done');
        fs.writeFileSync(path.join(root, 'release'), 'health completed\n');
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end('{"ok":true}');
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing owned listener');
      let resolveProbe!: (ok: boolean) => void;
      const probe = new Promise<boolean>((resolve) => { resolveProbe = resolve; });
      let launched = false;
      intervals.push(setInterval(() => {
        if (launched || !marker('hold.started')) return;
        launched = true;
        timerSawHeldChild = !marker('hold.done');
        void createServerManager().healthCheck({ url: `http://127.0.0.1:${address.port}`, timeoutMs: 500 })
          .then(resolveProbe, () => resolveProbe(false));
      }, 5));
      const result = await call(kind);
      expect(await probe).toBe(true);
      expect(timerSawHeldChild, 'timer must run before child exits').toBe(true);
      expect(healthSawHeldChild, 'health must respond before child exits').toBe(true);
      expect(fs.readFileSync(path.join(root, 'hold.done'), 'utf8')).toBe('released');
      if (kind === 'clone') expect(result).toEqual({ cloned: true, path: dir });
    }, 6000);
  }

  it('existing checkout is preserved without fetching or reinstalling during cloneIfNeeded', async () => {
    seedInstalled();
    fs.writeFileSync(path.join(dir, 'operator-state'), 'preserve-me');
    expect(await call('clone')).toEqual({ cloned: false, path: dir });
    expect(sequence).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'operator-state'), 'utf8')).toBe('preserve-me');
  });
  it('fresh clone retains the real init/remote/pinned-fetch/checkout command sequence', async () => {
    expect(await call('clone')).toEqual({ cloned: true, path: dir });
    expect(sequence.map((s) => s.verb)).toEqual(['init', 'remote', 'fetch', 'checkout']);
    const fetchArgs = sequence.find((s) => s.verb === 'fetch')!.args;
    expect(fetchArgs.slice(0, 4)).toEqual(['fetch', '--depth', '1', 'origin']);
    expect(fetchArgs[4]).toBe(process.env.DMRX_GODMODE_REF || 'f6301765fb90eb7b336bdf365319cd2fe44b1187');
    expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
  });
  it('install success is accepted only after the owned child exits', async () => {
    seedInstalled();
    await expect(call('install')).resolves.toBeUndefined();
    expect(sequence.map((s) => s.verb)).toEqual(['install']);
    expect(marker('command-1.done')).toBe(true);
  });
  it('failed clone removes its own incomplete checkout', async () => {
    failVerb = 'fetch';
    await expect(call('clone')).rejects.toThrow();
    expect(fs.existsSync(dir)).toBe(false);
    expect(sequence.map((s) => s.verb)).toEqual(['init', 'remote', 'fetch']);
  });
  it('failed installer rejects and preserves an existing checkout', async () => {
    seedInstalled(); failVerb = 'install';
    await expect(call('install')).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
  });
});

// PROPOSED API acceptance tests. Parent must approve this optional contract before
// changing production; these tests are intentionally not skipped on baseline.
// They call the actual current helpers, which ignore WorkOptions today.
describe('proposed helper work ownership: bounded cancellation and timeout', () => {
  for (const kind of ['clone', 'install'] as const) {
    it(`${kind}: pre-aborted work spawns nothing and preserves existing files`, async () => {
      if (kind === 'install') seedInstalled();
      const controller = new AbortController(); controller.abort();
      await expect(call(kind, { signal: controller.signal, timeoutMs: 400 })).rejects.toMatchObject({ name: 'AbortError' });
      expect(sequence).toEqual([]);
      if (kind === 'install') expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
    });
    it(`${kind}: abort during work rejects and reaps its owned child, not just the waiter`, async () => {
      if (kind === 'install') seedInstalled();
      holdFor(kind);
      const controller = new AbortController();
      intervals.push(setInterval(() => { if (marker('hold.started')) controller.abort(); }, 5));
      await expect(call(kind, { signal: controller.signal, timeoutMs: 1000 })).rejects.toMatchObject({ name: 'AbortError' });
      assertKilledWithoutFuse();
      const { pid } = JSON.parse(fs.readFileSync(path.join(root, 'hold.started'), 'utf8'));
      await waitFor(() => !alive(pid));
      if (kind === 'clone') expect(fs.existsSync(dir)).toBe(false);
      else expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
    }, 6000);
    it(`${kind}: timeout rejects and reaps work before the fixture fuse`, async () => {
      if (kind === 'install') seedInstalled();
      holdFor(kind);
      // Clone holds the 3rd sequential command; on win32 the shared deadline
      // must outlast init+remote spawns yet land before the fixture fuse.
      const timeoutMs = kind === 'clone' && process.platform === 'win32' ? 2500 : 600;
      await expect(call(kind, { timeoutMs })).rejects.toMatchObject({ name: 'TimeoutError' });
      assertKilledWithoutFuse();
      const { pid } = JSON.parse(fs.readFileSync(path.join(root, 'hold.started'), 'utf8'));
      await waitFor(() => !alive(pid));
      if (kind === 'clone') expect(fs.existsSync(dir)).toBe(false);
      else expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
      // win32 fuse is 6000ms (see GUARD_MS); the harness timeout must exceed
      // it so RED surfaces the fuse assertion, not a generic test timeout.
    }, process.platform === 'win32' ? 12000 : 6000);
  }
});

// Additional acceptance gates, staged separately; baseline must be rerun first.
describe('preparation security and independent ownership', () => {
  for (const kind of ['clone', 'install'] as const) {
    it(`${kind}: invalid budgets fail closed before commands`, async () => {
      if (kind === 'install') seedInstalled();
      for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 300_001]) {
        await expect(call(kind, { timeoutMs })).rejects.toBeInstanceOf(RangeError);
      }
      expect(sequence).toEqual([]);
    });
    it(`${kind}: command environments exclude host secrets and command output is not inherited`, async () => {
      if (kind === 'install') seedInstalled();
      for (const key of ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'DMRX_ADMIN_TOKEN', 'DMRX_ENCRYPTION_KEY', 'NPM_TOKEN', 'NODE_OPTIONS', 'BUN_OPTIONS']) {
        vi.stubEnv(key, 'cold-start-owned-canary-not-a-real-secret');
      }
      await call(kind);
      expect(commandOptions.length).toBeGreaterThan(0);
      for (const options of commandOptions) {
        expect(options.env).toBeDefined();
        expect(options.shell).toBe(false);
        expect(options.stdio).toBe('ignore');
        for (const key of ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'DMRX_ADMIN_TOKEN', 'DMRX_ENCRYPTION_KEY', 'NPM_TOKEN', 'NODE_OPTIONS', 'BUN_OPTIONS']) {
          expect(options.env[key]).toBeUndefined();
        }
        expect(options.env.HOME).not.toBe(process.env.HOME);
        expect(path.relative(root, options.env.HOME).startsWith('..')).toBe(false);
      }
      expect(owned.size).toBe(0);
    });
  }
  it('installer explicitly disables scripts and dotenv, bounds network concurrency, and does not fake a frozen npm-only install', async () => {
    seedInstalled();
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
    await call('install');
    const args = sequence[0].args;
    expect(args).toContain('--ignore-scripts');
    expect(args).toContain('--no-env-file');
    expect(args[args.indexOf('--network-concurrency') + 1]).toBe('8');
    expect(args).not.toContain('--frozen-lockfile');
  });
  it('installer requests frozen mode only when an actual Bun lock exists', async () => {
    seedInstalled();
    fs.writeFileSync(path.join(dir, 'bun.lock'), '// owned fixture lock; no real package installation\n');
    await call('install');
    expect(sequence[0].args).toContain('--frozen-lockfile');
  });
  for (const firstKind of ['clone', 'install'] as const) {
    it(`${firstKind} lease holder survives an opposite-kind waiter abort without overlap`, async () => {
      if (firstKind === 'install') seedInstalled();
      holdFor(firstKind);
      try {
      const first = call(firstKind);
      // Attach a rejection observer immediately, but retain the real result below.
      void first.catch(() => {});
      await waitFor(() => marker('hold.started'));
      expect(marker('hold.done')).toBe(false);
      const { pid } = JSON.parse(fs.readFileSync(path.join(root, 'hold.started'), 'utf8'));
      const before = sequence.length;
      const entries = waitEntries;
      const controller = new AbortController();
      const second = call(firstKind === 'clone' ? 'install' : 'clone', { signal: controller.signal, timeoutMs: 500 });
      const rejected = expect(second).rejects.toMatchObject({ name: 'AbortError' });
      await waitFor(() => waitEntries > entries); // actual EEXIST wait-entry barrier
      expect(sequence.length, 'lease waiter must not start/adopt incomplete owned work').toBe(before);
      controller.abort();
      await rejected;
      expect(alive(pid)).toBe(true);
      expect(marker('hold.done')).toBe(false);
      expect(cleanupCalls).toEqual([]);
      fs.writeFileSync(path.join(root, 'release'), 'release lease holder\n');
      await first;
      expect(owned.size).toBe(0);
      } finally { fs.writeFileSync(path.join(root,'release'),'finally lease release'); await Promise.allSettled(pending); }
    }, 6000);
  }
});

// Additional current-export controls. These do not import a missing proposed helper.
describe('review successor deterministic ownership controls', () => {
  for (const kind of ['clone', 'install'] as const) {
    it(`${kind}: pre-abort and invalid budget do not enter filesystem discovery`, async () => {
      if (kind === 'install') seedInstalled();
      const entered: string[] = [];
      const spies = ['lstat', 'mkdir', 'realpath', 'access'].map((key) => {
        const original = (fs.promises as any)[key].bind(fs.promises);
        return vi.spyOn(fs.promises as any, key).mockImplementation((...args: any[]) => { entered.push(key); return original(...args); });
      });
      try {
        const controller = new AbortController(); controller.abort();
        await expect(call(kind, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
        await expect(call(kind, { timeoutMs: 0 })).rejects.toBeInstanceOf(RangeError);
        expect(entered).toEqual([]);
        expect(sequence).toEqual([]);
      } finally { for (const spy of spies) spy.mockRestore(); }
    });
  }
  for (const firstKind of ['clone', 'install'] as const) {
    it(`${firstKind}: queued opposite-kind success waits at an observed mkdir collision`, async () => {
      if (firstKind === 'install') seedInstalled(); holdFor(firstKind);
      const first = call(firstKind); let second: Promise<unknown> | undefined;
      try {
        await waitFor(() => marker('hold.started'));
        expect(marker('hold.done')).toBe(false);
        const before = sequence.length, entries = waitEntries;
        second = call(firstKind === 'clone' ? 'install' : 'clone');
        await waitFor(() => waitEntries > entries);
        expect(sequence.length).toBe(before);
        expect(marker('hold.done')).toBe(false);
        fs.writeFileSync(path.join(root, 'release'), 'queued-success');
        await first; await second;
        expect(owned.size).toBe(0);
        expect(fs.existsSync(leasePath())).toBe(false);
        expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
      } finally { fs.writeFileSync(path.join(root, 'release'), 'finally-release'); await Promise.allSettled([first, ...(second ? [second] : [])]); }
    }, 6000);
    it(`${firstKind}: a separate cooperating filesystem owner blocks work without stale stealing`, async () => {
      seedInstalled();
      const owner = real.spawn(FIXTURE_RUNTIME, fixtureArgs(FIXTURE, JSON.stringify({ root, dir, leaseOwner: true, guardMs: GUARD_MS })), { cwd: root, env: { SystemRoot: process.env.SystemRoot }, shell: false, stdio: 'ignore' });
      trackChild(owner); let work: Promise<unknown> | undefined;
      try {
        await waitFor(() => marker('cooperator.started'));
        const entries = waitEntries;
        work = call(firstKind);
        await waitFor(() => waitEntries > entries);
        expect(sequence).toEqual([]);
        expect(fs.readFileSync(path.join(leasePath(), '.dmrx-preparation-owner'), 'utf8')).toBe('separate-owned-process');
        fs.writeFileSync(path.join(root, 'cooperator.release'), 'release');
        await work;
        await waitFor(() => owned.size === 0);
        expect(fs.existsSync(leasePath())).toBe(false);
      } finally {
        fs.writeFileSync(path.join(root, 'cooperator.release'), 'finally');
        if(work) await Promise.allSettled([work]);
        await waitFor(() => owned.size === 0, 1800);
      }
    }, 6000);
  }
  it('shared deadline is spent across sequential Git commands, not reset per command', async () => {
    fakeClock = 0; clockAdvance = 3000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeClock);
    await expect(call('clone', { timeoutMs: 5000 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(sequence.map((s) => s.verb)).toEqual(['init', 'remote']);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(leasePath())).toBe(false);
  }, 10000);
  it('discovery spends the same deadline before command transport', async () => {
    seedInstalled(); fakeClock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeClock);
    const original = fs.promises.realpath.bind(fs.promises);
    const discovery = vi.spyOn(fs.promises, 'realpath').mockImplementation(async (target: any, options?: any) => {
      const result = await original(target, options);
      if (/bun(?:\.exe)?$/i.test(String(target))) fakeClock += 6000;
      return result;
    });
    try {
      await expect(call('install', { timeoutMs: 5000 })).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(sequence).toEqual([]);
      expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
      expect(fs.existsSync(leasePath())).toBe(false);
    } finally { discovery.mockRestore(); }
  });
  it('crash-retained leases are never stolen on age or recorded PID', async () => {
    seedInstalled(); fs.mkdirSync(leasePath());
    fs.writeFileSync(path.join(leasePath(), '.dmrx-preparation-owner'), 'crash-retained');
    const time = new Date(1); fs.utimesSync(leasePath(), time, time);
    await expect(call('install', { timeoutMs: 80 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(sequence).toEqual([]);
    expect(fs.readFileSync(path.join(leasePath(), '.dmrx-preparation-owner'), 'utf8')).toBe('crash-retained');
  });
  for (const change of ['marker', 'directory', 'parent', 'symlink'] as const) {
    it(`clone refuses destructive cleanup after owned ${change} replacement`, async () => {
      failVerb = 'fetch';
      mutateAfterVerb = 'fetch';
      mutateOwnedPath = () => {
        if (change === 'marker') fs.writeFileSync(path.join(dir, '.dmrx-preparation-owner'), 'different-owner');
        else if (change === 'parent') {
          const parent = path.dirname(dir); fs.renameSync(parent, parent + '-retained'); fs.mkdirSync(parent); fs.mkdirSync(dir);
          fs.writeFileSync(path.join(dir, 'operator-state'), 'preserve-replacement');
        } else {
          fs.renameSync(dir, dir + '-retained');
          if (change === 'symlink') fs.symlinkSync(dir + '-retained', dir, process.platform === 'win32' ? 'junction' : 'dir');
          else { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'operator-state'), 'preserve-replacement'); }
        }
      };
      await expect(call('clone')).rejects.toMatchObject({ name: 'CleanupError' });
      expect(fs.existsSync(dir)).toBe(true);
      expect(fs.existsSync(leasePath()) || fs.existsSync(path.dirname(dir) + '-retained')).toBe(true);
      if (change === 'directory' || change === 'parent') expect(fs.readFileSync(path.join(dir, 'operator-state'), 'utf8')).toBe('preserve-replacement');
    }, 6000);
  }
  for (const dangling of [false, true]) {
    it(`existing ${dangling ? 'dangling ' : ''}symlink is preserved with an explicit diagnostic`, async () => {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const target = path.join(root, 'operator-target');
      if (!dangling) { fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'operator-state'), 'preserved'); }
      fs.symlinkSync(target, dir, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(call('clone')).rejects.toThrow();
      expect(fs.lstatSync(dir).isSymbolicLink()).toBe(true);
      expect(sequence).toEqual([]);
      if (!dangling) expect(fs.readFileSync(path.join(target, 'operator-state'), 'utf8')).toBe('preserved');
    });
  }
  it('ordinary existing checkout needs no writable parent or lease creation', async () => {
    seedInstalled();
    const original = fs.promises.mkdir.bind(fs.promises);
    const denied = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: any[]) => {
      if (String(args[0]).startsWith(path.dirname(dir))) throw Object.assign(new Error('owned simulated read-only parent'), { code: 'EACCES' });
      return (original as any)(...args);
    });
    try {
      expect(await call('clone')).toEqual({ cloned: false, path: dir });
      expect(denied).not.toHaveBeenCalled(); expect(sequence).toEqual([]);
    } finally { denied.mockRestore(); }
  });
  it('a synchronous transport throw does not run a tool or delete existing install state', async () => {
    seedInstalled(); launchThrow = true;
    await expect(call('install')).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
    expect(owned.size).toBe(0);
  });
  if (process.platform === 'win32') {
    for (const failure of ['spawn', 'missing-receipt'] as const) {
      it(`Windows protocol ${failure} retains lease and checkout rather than claiming quiescence`, async () => {
        protocolFailure = failure;
        await expect(call('clone')).rejects.toMatchObject({ name: 'CleanupError' });
        expect(fs.existsSync(dir)).toBe(true);
        expect(fs.existsSync(leasePath())).toBe(true);
        expect(owned.size).toBe(0);
      }, 6000);
    }
    for (const rootValue of ['relative-root', 'D:\\redirected-root']) {
      it(`rejects unapproved system root ${rootValue} without command launch`, async () => {
        seedInstalled(); vi.stubEnv('SystemRoot', rootValue);
        await expect(call('install')).rejects.toThrow();
        expect(sequence).toEqual([]); expect(owned.size).toBe(0);
        expect(fs.existsSync(path.join(dir, 'package.json'))).toBe(true);
      });
    }
  }
});
