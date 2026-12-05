// PROPOSAL DIAGNOSTIC ONLY: imports the proposed exported lease, not baseline RED.
// Real owned scratch; deterministic OS EEXIST->ENOENT schedule at the fs boundary.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { coldStartBudget, coldStartLeasePath, withColdStartLease } from '../../services/server-manager/src/cold-start-work.js';
let root: string, dir: string, lease: string, entries: number, collisions: number, disappearances: number;
let tasks: Promise<unknown>[];
function run(options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  const task = withColdStartLease(dir, coldStartBudget(options, 1000), async () => { entries++; return 'owned-work'; });
  tasks.push(task); void task.catch(() => {}); return task;
}
function disappear(repeat = false, afterDisappearance: () => void = () => {}) {
  const mkdir = fs.promises.mkdir.bind(fs.promises), lstat = fs.promises.lstat.bind(fs.promises);
  let pending = false;
  vi.spyOn(fs.promises, 'mkdir').mockImplementation((async (...args: any[]) => {
    if (String(args[0]) === lease && (repeat || collisions === 0)) {
      await mkdir(lease); pending = true; collisions++;
      throw Object.assign(new Error('deterministic cooperating holder'), { code: 'EEXIST' });
    }
    return (mkdir as any)(...args);
  }) as typeof fs.promises.mkdir);
  vi.spyOn(fs.promises, 'lstat').mockImplementation((async (...args: any[]) => {
    if (String(args[0]) === lease && pending) {
      expect(fs.lstatSync(lease).isDirectory()).toBe(true);
      pending = false; await fs.promises.rmdir(lease); disappearances++; afterDisappearance();
      // Native lstat supplies actual ENOENT, not a synthetic successful result.
    }
    return (lstat as any)(...args);
  }) as typeof fs.promises.lstat);
}
beforeEach(() => {
  const scratch = process.env.DMRX_COLD_START_TEST_SCRATCH || process.env.TMPDIR;
  if (!scratch) throw new Error('owned scratch required');
  root = fs.mkdtempSync(path.join(scratch, 'cold-lease-v2-')); dir = path.join(root, 'parent', 'checkout');
  fs.mkdirSync(path.dirname(dir)); fs.writeFileSync(path.join(root, 'operator-state'), 'preserved');
  lease = coldStartLeasePath(dir); entries = 0; collisions = 0; disappearances = 0; tasks = [];
});
afterEach(async () => {
  await Promise.allSettled(tasks); vi.restoreAllMocks();
  expect(fs.readFileSync(path.join(root, 'operator-state'), 'utf8')).toBe('preserved');
  fs.rmSync(root, { recursive: true, force: false });
});
describe('v2 lease release race (proposal diagnostic)', () => {
  it('EEXIST then lstat ENOENT retries acquisition and runs work exactly once', async () => {
    disappear(); expect(await run()).toBe('owned-work');
    expect(collisions).toBe(1); expect(disappearances).toBe(1); expect(entries).toBe(1);
    expect(fs.existsSync(lease)).toBe(false);
  });
  it('abort during the disappearance race stops before any work or reacquisition', async () => {
    const controller = new AbortController(); disappear(false, () => controller.abort());
    await expect(run({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(collisions).toBe(1); expect(disappearances).toBe(1); expect(entries).toBe(0); expect(fs.existsSync(lease)).toBe(false);
  });
  it('repeated disappearance spends the original absolute deadline', async () => {
    let clock = 0; vi.spyOn(performance, 'now').mockImplementation(() => clock);
    disappear(true, () => { clock += 100; });
    await expect(run({ timeoutMs: 150 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(collisions).toBe(2); expect(disappearances).toBe(2); expect(entries).toBe(0); expect(fs.existsSync(lease)).toBe(false);
  });
  it('a parent replacement after disappearance is refused at the next acquisition', async () => {
    const parent = path.dirname(dir);
    disappear(false, () => { fs.renameSync(parent, parent + '-retained'); fs.mkdirSync(parent); fs.writeFileSync(path.join(parent, 'replacement'), 'preserve'); });
    await expect(run()).rejects.toMatchObject({ name: 'CleanupError' });
    expect(entries).toBe(0); expect(collisions).toBe(1); expect(fs.readFileSync(path.join(parent, 'replacement'), 'utf8')).toBe('preserve');
  });
  for (const code of ['EACCES', 'EIO', 'ENOTDIR']) {
    it(`non-ENOENT lstat ${code} propagates and preserves the other lease`, async () => {
      fs.mkdirSync(lease); fs.writeFileSync(path.join(lease, 'foreign-owner'), 'retain');
      const error = Object.assign(new Error('owned injected filesystem refusal'), { code });
      const lstat = fs.promises.lstat.bind(fs.promises);
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (...args: any[]) => {
        if (String(args[0]) === lease) throw error;
        return (lstat as any)(...args);
      }) as typeof fs.promises.lstat);
      await expect(run()).rejects.toBe(error); expect(entries).toBe(0);
      expect(fs.readFileSync(path.join(lease, 'foreign-owner'), 'utf8')).toBe('retain');
    });
  }
  for (const kind of ['file', 'symlink'] as const) {
    it(`${kind} collision remains an explicit refusal, not a retry or deletion`, async () => {
      const target = path.join(root, 'foreign'); fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'state'), 'preserve');
      if (kind === 'file') fs.writeFileSync(lease, 'foreign-file');
      else fs.symlinkSync(target, lease, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(run()).rejects.toThrow('Preparation lease path is not an ordinary directory'); expect(entries).toBe(0);
      expect(fs.lstatSync(lease).isSymbolicLink()).toBe(kind === 'symlink');
      expect(fs.readFileSync(path.join(target, 'state'), 'utf8')).toBe('preserve');
      if (kind === 'file') expect(fs.readFileSync(lease, 'utf8')).toBe('foreign-file');
    });
  }
  it('a live ordinary lease remains intact through waiter timeout', async () => {
    fs.mkdirSync(lease); fs.writeFileSync(path.join(lease, 'foreign-owner'), 'retain');
    await expect(run({ timeoutMs: 60 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(entries).toBe(0); expect(fs.readFileSync(path.join(lease, 'foreign-owner'), 'utf8')).toBe('retain');
  });
});
