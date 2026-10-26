import type { FastifyReply, FastifyRequest } from 'fastify';

export interface AgentRunBinding {
  tenantId: string;
  instanceId: string;
  agentDefinitionId: string;
  conversationId: string;
}

export interface AgentRunOwner {
  signal: AbortSignal;
  dispose(): void;
}
export interface AgentRunDeadline extends AgentRunOwner {
  abort(reason: unknown): void;
}

// Tokens are not globally authoritative: all four persisted owner fields are
// required. Multiple accepted/queued turns of the same session are cancelled
// together; a later explicit chat/resume receives a fresh owner.
const runs = new Map<string, Set<AbortController>>();
const keyOf = (binding: AgentRunBinding) => JSON.stringify([
  binding.tenantId, binding.instanceId, binding.agentDefinitionId, binding.conversationId,
]);

export function ownAgentRun(binding: AgentRunBinding, request?: FastifyRequest, reply?: FastifyReply): AgentRunOwner {
  const key = keyOf(binding);
  const controller = new AbortController();
  const owners = runs.get(key) ?? new Set<AbortController>();
  owners.add(controller); runs.set(key, owners);
  const disconnected = () => {
    if (!reply?.raw.writableEnded) controller.abort(new DOMException('Caller disconnected', 'AbortError'));
  };
  request?.raw.once('aborted', disconnected);
  reply?.raw.once('close', disconnected);
  if (request?.raw.aborted || reply?.raw.destroyed) disconnected();
  let disposed = false;
  return {
    signal: controller.signal,
    dispose() {
      if (disposed) return;
      disposed = true;
      request?.raw.off('aborted', disconnected);
      reply?.raw.off('close', disconnected);
      owners.delete(controller);
      if (runs.get(key) === owners && owners.size === 0) runs.delete(key);
    },
  };
}

/** Authorization must be established against the persisted binding first. */
export function cancelAgentRun(binding: AgentRunBinding): boolean {
  const owners = runs.get(keyOf(binding));
  if (!owners?.size) return false;
  for (const controller of owners) controller.abort(new DOMException('Agent run cancelled', 'AbortError'));
  return true;
}

/** Cancellation owns transport lifetime; never detach an unfinished operation. */
export function agentRunDeadline(parent: AbortSignal | undefined, timeoutMs: number): AgentRunDeadline {
  const controller = new AbortController();
  const forward = () => controller.abort(parent?.reason);
  if (parent?.aborted) forward();
  else parent?.addEventListener('abort', forward, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Agent run deadline exceeded', 'TimeoutError')), timeoutMs);
  return { signal: controller.signal, abort: (reason: unknown) => controller.abort(reason),
    dispose() { clearTimeout(timer); parent?.removeEventListener('abort', forward); } };
}

export async function waitForAgentRetry(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = () => { signal?.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}
