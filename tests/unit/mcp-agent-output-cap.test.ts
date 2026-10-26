import { describe, beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/client';
import { openIsolatedTestDb } from './isolated-db.js';

const f = vi.hoisted(() => ({ loop: vi.fn(), list: vi.fn(), pricing: vi.fn(), reserve: vi.fn() }));
vi.mock('../../apps/gateway/src/routes/agent-chat-loop.js', async original => ({
  ...await original<Record<string, unknown>>(), runAgentChatLoop: (...args: any[]) => f.loop(...args),
}));
vi.mock('@dmr-x/agent-registry', async original => ({
  ...await original<Record<string, unknown>>(), agentRegistryService: {
    listInstances: (...args: any[]) => f.list(...args),
    getDefinition: async () => ({ id: 'shared-def', name: 'shared assistant', description: 'synthetic task', allowedTools: [], preferredModel: 'fixture/model', tags: [] }),
  },
}));
vi.mock('@dmr-x/agent-runtime', async original => ({
  ...await original<Record<string, unknown>>(), agentRuntimeService: {
    buildSystemPrompt: async () => 'Synthetic task only', resolveModel: () => 'fixture/model', createExecution: async () => ({}),
  },
}));
vi.mock('@dmr-x/billing', async original => ({
  ...await original<Record<string, unknown>>(), billingService: {
    getModelPricing: (...args: any[]) => f.pricing(...args), recordUsage: async () => ({}),
  },
}));

// Real SDK protocol over an owned in-memory duplex; no remote MCP or providers.
function transportPair(): [Parameters<Client['connect']>[0], Parameters<Client['connect']>[0]] {
  const a: any = { start: async () => {}, close: async () => { a.onclose?.(); b.onclose?.(); }, send: async (message: any) => { queueMicrotask(() => b.onmessage?.(message)); } };
  const b: any = { start: async () => {}, close: async () => { b.onclose?.(); a.onclose?.(); }, send: async (message: any) => { queueMicrotask(() => a.onmessage?.(message)); } };
  return [a, b];
}
let db: Awaited<ReturnType<typeof openIsolatedTestDb>>;
let app: FastifyInstance;
let client: Client;
let mcp: Pick<ReturnType<typeof import('../../services/mcp-server/src/server.js')['createDMRXMcpServer']>, 'server' | 'ready'>;
let base: string;
const payloads: any[] = [];
let originalFetch: typeof fetch;
let oldKey: string | undefined;

// Load the large factory in module setup, not a timed runtime hook. Open the
// disposable DB first because the MCP module defensively initializes it.
db = await openIsolatedTestDb('dmrx-mcp-output-');
const { createDMRXMcpServer } = process.env.DMRX_TEST_COMPILED_MCP === '1'
  ? await import('../../services/mcp-server/dist/server.js')
  : await import('../../services/mcp-server/src/server.js');
const { agentDispatchRoutes } = await import('../../apps/gateway/src/routes/agent-dispatch.routes.js');

beforeAll(async () => {
  oldKey = process.env.DMRX_MCP_AGENT_API_KEY;
  process.env.DMRX_MCP_AGENT_API_KEY = 'synthetic-fixture-key';
  app = Fastify();
  app.decorate('router', { getCandidates: () => [] });
  app.decorate('quotaService', { reserveAgentRun: (...args: any[]) => f.reserve(...args), settleAgentHold: async () => {}, releaseAgentHold: async () => {} });
  app.addHook('preHandler', async (request) => { (request as any).tenant = { id: 'cap-tenant', name: 'fixture' }; });
  app.get('/v1/agents', async () => ({ items: [{ id: 'private-coder', name: 'private coder' }], total: 1 }));
  await app.register(agentDispatchRoutes, { prefix: '/v1' });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
  originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    if (url.origin !== base) throw new Error('Non-owned egress blocked: ' + url.origin);
    if (url.pathname === '/v1/agentic/dispatch') payloads.push(JSON.parse(String(init?.body)));
    return originalFetch(input, init);
  }));
  mcp = createDMRXMcpServer({ gatewayUrl: base, allowedTools: ['dmrx_agent_private_coder'] });
  await mcp.ready;
  client = new Client({ name: 'cap-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = transportPair();
  await mcp.server.connect(serverTransport);
  await client.connect(clientTransport);
});
afterAll(async () => {
  await client?.close(); await mcp?.server.close(); await app?.close(); vi.unstubAllGlobals();
  if (oldKey === undefined) delete process.env.DMRX_MCP_AGENT_API_KEY; else process.env.DMRX_MCP_AGENT_API_KEY = oldKey;
  await db?.close();
});
beforeEach(() => {
  payloads.length = 0; f.loop.mockReset(); f.reserve.mockReset();
  f.list.mockResolvedValue({ items: [{ id: 'shared-instance', agentDefinitionId: 'shared-def', status: 'active' }] });
  f.pricing.mockReturnValue({ providerId: 'fixture', modelId: 'model', inputPricePer1kTokens: 0, outputPricePer1kTokens: 0 });
  f.reserve.mockResolvedValue({ ok: true, holdId: 'fixture-hold' });
  f.loop.mockResolvedValue({ lastResponseText: 'synthetic output', totalTokensUsed: 2, totalPromptTokens: 1, totalCompletionTokens: 1, totalCost: 0, allSteps: [], finalUsage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, stepsCompleted: 1, budgetExceeded: false, terminationReason: 'stop', completed: true });
});

describe('MCP named-tool output budget reaches real dispatch ingress', () => {
  it('supplies a bounded 4096 default rather than the 32000 server ceiling', async () => {
    const response = await client.callTool({ name: 'dmrx_agent_private_coder', arguments: { task: 'Synthetic task' } });
    expect(response.isError).not.toBe(true);
    expect(payloads).toEqual([{ task: 'Synthetic task', run: true, maxTokens: 4096 }]);
    expect(f.loop).toHaveBeenCalledTimes(1);
    expect(f.loop.mock.calls[0][0].body.maxTokens).toBe(4096);
    expect(f.reserve).toHaveBeenCalledTimes(1);
    expect(f.reserve.mock.calls[0][2]).toBe(4096 * f.loop.mock.calls[0][0].maxSteps);
  });

  it.each([128, 2400, 8192])('advertises and preserves explicit caller cap %i', async maxTokens => {
    const listing = await client.listTools();
    const tool = listing.tools.find(t => t.name === 'dmrx_agent_private_coder');
    expect(tool?.inputSchema.properties).toHaveProperty('maxTokens');
    const response = await client.callTool({ name: 'dmrx_agent_private_coder', arguments: { task: 'Synthetic task', maxTokens } });
    expect(response.isError).not.toBe(true);
    expect(payloads[0].maxTokens).toBe(maxTokens);
    expect(f.loop.mock.calls[0][0].body.maxTokens).toBe(maxTokens);
  });

  it.each([0, -1, 1.5, '4096'])('rejects invalid cap %s at SDK validation before dispatch', async maxTokens => {
    const response = await client.callTool({ name: 'dmrx_agent_private_coder', arguments: { task: 'Synthetic task', maxTokens } });
    expect(response.isError).toBe(true);
    expect(payloads).toEqual([]); expect(f.loop).not.toHaveBeenCalled();
  });

  it('uses the bounded default for direct dispatch with an omitted cap too', async () => {
    const response = await app.inject({ method: 'POST', url: '/v1/agentic/dispatch', payload: { task: 'Synthetic task', run: true } });
    expect(response.statusCode).toBe(200);
    expect(f.loop.mock.calls[0][0].body.maxTokens).toBe(4096);
  });

  it('retains tenant/shared visibility and exposes the separate named-target gap', async () => {
    await client.callTool({ name: 'dmrx_agent_private_coder', arguments: { task: 'Synthetic task', maxTokens: 128 } });
    expect(f.list).toHaveBeenLastCalledWith('cap-tenant', { status: 'active', accessScope: 'shared' });
    // Known gap, not a named-agent success: advertised private coder is NOT selected.
    expect(f.loop.mock.calls[0][0].agentDefinition.id).toBe('shared-def');
    expect(f.loop.mock.calls[0][0].agentDefinition.id).not.toBe('private-coder');
  });
});
