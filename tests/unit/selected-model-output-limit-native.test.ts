import { appendFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/client';
import { Router } from '@dmr-x/router';
import { CohereAdapter } from '@dmr-x/adapters';
import type { ProviderModel } from '@dmr-x/core';
import { openIsolatedTestDb } from './isolated-db.js';
import { hashApiKey, hashApiKeyWithSalt } from '../../packages/utils/src/crypto.js';
import { agentRegistryService } from '@dmr-x/agent-registry';
import { billingService } from '@dmr-x/billing';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';

const tools = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../../apps/gateway/src/routes/tools.routes.js', () => ({
  getRegisteredToolDefinitions: () => [{ type: 'function', function: { name: 'echo', parameters: { type: 'object', properties: {} } } }],
  normalizeAllowedTools: (v: unknown) => v ?? [], cleanupSandboxDir: () => {},
  executeToolCall: (...args: unknown[]) => tools.execute(...args),
}));
const db = await openIsolatedTestDb('dmrx-model-caps-');
process.env.DMRX_LOCAL_MODE = 'false';
const { authMiddleware } = await import('../../apps/gateway/src/middleware/auth.middleware.js');
const { agentRoutes } = await import('../../apps/gateway/src/routes/agent.routes.js');
const { agentChatRoutes } = await import('../../apps/gateway/src/routes/agent-chat.routes.js');
const { createDMRXMcpServer } = await import('../../services/mcp-server/src/server.js');

const models = [ ['command-a-03-2025', 8192], ['command-r7b-12-2024', 4096], ['invented-fixture-small', 257] ] as const;
const candidate = (index: number): ProviderModel => ({ providerId: 'caps-provider', providerName: 'owned',
  modelId: models[index]![0], maxOutputTokens: models[index]![1], modality: 'llm', intelligenceLayer: 'executor',
  capabilityTier: 'balanced', capabilities: ['tool_use'], costPerInputToken: 0, costPerOutputToken: 0,
  costPerImage: 0, qualityScore: .9, isHealthy: true, contextLength: 999999, pricingTier: 'free' });
let app: FastifyInstance, upstream: Server, base: string, providerOrigin: string;
let client: Client, mcp: ReturnType<typeof createDMRXMcpServer>, instanceId: string;
let router: Router, adapter: CohereAdapter;
let step = 0;
let payloads: Array<{ model: string; max_tokens: number; messages: unknown[] }> = [];
const reserve = vi.fn(), settle = vi.fn(), attempts = vi.fn(), measured = vi.fn(), release = vi.fn();
const key = 'synthetic-model-caps-key';
const nativeFetch = globalThis.fetch;
let oldKey: string | undefined;
function transportPair(): [Parameters<Client['connect']>[0], Parameters<Client['connect']>[0]] {
  const a: any = { start: async () => {}, close: async () => { a.onclose?.(); b.onclose?.(); }, send: async (m: unknown) => { queueMicrotask(() => b.onmessage?.(m)); } };
  const b: any = { start: async () => {}, close: async () => { b.onclose?.(); a.onclose?.(); }, send: async (m: unknown) => { queueMicrotask(() => a.onmessage?.(m)); } };
  return [a,b];
}
beforeAll(async () => {
  oldKey = process.env.DMRX_MCP_AGENT_API_KEY;
  db.db.prepare('INSERT INTO tenants (id, name) VALUES (?, ?)').run('caps-owner', 'caps-owner');
  db.db.prepare('INSERT INTO api_keys (id, tenant_id, key_hash, key_lookup_hash, role) VALUES (?, ?, ?, ?, ?)')
    .run('caps-key', 'caps-owner', hashApiKeyWithSalt(key), hashApiKey(key), 'developer');
  db.db.prepare('INSERT INTO providers (id, name, adapter_type, base_url) VALUES (?, ?, ?, ?)')
    .run('caps-provider', 'owned', 'cohere', 'http://127.0.0.1');
  for (const [model, cap] of models) db.db.prepare(`INSERT INTO model_profiles
    (id,provider_id,model_id,display_name,modality,intelligence_layer,max_output_tokens,context_window,input_cost_per_1k,output_cost_per_1k)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(model,'caps-provider',model,model,'llm','executor',cap,999999,0,0);
  const definition = await agentRegistryService.createDefinition('caps-owner', { name: 'cap coder', preferredModel: 'owned/auto',
    systemPrompt: 'Use only the owned echo tool.', allowedTools: ['echo'], skillNudgeInterval: 0 } as any);
  const instance = await agentRegistryService.createInstance('caps-owner', { agentDefinitionId: definition.id, accessScope: 'private' } as any);
    expect(instance).not.toBeNull();
    instanceId = instance!.id;
  vi.spyOn(billingService, 'getModelPricing').mockReturnValue({ providerId: 'caps-provider', modelId: 'auto', inputPricePer1kTokens: 0, outputPricePer1kTokens: 0 } as any);
  upstream = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const payload = JSON.parse(body); payloads.push(payload);
    const limit = models.find(([id]) => id === payload.model)?.[1];
    if (!limit || payload.max_tokens > limit) { res.writeHead(400); res.end(JSON.stringify({ message: 'TOO_MANY_TOKENS owned fixture' })); return; }
    const terminal = payload.model === models[2][0];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: { role: 'assistant', content: terminal ? [{ type: 'text', text: 'three bounded turns completed' }] : [],
      ...(terminal ? {} : { tool_calls: [{ id: 'echo-' + payloads.length, type: 'function', function: { name: 'echo', arguments: JSON.stringify({ step: payloads.length }) } }] }) },
      finish_reason: terminal ? 'COMPLETE' : 'TOOL_CALL', usage: { tokens: { input_tokens: 3, output_tokens: 2 } } }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  providerOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  adapter = new CohereAdapter(); await adapter.initialize({ baseUrl: providerOrigin, apiKey: 'synthetic-owned' });
  const quotaBoundary = { filterByQuota: async (candidates: ProviderModel[]) => candidates, checkQuota: async () => {}, beginInferenceAttempt: async (...args: unknown[]) => {
    attempts(...args); return { settle: async (...args: unknown[]) => { measured(...args); }, release: async () => { release(); } };
  } };
  router = new Router({ enableDecomposition: false, freeTierStrategy: 'free_only', quotaService: quotaBoundary as any });
  const actualRoute = router.route.bind(router);
  vi.spyOn(router, 'route').mockImplementation(async (...args) => {
    try { return await actualRoute(...args); }
    catch (error) {
      if (process.env.DMRX_CAPS_RECEIPT) appendFileSync(process.env.DMRX_CAPS_RECEIPT,
        JSON.stringify({ diagnostic: true, error: String(error), details: (error as {details?:unknown}).details, payloads })+'\n');
      throw error;
    }
  });
  router.setAdapterExecutor(createGatewayAdapterExecutor(() => adapter, createModelOutputLimitResolver(db.db)));
  app = Fastify(); app.decorate('router', router);
  app.decorate('quotaService', { reserveAgentRun: reserve, settleAgentHold: settle, releaseAgentHold: async () => {} });
  await authMiddleware(app); await app.register(agentRoutes, { prefix: '/v1' }); await app.register(agentChatRoutes, { prefix: '/v1' });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
  vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const origin = new URL(input instanceof Request ? input.url : String(input)).origin;
    if (origin !== base && origin !== providerOrigin) throw new Error('External egress blocked');
    return nativeFetch(input, init);
  }));
  process.env.DMRX_MCP_AGENT_API_KEY = key;
  mcp = createDMRXMcpServer({ gatewayUrl: base, allowedTools: ['dmrx_agent_*'] }); await mcp.ready;
  client = new Client({ name: 'model-cap-test', version: '1.0.0' });
  const [ct,st] = transportPair(); await mcp.server.connect(st); await client.connect(ct);
});
beforeEach(() => {
  step=0; payloads=[]; reserve.mockReset(); settle.mockReset(); attempts.mockReset(); measured.mockReset(); release.mockReset(); tools.execute.mockReset();
  router.setCandidates([candidate(0)]);
  reserve.mockResolvedValue({ ok: true, holdId: 'owned-run-hold' });
  tools.execute.mockImplementation(async () => {
    step++; router.setCandidates([candidate(step)]);
    return { tool_call_id: 'echo-' + step, tool_name: 'echo', result: 'owned tool finished' };
  });
});
afterAll(async () => {
  await client?.close(); await mcp?.server.close(); await app?.close();
  upstream?.closeAllConnections(); await new Promise<void>(r => upstream?.close(() => r()));
  await adapter?.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  if (oldKey === undefined) delete process.env.DMRX_MCP_AGENT_API_KEY; else process.env.DMRX_MCP_AGENT_API_KEY=oldKey;
  await db.close();
});
function proveRun(callerCap: number, steps: number) {
  expect(payloads.map(p => [p.model,p.max_tokens])).toEqual(models.map(([model,cap]) => [model,Math.min(cap,callerCap)]));
  expect(tools.execute).toHaveBeenCalledTimes(2);
  expect(reserve.mock.calls[0]![2]).toBe(callerCap*steps);
  expect(settle).toHaveBeenCalledTimes(1); expect(settle.mock.calls[0]![1]).toMatchObject({ tokens: 15 });
  expect(attempts).toHaveBeenCalledTimes(3); expect(measured).toHaveBeenCalledTimes(3); expect(release).not.toHaveBeenCalled();
  for (const call of attempts.mock.calls) {
    expect(call[3].max_tokens).toBe(Math.min(callerCap,models.find(([id])=>id===call[2])![1])); // per-attempt admission matches the physical cap; whole-run hold above stays conservative
    expect(call[4].externalAccounting).toBe(true); // owning run hold, not a second tenant debit
  }
  expect(measured.mock.calls.map(c => c[0].usage.total_tokens)).toEqual([5,5,5]);
  if (process.env.DMRX_CAPS_RECEIPT) appendFileSync(process.env.DMRX_CAPS_RECEIPT, JSON.stringify({
    test: expect.getState().currentTestName, callerCap, payloads, reserve: reserve.mock.calls, settle: settle.mock.calls,
    attempts: attempts.mock.calls.map(c => ({ provider: c[1], model: c[2], cap: c[3].max_tokens, externalAccounting: c[4].externalAccounting })),
  })+'\n');
}
describe('registered native route and MCP continue through actual selected model HTTP caps', () => {
  it('native chat reroutes each tool continuation with actual catalog limits and one conservative whole-run hold', async () => {
    const response = await app.inject({ method: 'POST', url: `/v1/agents/${instanceId}/chat`,
      headers: { authorization: `Bearer ${key}` }, payload: { messages: [{ role: 'user', content: 'perform fixture task' }], maxTokens: 32000, maxSteps: 4 } });
    expect(response.statusCode, response.body).toBe(200); expect(response.json()).toMatchObject({ content: 'three bounded turns completed', totalTokens: 15, status: 'completed' });
    proveRun(32000,4);
  });
  it.each([32000,128])('MCP SDK named agent preserves caller cap %i across three actual-model turns', async cap => {
    const listing = await client.listTools(); expect(listing.tools.map(t => t.name)).toContain('dmrx_agent_cap_coder');
    const result = await client.callTool({ name: 'dmrx_agent_cap_coder', arguments: { task: 'perform fixture task', maxTokens: cap } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const actual = JSON.parse((result.content as Array<{type: string; text: string}>).find(c => c.type==='text')!.text);
    expect(actual.content).toBe('three bounded turns completed'); expect(actual.instanceId).toBe(instanceId);
    proveRun(cap,6);
  });
});
