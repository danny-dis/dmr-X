import { createHash } from 'node:crypto';

type Definition = { id: string; name: string; description?: string };
type GatewayResponse = { ok: boolean; status: number; json: any };
type Gateway = {
  get(path: string): Promise<GatewayResponse>;
  post(path: string, body: unknown): Promise<GatewayResponse>;
};

/** Bound the complete provider-facing identifier, not just its readable slug.
 * Reserve readable singleton names before assigning collision suffixes so a
 * hash-like literal name can never overwrite another definition's binding. */
export function namedAgentBindings(definitions: Definition[]): Map<string, Definition> {
  const prefix = 'dmrx_agent_';
  const maxNameLength = 64;
  const groups = new Map<string, Map<string, Definition>>();
  for (const def of definitions) {
    if (typeof def?.id !== 'string' || !def.id || typeof def.name !== 'string' || !def.name) continue;
    const slug = def.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'agent';
    if (!groups.has(slug)) groups.set(slug, new Map());
    groups.get(slug)!.set(def.id, def);
  }
  const desired = new Map<string, Definition>();
  const suffixed: Array<{ slug: string; definition: Definition }> = [];
  const orderedGroups = [...groups].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  for (const [slug, defs] of orderedGroups) {
    const orderedDefinitions = [...defs.values()].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    if (defs.size === 1 && prefix.length + slug.length <= maxNameLength) {
      desired.set(`${prefix}${slug}`, orderedDefinitions[0]);
    } else {
      for (const definition of orderedDefinitions) suffixed.push({ slug, definition });
    }
  }
  for (const { slug, definition } of suffixed) {
    const digest = createHash('sha256').update(definition.id).digest('hex').slice(0, 16);
    for (let collision = 0; ; collision++) {
      const suffix = collision === 0 ? digest : `${digest}_${collision.toString(36)}`;
      const stem = slug.slice(0, Math.max(0, maxNameLength - prefix.length - suffix.length - 1));
      const name = `${prefix}${stem}_${suffix}`;
      // Check final names globally: digest truncation is not a uniqueness proof.
      if (!desired.has(name)) {
        desired.set(name, definition);
        break;
      }
    }
  }
  return desired;
}

/**
 * Definition identity is supplied only by registration, never tool arguments.
 * Discovery is owner-scoped today; recheck that same policy at invocation.
 * Only an existing caller-owned active deployment is eligible. Do not deploy,
 * resolve by name, or fall back to the intent dispatcher when unavailable.
 */
export async function callNamedAgent(
  definitionId: string,
  params: { task: string; run?: boolean; maxTokens?: number },
  gateway: Gateway,
): Promise<Record<string, unknown>> {
  const encoded = encodeURIComponent(definitionId);
  const definition = await gateway.get(`/v1/agents/${encoded}`);
  if (!definition.ok || definition.json?.id !== definitionId) {
    throw new Error(`Named agent is not available to this caller (HTTP ${definition.status}); check the tenant key and agent read permission.`);
  }
  const deployments = await gateway.get(`/v1/agents/${encoded}/instances`);
  if (!deployments.ok || !Array.isArray(deployments.json?.items)) {
    throw new Error(`Cannot list authorized deployments for the named agent (HTTP ${deployments.status}).`);
  }
  const instances = deployments.json.items.filter((i: any) =>
    i.agentDefinitionId === definitionId && i.status === 'active' &&
    ['ready', 'running'].includes(i.lifecycleState) &&
    typeof i.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(i.id),
  ).sort((a: any, b: any) => a.id.localeCompare(b.id));
  const instance = instances[0];
  if (!instance) {
    throw new Error('Named agent has no active authorized deployment. Deploy or resume this agent explicitly; no other agent was run.');
  }
  const suggestedUrl = `/v1/agents/${encodeURIComponent(instance.id)}/chat`;
  if (params.run === false) {
    return { matched: true, executed: false, definitionId, instanceId: instance.id, subagent: definition.json.name, suggestedUrl };
  }
  const result = await gateway.post(suggestedUrl, {
    // Preserve the named tool's former six-turn dispatch budget. Native chat
    // still applies its server ceiling and atomically reserves cap x turns.
    messages: [{ role: 'user', content: params.task }], stream: false, maxSteps: 6, maxTokens: params.maxTokens ?? 4096,
  });
  if (!result.ok) {
    throw new Error(`Named agent execution rejected (HTTP ${result.status}); check deployment state, model policy and quota. No fallback agent was run.`);
  }
  if (result.json?.agentInstanceId !== instance.id) {
    throw new Error('Gateway returned an unexpected agent identity; refusing to label it as the named agent.');
  }
  return {
    subagent: result.json.agentName, definitionId, instanceId: result.json.agentInstanceId,
    content: result.json.content, model: result.json.model, usage: result.json.usage,
    status: result.json.status, completed: result.json.completed, terminationReason: result.json.terminationReason,
  };
}
