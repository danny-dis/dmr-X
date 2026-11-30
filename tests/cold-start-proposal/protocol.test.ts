// PROPOSAL DIAGNOSTIC ONLY: requires proposed modules; not current-candidate RED.
// Public windowsJobCommand and lease execute unchanged. Only OS transport and
// trusted-launcher realpath are controlled; this is NOT native Job acceptance.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
const bridge = vi.hoisted(() => ({ spawn: null as null | ((...args: any[]) => any) }));
vi.mock('node:child_process', () => ({ spawn: (...args: any[]) => bridge.spawn!(...args) }));
import { windowsJobCommand } from '../../services/server-manager/src/cold-start-windows.js';
import { coldStartBudget, coldStartLeasePath, withColdStartLease } from '../../services/server-manager/src/cold-start-work.js';
let child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill: ReturnType<typeof vi.fn> };
let input: string, closed: boolean, tasks: Promise<unknown>[], roots: string[];
let spawned: Promise<void>, notifySpawn: () => void;
function close(code = 0) { if (!closed) { closed = true; child.emit('close', code); } }
function receipt(text: string) { child.stdout.write(text); }
function start(controller: AbortController, options: { lease?: string; check?: () => void } = {}) {
  const base = coldStartBudget({ signal: controller.signal, timeoutMs: 1000 }, 1000);
  const budget = options.check ? { ...base, check: options.check } : base;
  const run = () => windowsJobCommand('C:\\owned\\tool.exe', ['literal argument'], 'C:\\owned', { HOME: 'C:\\owned' }, budget);
  const task = options.lease ? withColdStartLease(options.lease, base, run) : run();
  tasks.push(task); void task.catch(() => {}); return task;
}
function scratch() {
  const parent = process.env.DMRX_COLD_START_TEST_SCRATCH || process.env.TMPDIR;
  if (!parent) throw new Error('owned scratch required');
  const root = fs.mkdtempSync(path.join(parent, 'cold-protocol-v2-')); roots.push(root); return path.join(root, 'checkout');
}
beforeEach(() => {
  vi.useFakeTimers(); input = ''; closed = false; tasks = []; roots = [];
  spawned = new Promise((resolve) => { notifySpawn = resolve; });
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR']) vi.stubEnv(key, 'C:\\Windows');
  const realpath = fs.promises.realpath.bind(fs.promises);
  vi.spyOn(fs.promises, 'realpath').mockImplementation((async (target: any, options?: any) => {
    if (String(target).toLowerCase() === 'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe') return target;
    return realpath(target, options);
  }) as typeof fs.promises.realpath);
  bridge.spawn = (command, args, opts) => {
    expect(command.toLowerCase()).toBe('c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe');
    expect(opts.shell).toBe(false); expect(opts.stdio).toEqual(['pipe', 'pipe', 'ignore']);
    expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(Buffer.from(args[4], 'base64').toString('utf16le')).toContain('AssignProcessToJobObject');
    child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(() => { close(null as any); return true; }) });
    child.stdin.on('data', (chunk) => { input += chunk.toString(); }); notifySpawn(); return child;
  };
});
afterEach(async () => {
  const failures: unknown[] = [];
  try { if (child && !closed) close(70); await Promise.allSettled(tasks); expect(vi.getTimerCount()).toBe(0); }
  catch (error) { failures.push(error); }
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); bridge.spawn = null;
  for (const root of roots) fs.rmSync(root, { recursive: true, force: false });
  if (failures.length) throw new AggregateError(failures, 'protocol fixture cleanup failed');
});
describe('v2 explicit no-launch ownership protocol (proposal diagnostic)', () => {
  for (const reason of ['abort', 'timeout'] as const) {
    it(`delayed READY ${reason}: confirmed NO-LAUNCH releases lease and permits subsequent work`, async () => {
      const controller = new AbortController(), dir = scratch();
      const task = start(controller, { lease: dir }); await spawned;
      if (reason === 'abort') controller.abort(); else await vi.advanceTimersByTimeAsync(1000);
      expect(input).toBe('CANCEL\n'); expect(child.stdin.writableEnded).toBe(true);
      receipt('READY\nNO-LAUNCH\n'); close();
      await expect(task).rejects.toMatchObject({ name: reason === 'abort' ? 'AbortError' : 'TimeoutError' });
      expect(child.kill).not.toHaveBeenCalled(); expect(input).toBe('CANCEL\n');
      expect(fs.existsSync(coldStartLeasePath(dir))).toBe(false);
      let entries = 0;
      expect(await withColdStartLease(dir, coldStartBudget({}, 1000), async () => { entries++; return 17; })).toBe(17);
      expect(entries).toBe(1); expect(fs.existsSync(coldStartLeasePath(dir))).toBe(false);
    });
  }
  it('after READY before launch: abort at the public budget boundary sends no JSON', async () => {
    const controller = new AbortController(); let checks = 0;
    const task = start(controller, { check: () => { if (++checks === 3) { controller.abort(); throw Object.assign(new Error('abort'), { name: 'AbortError' }); } } });
    await spawned; receipt('READY\n'); expect(checks).toBe(3); expect(input).toBe('CANCEL\n');
    receipt('NO-LAUNCH\n'); close(); await expect(task).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('immediately after launch delivery: NO-LAUNCH cannot waive sent-launch ambiguity', async () => {
    const controller = new AbortController(), dir = scratch(); const task = start(controller, { lease: dir });
    await spawned; receipt('READY\n'); expect(JSON.parse(input.trim()).app).toBe('C:\\owned\\tool.exe');
    controller.abort(); expect(input.endsWith('\nCANCEL\n')).toBe(true);
    receipt('NO-LAUNCH\n'); close(); await expect(task).rejects.toMatchObject({ name: 'CleanupError' });
    expect(fs.existsSync(coldStartLeasePath(dir))).toBe(true);
  });
  it('launched owned work waits for QUIESCENT even after cancellation', async () => {
    const controller = new AbortController(); const task = start(controller); await spawned;
    receipt('READY\nOWNED:123\n'); let settled = false; void task.then(() => { settled = true; }, () => { settled = true; });
    controller.abort(); await Promise.resolve(); expect(settled).toBe(false);
    receipt('QUIESCENT:1\n'); close(); await expect(task).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('valid OWNED followed by EOF without QUIESCENT retains the lease', async () => {
    const controller = new AbortController(), dir = scratch(); const task = start(controller, { lease: dir }); await spawned;
    receipt('READY\nOWNED:123\n'); controller.abort(); close();
    await expect(task).rejects.toMatchObject({ name: 'CleanupError' });
    expect(fs.existsSync(coldStartLeasePath(dir))).toBe(true);
  });
  it('healthy owned zero exit still requires the owned and quiescent receipts', async () => {
    const task = start(new AbortController()); await spawned; receipt('READY\nOWNED:123\nQUIESCENT:0\n'); close();
    expect(await task).toBe(0); expect(input.split('\n').filter(Boolean)).toHaveLength(1);
  });
  for (const output of ['', 'READY\n', 'READY\nOWNED:123\n', 'READY\nQUIESCENT:0\n', 'NO-LAUNCH\n', 'READY\nNO-LAUNCH\nNO-LAUNCH\n']) {
    it(`missing or invalid confirmation retains lease: ${JSON.stringify(output)}`, async () => {
      const controller = new AbortController(), dir = scratch(); const task = start(controller, { lease: dir }); await spawned;
      controller.abort(); receipt(output); close(); await expect(task).rejects.toMatchObject({ name: 'CleanupError' });
      expect(fs.existsSync(coldStartLeasePath(dir))).toBe(true);
    });
  }
  it('a confirmed receipt followed by nonzero launcher close is still unconfirmed ownership', async () => {
    const controller = new AbortController(); const task = start(controller); await spawned; controller.abort();
    receipt('READY\nNO-LAUNCH\n'); close(70); await expect(task).rejects.toMatchObject({ name: 'CleanupError' });
  });
  it('no startup confirmation exhausts cleanup allowance without pretending quiescence', async () => {
    const controller = new AbortController(); const task = start(controller); await spawned; controller.abort();
    await vi.advanceTimersByTimeAsync(5000); await expect(task).rejects.toMatchObject({ name: 'CleanupError' });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });
});
