// Explicit native Windows acceptance lane ONLY, not a baseline-defect RED lane.
// No mocks: real suspended CreateProcess -> Job assignment -> native tree drain.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coldStartBudget } from '../../../services/server-manager/src/cold-start-work.js';
import { spawn } from 'node:child_process';
import { windowsJobCommand, WINDOWS_JOB_SCRIPT, trustedWindowsPowerShell } from '../../../services/server-manager/src/cold-start-windows.js';
if (process.platform !== 'win32') throw new Error('This explicit native acceptance lane requires Windows');
const worker = fileURLToPath(new URL('./fixtures/cold-start-native-descendant.mjs', import.meta.url));
let root: string;
let tasks: Promise<unknown>[];
const exists = (name: string) => fs.existsSync(path.join(root, name));
async function wait(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 12_000;
  while (!predicate()) { if (performance.now() >= deadline) throw new Error('native owned barrier not reached'); await new Promise((r) => setTimeout(r, 10)); }
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
function launch(mode: string, signal?: AbortSignal, timeoutMs = 20_000) {
  const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
  const env = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home };
  const args = [...(/^bun(?:\.exe)?$/i.test(path.basename(process.execPath)) ? ['--no-env-file'] : []), worker, JSON.stringify({ root, mode })];
  const task = windowsJobCommand(process.execPath, args, root, env, coldStartBudget({ signal, timeoutMs }, timeoutMs));
  tasks.push(task); void task.catch(() => {}); return task;
}
beforeEach(() => {
  const scratch = process.env.DMRX_COLD_START_TEST_SCRATCH || process.env.TMPDIR;
  if(!scratch) throw new Error('owned scratch required');
  root = fs.mkdtempSync(path.join(scratch, 'cold-start-native-job-'));
  fs.writeFileSync(path.join(root, '.native-owner'), 'owned'); tasks=[];
});
afterEach(async () => {
  fs.writeFileSync(path.join(root, 'release'), 'finally release');
  const settled = await Promise.allSettled(tasks);
  const remaining: number[] = [];
  for(const name of ['leader.started', 'descendant.started']) if(exists(name)) {
    const pid = JSON.parse(fs.readFileSync(path.join(root,name),'utf8')).pid;
    if(alive(pid)) remaining.push(pid);
  }
  // NO PID killer fallback: a failed ownership assertion retains scratch for diagnosis.
  if(remaining.length) throw new Error(`Native Job cleanup unconfirmed; retained owned scratch ${root}`);
  if(settled.some((row) => row.status==='rejected' && (row.reason as Error).name==='CleanupError')) throw new Error(`Native ownership failure; retained scratch ${root}`);
  fs.rmSync(root, { recursive: true, force: false });
});
describe('native Windows lifetime-bound preparation Job', () => {
  for(const mode of ['zero-leader', 'nonzero-leader', 'hold-leader']) {
    it(`${mode}: no completion or release while an owned descendant remains`, async () => {
      const controller = new AbortController(); let settled=false;
      const task=launch(mode, controller.signal);
      void task.then(()=>{settled=true;},()=>{settled=true;});
      try {
        await wait(()=>exists('descendant.started'));
        if(mode==='zero-leader') {
          await wait(()=>exists('leader.exiting'));
          const pid=JSON.parse(fs.readFileSync(path.join(root,'descendant.started'),'utf8')).pid;
          expect(alive(pid)).toBe(true); expect(settled).toBe(false);
          fs.writeFileSync(path.join(root,'release'),'natural descendant drain');
          expect(await task).toBe(0);
        } else if(mode==='nonzero-leader') expect(await task).not.toBe(0);
        else { controller.abort(); await expect(task).rejects.toMatchObject({name:'AbortError'}); }
        const pid=JSON.parse(fs.readFileSync(path.join(root,'descendant.started'),'utf8')).pid;
        expect(alive(pid)).toBe(false);
      } finally { controller.abort(); fs.writeFileSync(path.join(root,'release'),'finally'); await Promise.allSettled([task]); }
    }, 35000);
  }
  it('leader-exit-before-abort still terminates the native Job, not a reused numeric PID', async () => {
    const controller=new AbortController(); const task=launch('zero-leader',controller.signal);
    try {
      await wait(()=>exists('leader.exiting') && exists('descendant.started'));
      const leader=JSON.parse(fs.readFileSync(path.join(root,'leader.started'),'utf8')).pid;
      await wait(()=>!alive(leader));
      controller.abort();
      await expect(task).rejects.toMatchObject({name:'AbortError'});
      expect(alive(JSON.parse(fs.readFileSync(path.join(root,'descendant.started'),'utf8')).pid)).toBe(false);
    } finally { controller.abort(); await Promise.allSettled([task]); }
  }, 35000);
  it('deadline kills and drains a real owned descendant without waiting for its fuse', async () => {
    const task=launch('hold-leader',undefined,12_000);
    await wait(()=>exists('descendant.started'));
    await expect(task).rejects.toMatchObject({name:'TimeoutError'});
    expect(exists('descendant.fuse')).toBe(false);
    expect(alive(JSON.parse(fs.readFileSync(path.join(root,'descendant.started'),'utf8')).pid)).toBe(false);
  }, 30000);
});

// Real native controller protocol; no managed command/JSON is ever delivered.
// Complements public-owner mock diagnostics; does not replace owned-child cases.
describe('native Windows first-frame no-launch confirmation', () => {
  for (const mode of ['pre-ready-cancel', 'pre-ready-eof', 'after-ready-cancel', 'after-ready-eof'] as const) {
    it(`${mode}: explicit NO-LAUNCH with no OWNED/QUIESCENT claim`, async () => {
      const launcher = await trustedWindowsPowerShell();
      const env = { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', HOME: root, USERPROFILE: root, TMP: root, TEMP: root };
      const child = spawn(launcher, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_JOB_SCRIPT, 'utf16le').toString('base64')], { cwd: root, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '', ended = false, timedOut = false;
      const end = () => { if (!ended) { ended = true; child.stdin.end(mode.endsWith('cancel') ? 'CANCEL\n' : undefined); } };
      const outcome = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      tasks.push(outcome); void outcome.catch(() => {});
      child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); if (mode.startsWith('after-ready') && output.replace(/\r/g, '').includes('READY\n')) end(); });
      if (mode.startsWith('pre-ready')) end();
      const fuse = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 25000);
      try {
        expect(await outcome).toBe(0); expect(timedOut).toBe(false);
        expect(output.replace(/\r/g, '').trim().split('\n')).toEqual(['READY', 'NO-LAUNCH']);
        expect(exists('leader.started')).toBe(false); expect(exists('descendant.started')).toBe(false);
      } finally { end(); await Promise.allSettled([outcome]); clearTimeout(fuse); }
    }, 35000);
  }
});
