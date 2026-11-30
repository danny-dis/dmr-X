import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { windowsJobCommand } from './cold-start-windows.js';

export interface ColdStartWorkOptions { signal?: AbortSignal; timeoutMs?: number }
export function coldStartError(name: string, message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause }); error.name = name; return error;
}
export function coldStartBudget(options: ColdStartWorkOptions, defaultMs: number) {
  if (options.signal?.aborted) throw coldStartError('AbortError', 'Preparation aborted');
  const timeout = options.timeoutMs ?? defaultMs;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 300_000) throw new RangeError('Preparation timeout must be positive and at most 300000 ms');
  const deadline = performance.now() + timeout;
  return {
    signal: options.signal,
    remaining: () => Math.max(0, deadline - performance.now()),
    check() {
      if (options.signal?.aborted) throw coldStartError('AbortError', 'Preparation aborted');
      if (performance.now() >= deadline) throw coldStartError('TimeoutError', 'Preparation timed out');
    },
  };
}
type Budget = ReturnType<typeof coldStartBudget>;

/** A PATH entry is an operator trust grant, but CWD/relative entries are not. */
export async function coldStartExecutable(name: 'git' | 'bun', budget: Budget): Promise<string> {
  budget.check();
  const candidates: string[] = [];
  if (name === 'bun' && /^bun(?:\.exe)?$/i.test(path.basename(process.execPath))) candidates.push(process.execPath);
  for (const entry of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
    const clean = entry.replace(/^"|"$/g, '');
    if (clean && path.isAbsolute(clean)) candidates.push(path.join(clean, process.platform === 'win32' ? `${name}.exe` : name));
  }
  for (const candidate of candidates) {
    budget.check();
    try {
      const canonical = await fs.promises.realpath(candidate); budget.check();
      const stat = await fs.promises.stat(canonical); budget.check();
      if (!stat.isFile()) continue;
      await fs.promises.access(canonical, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); budget.check();
      return canonical;
    } catch (error) {
      budget.check();
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  throw new Error(`Approved absolute ${name} executable not found`);
}
export const coldStartBun = (budget: Budget) => coldStartExecutable('bun', budget);

/** POSIX process groups are cooperative containment, not a hostile-code sandbox.
 * Never kill a group after the leader is known exited: retain the lease if group
 * members remain. ESRCH from a zero-signal probe is an absence observation, not
 * a successful kill. Escaping sessions/remote process creation are out of scope.
 */
async function posixCommand(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, budget: Budget): Promise<number> {
  budget.check();
  let child: ChildProcess;
  try { child = spawn(command, args, { cwd, env, shell: false, detached: true, stdio: 'ignore' }); }
  catch { throw new Error('Preparation command could not start'); }
  let failed = false, cancellation: Error | undefined, ambiguous = false;
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => { failed = true; }); child.once('close', (code) => resolve(code));
  });
  const cancel = (error: Error) => {
    if (cancellation) return;
    cancellation = error;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { ambiguous = true; child.kill('SIGKILL'); }
    }
  };
  const abort = () => cancel(coldStartError('AbortError', 'Preparation aborted'));
  budget.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => cancel(coldStartError('TimeoutError', 'Preparation timed out')), budget.remaining());
  if (budget.signal?.aborted) abort();
  try {
    const code = await closed;
    if (child.pid) {
      try { process.kill(-child.pid, 0); ambiguous = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') ambiguous = true; }
    }
    if (ambiguous) throw coldStartError('CleanupError', 'Preparation process group not quiescent; retain lease');
    if (cancellation) throw cancellation;
    budget.check();
    if (failed || code === null) throw new Error('Preparation command failed');
    return code;
  } finally { clearTimeout(timer); budget.signal?.removeEventListener('abort', abort); }
}
export async function coldStartCommand(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv, label: string, budget: Budget): Promise<void> {
  budget.check();
  const code = process.platform === 'win32'
    ? await windowsJobCommand(command, args, cwd ?? env.HOME!, env, budget)
    : await posixCommand(command, args, cwd ?? env.HOME!, env, budget);
  if (code !== 0) throw new Error(`${label} failed (exit ${code})`);
}

export interface ColdStartDirectoryIdentity { dev: number; ino: number; parentReal: string; parentDev: number; parentIno: number }
export async function coldStartDirectoryIdentity(dir: string): Promise<ColdStartDirectoryIdentity> {
  const parent = path.dirname(dir);
  const parentStat = await fs.promises.lstat(parent);
  const parentReal = await fs.promises.realpath(parent);
  const stat = await fs.promises.lstat(dir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || stat.isSymbolicLink() || !stat.isDirectory()
    || path.dirname(await fs.promises.realpath(dir)) !== parentReal) throw coldStartError('CleanupError', 'Preparation path identity refused');
  return { dev: stat.dev, ino: stat.ino, parentReal, parentDev: parentStat.dev, parentIno: parentStat.ino };
}
export async function verifyOwnedColdStartDirectory(dir: string, identity: ColdStartDirectoryIdentity, token: string): Promise<void> {
  const now = await coldStartDirectoryIdentity(dir);
  const marker = path.join(dir, '.dmrx-preparation-owner');
  const markerStat = await fs.promises.lstat(marker);
  if (Object.keys(identity).some((key) => now[key as keyof ColdStartDirectoryIdentity] !== identity[key as keyof ColdStartDirectoryIdentity])
    || !markerStat.isFile() || markerStat.isSymbolicLink() || await fs.promises.readFile(marker, 'utf8') !== token) {
    throw coldStartError('CleanupError', 'Preparation ownership changed; refusing cleanup');
  }
}
export async function removeOwnedColdStartDirectory(dir: string, identity: ColdStartDirectoryIdentity, token: string): Promise<void> {
  try { await verifyOwnedColdStartDirectory(dir, identity, token); await fs.promises.rm(dir, { recursive: true, force: false }); }
  catch (cause) { throw coldStartError('CleanupError', 'Preparation cleanup requires manual recovery', cause); }
}

/** Existing ordinary checkout is no-write adoption only if no cooperating owner.
 * Symlinks/dangling symlinks/non-directories get a preservation diagnostic. */
export async function coldStartExisting(dir: string, budget: Budget): Promise<boolean> {
  budget.check();
  try {
    const stat = await fs.promises.lstat(dir); budget.check();
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Existing preparation path is not an ordinary checkout directory; preserved');
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
export function coldStartLeasePath(dir: string): string { return path.join(path.dirname(dir), `.${path.basename(dir)}-preparation.lock`); }
export async function coldStartLeasePresent(dir: string, budget: Budget): Promise<boolean> {
  budget.check();
  try { await fs.promises.lstat(coldStartLeasePath(dir)); budget.check(); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** Both preparation methods/instances/processes share atomic mkdir ownership.
 * No stale lease stealing or PID/age heuristics. Waiters only cancel themselves.
 * Every ordinary cleanup failure becomes CleanupError and preserves the lease.
 */
export async function withColdStartLease<T>(dir: string, budget: Budget, work: (env: NodeJS.ProcessEnv, token: string) => Promise<T>): Promise<T> {
  budget.check();
  const parent = path.dirname(dir);
  await fs.promises.mkdir(parent, { recursive: true }); budget.check();
  const parentReal = await fs.promises.realpath(parent); budget.check();
  const parentStat = await fs.promises.lstat(parent); budget.check();
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error('Preparation parent must be an ordinary directory');
  const lease = coldStartLeasePath(dir);
  for (;;) {
    budget.check();
    // Recheck the parent during wait, not just before destructive cleanup.
    const now = await fs.promises.lstat(parent); budget.check();
    if (now.dev !== parentStat.dev || now.ino !== parentStat.ino || now.isSymbolicLink() || await fs.promises.realpath(parent) !== parentReal) throw coldStartError('CleanupError', 'Preparation parent changed');
    budget.check();
    try { await fs.promises.mkdir(lease); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let existing: Awaited<ReturnType<typeof fs.promises.lstat>>;
      try { existing = await fs.promises.lstat(lease); }
      catch (cause) {
        // A cooperating holder may release between mkdir(EEXIST) and lstat.
        // Retry only disappearance; the loop rechecks parent identity/budget.
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        budget.check(); continue;
      }
      budget.check();
      if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error('Preparation lease path is not an ordinary directory; preserved');
      // Event-loop yielding plus independently cancellable wait. No holder authority.
      await new Promise<void>((resolve) => {
        const wake = () => { clearTimeout(timer); budget.signal?.removeEventListener('abort', wake); resolve(); };
        const timer = setTimeout(wake, Math.min(25, budget.remaining()));
        budget.signal?.addEventListener('abort', wake, { once: true });
        if (budget.signal?.aborted) wake();
      });
    }
  }
  // Failure during ownership initialization retains the newly created lease.
  let identity: ColdStartDirectoryIdentity;
  const token = crypto.randomUUID();
  try {
    identity = await coldStartDirectoryIdentity(lease);
    await fs.promises.writeFile(path.join(lease, '.dmrx-preparation-owner'), token, { flag: 'wx', mode: 0o600 });
  } catch (cause) { throw coldStartError('CleanupError', 'Could not establish preparation lease ownership', cause); }
  let value: T | undefined, primary: unknown, didFail = false;
  try {
    budget.check();
    const home = path.join(lease, 'home');
    await fs.promises.mkdir(home); budget.check();
    const temp = path.join(home, 'tmp'); await fs.promises.mkdir(temp); budget.check();
    const emptyConfig = path.join(home, '.npmrc');
    await fs.promises.writeFile(emptyConfig, '', { flag: 'wx', mode: 0o600 }); budget.check();
    // Explicit allowlist; no inherited agent/provider/admin/encryption/npm options.
    const env: NodeJS.ProcessEnv = {
      PATH: (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter((entry) => path.isAbsolute(entry.replace(/^"|"$/g, ''))).join(path.delimiter),
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
      NPM_CONFIG_USERCONFIG: emptyConfig, NPM_CONFIG_GLOBALCONFIG: emptyConfig, NPM_CONFIG_IGNORE_SCRIPTS: 'true',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: home,
      GIT_CONFIG_KEY_2: 'protocol.allow', GIT_CONFIG_VALUE_2: 'never',
      GIT_CONFIG_KEY_3: 'protocol.https.allow', GIT_CONFIG_VALUE_3: 'always',
    };
    // The public configured remote supports HTTPS only on this credentialless path.
    // Explicit per-command protocol.https.allow overrides the deny-by-default policy.
    if (process.platform === 'win32') { env.SystemRoot = 'C:\\Windows'; env.WINDIR = 'C:\\Windows'; }
    budget.check();
    await verifyOwnedColdStartDirectory(lease, identity, token); budget.check();
    value = await work(env, token);
  } catch (error) { primary = error; didFail = true; }
  if ((primary as Error | undefined)?.name === 'CleanupError') throw primary;
  try { await removeOwnedColdStartDirectory(lease, identity, token); }
  catch (cleanup) { throw coldStartError('CleanupError', 'Preparation lease cleanup failed', didFail ? new AggregateError([primary, cleanup]) : cleanup); }
  if (didFail) throw primary;
  return value as T;
}
