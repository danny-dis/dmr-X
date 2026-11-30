import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ db: undefined as any, releases: [] as Array<() => void>, jobs: new Map<string, any>() }));
vi.mock('@dmr-x/db', () => ({ getDb: () => state.db }));
vi.mock('@dmr-x/utils', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@dmr-x/agent-runtime', () => ({ jobStore: { listJobs: () => [], listTasks: () => [], getJob: (tenantId: string, id: string) => { const job = state.jobs.get(id); return job?.tenantId === tenantId ? job : null; } } }));
vi.mock('../../apps/gateway/src/lib/job-runner.js', () => ({ createTaskExecutor: vi.fn(), driveJob: () => new Promise(resolve => state.releases.push(() => resolve({ state: 'complete' }))) }));
let queues: any[];
beforeEach(() => { state.db = new DatabaseSync(':memory:'); state.jobs.clear(); state.releases = []; queues = []; vi.resetModules(); });
afterEach(async () => { for (const q of queues) await q.shutdown(0); state.releases.forEach(release => release()); await new Promise(resolve => setTimeout(resolve, 20)); state.db.close(); });
async function queue() { vi.resetModules(); const { jobQueue } = await import('../../apps/gateway/src/lib/job-queue.js'); queues.push(jobQueue); return jobQueue; }
function job(id: string, tenantId = 'owner') { state.jobs.set(id, { id, tenantId, status: 'intake' }); }
it('recovers acknowledged intake jobs waiting behind occupied slots after restart', async () => {
  for (const id of ['active-1', 'active-2', 'waiting']) job(id);
  const first = await queue();
  for (const id of ['active-1', 'active-2', 'waiting']) expect(first.enqueue('owner', id).accepted).toBe(true);
  expect(first.stats().queued).toBe(1);
  await first.shutdown(0);
  const restarted = await queue();
  expect(restarted.recoverInterrupted(['owner'])).toBe(3);
  expect(restarted.isQueued('waiting')).toBe(true);
  expect(restarted.recoverInterrupted(['owner'])).toBe(0);
});
it('does not resurrect a dequeued waiting job or recover a different tenant', async () => {
  for (const id of ['active-1', 'active-2', 'cancelled']) job(id);
  const first = await queue();
  for (const id of ['active-1', 'active-2', 'cancelled']) first.enqueue('owner', id);
  expect(first.dequeue('cancelled')).toBe(true);
  await first.shutdown(0);
  const restarted = await queue();
  expect(restarted.recoverInterrupted(['outsider'])).toBe(0);
  expect(restarted.recoverInterrupted(['owner'])).toBe(2);
  expect(restarted.isQueued('cancelled')).toBe(false);
});
