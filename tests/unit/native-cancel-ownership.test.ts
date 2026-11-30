import { describe, expect, it, vi } from 'vitest';
import { ownAgentRun, cancelAgentRun, agentRunDeadline, waitForAgentRetry } from '../../apps/gateway/src/lib/agent-run-cancellation.js';

const binding = { tenantId: 'a', instanceId: 'one', agentDefinitionId: 'definition', conversationId: 'same-token' };
describe('native run cancellation ownership', () => {
  it('never crosses tenant, sibling instance or definition even when the conversation token is identical', () => {
    const first = ownAgentRun(binding);
    const others = [ownAgentRun({ ...binding, tenantId: 'b' }), ownAgentRun({ ...binding, instanceId: 'two' }), ownAgentRun({ ...binding, agentDefinitionId: 'other-definition' })];
    try {
      expect(cancelAgentRun(binding)).toBe(true);
      expect(first.signal.aborted).toBe(true);
      expect(others.map(o => o.signal.aborted)).toEqual([false, false, false]);
    } finally { first.dispose(); others.forEach(o => o.dispose()); }
  });
  it('latches cancellation for already accepted queued turns, but not a future explicit turn', () => {
    const one = ownAgentRun(binding), queued = ownAgentRun(binding);
    expect(cancelAgentRun(binding)).toBe(true);
    expect(one.signal.aborted).toBe(true); expect(queued.signal.aborted).toBe(true);
    one.dispose(); queued.dispose(); one.dispose();
    expect(cancelAgentRun(binding)).toBe(false);
    const later = ownAgentRun(binding);
    expect(later.signal.aborted).toBe(false); later.dispose();
  });
  it('disposes its own deadline timer and parent listener without aborting an unrelated operation', async () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController(); const remove = vi.spyOn(parent.signal, 'removeEventListener');
      const owned = agentRunDeadline(parent.signal, 25);
      owned.dispose(); parent.abort(); await vi.advanceTimersByTimeAsync(100);
      expect(owned.signal.aborted).toBe(false); expect(remove).toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('interrupts tool/provider retry waits and removes the pending timer', async () => {
    vi.useFakeTimers();
    try {
      const owner = new AbortController(); const pending = waitForAgentRetry(10000, owner.signal);
      const outcome = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      owner.abort(new DOMException('cancelled', 'AbortError')); await outcome;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
