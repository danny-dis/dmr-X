import Fastify, { type FastifyInstance } from 'fastify';
import { createServer as httpServer, type Server } from 'node:http';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentConcurrencyGuard } from '../../apps/gateway/src/middleware/agent-concurrency.middleware.js';

const f = vi.hoisted(() => ({ sessions: new Map<string, any>(), tools: vi.fn(), settle: vi.fn(), release: vi.fn(), records: vi.fn(), admission: vi.fn() }));
vi.mock('@dmr-x/agent-runtime', () => ({
  agentRuntimeService: {
    loadContext: async (instanceId: string, tenantId: string) => ({ instanceId, tenantId,
      definition: { id: 'def-' + instanceId, name: 'fixture', tenantId, allowedTools: ['echo'], preferredModel: 'fixture/model', modelTier: 'executor' },
      instance: { id: instanceId, agentDefinitionId: 'def-' + instanceId, configOverride: {} } }),
    resolveModel: () => 'fixture/model', buildSystemPrompt: async () => 'Use only fixture tools.',
    markInstanceReady: async () => {}, createExecution: (...args: any[]) => { f.records(...args); return { id: 'execution' }; },
    recordExecution: async () => {}, evaluateExecution: async () => {},
    classifyProviderError: () => ({ retryable: true, reason: 'fixture' }), resolveFallbackModel: () => 'fixture/model',
  },
  agentSessionStore: {
    locks: new Map(), get: (tenant: string, id: string) => f.sessions.get(tenant + ':' + id),
    claim: (row: any) => {
      const key = row.tenantId + ':' + row.conversationId;
      if (!f.sessions.has(key)) f.sessions.set(key, { agentInstanceId: row.instanceId, agentDefinitionId: row.agentDefinitionId,
        state: { id: row.conversationId, messages: [], status: 'in_progress', createdAt: 1, updatedAt: 1 }, metadata: {} });
      const existing = f.sessions.get(key);
      return { outcome: 'owned', owner: { tenantId: row.tenantId, agentInstanceId: existing?.agentInstanceId ?? row.instanceId, agentDefinitionId: existing?.agentDefinitionId ?? row.agentDefinitionId } };
    },
    getOwnership: (conversationId: string) => {
      for (const [key, row] of f.sessions.entries()) {
        if (row.state?.id === conversationId || key.endsWith(':' + conversationId)) {
          return { tenantId: key.split(':')[0], agentInstanceId: row.agentInstanceId, agentDefinitionId: row.agentDefinitionId };
        }
      }
      return null;
    },
    upsert: (row: any) => { const key = row.tenantId + ':' + row.conversationId;
      f.sessions.set(key, { ...f.sessions.get(key), ...row, agentInstanceId: row.instanceId }); return { updated: true }; },
    persistRunSteps: () => {}, listForInstance: () => [],
  },
}));
vi.mock('@dmr-x/billing', () => ({ billingService: {
  getModelPricing: async () => ({ providerId: 'fixture', modelId: 'model', inputPricePer1kTokens: 0, outputPricePer1kTokens: 0 }),
  recordUsage: async () => {},
} }));
vi.mock('../../apps/gateway/src/routes/tools.routes.js', () => ({
  getRegisteredToolDefinitions: () => [{ type: 'function', function: { name: 'echo', parameters: { type: 'object', properties: {} } } }],
  normalizeAllowedTools: (v: any) => v ?? [], cleanupSandboxDir: () => {},
  executeToolCall: (...args: any[]) => f.tools(...args),
}));
import { agentChatRoutes } from '../../apps/gateway/src/routes/agent-chat.routes.js';
import { Router } from '@dmr-x/router';
import { CohereAdapter } from '@dmr-x/adapters';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';

let app: FastifyInstance, upstream: Server, origin: string, base: string;
let entered: Promise<void>, close: Promise<void>, enter: () => void, closed: () => void;
let completed = 0, requests = 0;
let events: any[] = [];
const headers = { authorization: 'Bearer synthetic-a', 'content-type': 'application/json' };
const chat = (id: string, stream = false, signal?: AbortSignal) => fetch(base + '/v1/agents/one/chat', { method: 'POST', headers, signal,
  body: JSON.stringify({ conversationId: id, messages: [{ role: 'user', content: id }], maxSteps: 3, maxTokens: 100, stream }) });
const cancel = async (id: string, h: Record<string, string> = { authorization: headers.authorization }, instance = 'one') => {
  events.push({ event: 'cancel_sent', at: performance.now(), instance });
  const response = await fetch(base + `/v1/agents/${instance}/chat/${id}/cancel`, { method: 'POST', headers: Object.fromEntries(Object.entries(h).filter(([key]) => key !== 'content-type')) });
  events.push({ event: 'cancel_response', at: performance.now(), status: response.status }); return response;
};
const within = async <T>(p: Promise<T>, ms = 1200): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('owned connection did not close after cancellation')), ms); })]); }
  finally { clearTimeout(timer!); }
};
let mode: 'headers' | 'body' | 'tool' | 'retry' = 'headers';
beforeEach(async () => {
  f.sessions.clear(); vi.clearAllMocks(); completed = 0; requests = 0;
  f.admission.mockReset(); events = [];
  entered = new Promise(resolve => { enter = resolve; }); close = new Promise(resolve => { closed = resolve; });
  upstream = httpServer(async (req, res) => {
    requests++; let text = ''; for await (const c of req) text += c;
    const data = JSON.parse(text); const recovery = JSON.stringify(data.messages).includes('recovery');
    if (mode === 'retry' && !recovery) { res.writeHead(503); res.end('owned retry fixture'); enter(); return; }
    const output = JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: recovery ? 'recovered' : 'must not complete' }],
      ...(recovery ? {} : { tool_calls: [{ id: 'late-tool', type: 'function', function: { name: 'echo', arguments: '{}' } }] }) },
      finish_reason: recovery ? 'COMPLETE' : 'TOOL_CALL', usage: { tokens: { input_tokens: 3, output_tokens: 2 } } });
    if (recovery || mode === 'tool') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(output); return; }
    if (mode === 'body') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); }
    const timer = setTimeout(() => { completed++; if (mode === 'body') res.end(output.slice(1)); else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(output); } }, 3500);
    res.on('close', () => { events.push({ event: 'provider_connection_closed', at: performance.now() }); clearTimeout(timer); closed(); });
    events.push({ event: 'provider_request_started', at: performance.now() }); enter();
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  origin = `http://127.0.0.1:${(upstream.address() as any).port}`;
  const adapter = new CohereAdapter(); await adapter.initialize({ baseUrl: origin, apiKey: 'synthetic-local-fixture' });
  const router = new Router({ enableDecomposition: false, enableResponseCache: false } as any);
  router.setCandidates([{ providerId: 'fixture', providerName: 'fixture', modelId: 'model', modality: 'llm', intelligenceLayer: 'executor',
    capabilityTier: 'executor', capabilities: ['tool_use'], contextLength: 128000, costPerInputToken: 0, costPerOutputToken: 0,
    avgLatencyMs: 10, qualityScore: 0.9, isHealthy: true, pricingTier: 'free' } as any]);
  router.setAdapterExecutor(createGatewayAdapterExecutor(() => adapter));
  app = Fastify({ logger: false }); app.decorate('router', router);
  app.decorate('quotaService', {
    reserveAgentRun: async (_tenant: string, _provider: string, _tokens: number, _cost: number, opts: any) => { await f.admission(); return { ok: true, holdId: opts.requestId }; },
    settleAgentHold: (...args: any[]) => { f.settle(...args); }, releaseAgentHold: (...args: any[]) => { f.release(...args); },
    checkQuota: async () => {}, recordUsage: async () => {},
  });
  app.addHook('onRequest', async (request, reply) => {
    const key = request.headers.authorization;
    if (key !== 'Bearer synthetic-a' && key !== 'Bearer synthetic-b') return reply.code(401).send({ error: 'Unauthorized' });
    (request as any).tenant = { id: key.endsWith('-a') ? 'a' : 'b', name: 'synthetic' };
  });
  const guard = createAgentConcurrencyGuard({ defaultLimit: 1 });
  app.addHook('preHandler', (request, reply, done) => { if (!guard.guard(request, reply)) return; done(); });
  await app.register(agentChatRoutes, { prefix: '/v1' });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterEach(async () => {
  if (process.env.DMRX_CANCEL_HTTP_RECEIPT) appendFileSync(process.env.DMRX_CANCEL_HTTP_RECEIPT,
    JSON.stringify({ test: expect.getState().currentTestName, events, requests, upstreamCompleted: completed,
      toolCalls: f.tools.mock.calls.length, settlements: f.settle.mock.calls, releases: f.release.mock.calls,
      sessions: [...f.sessions.entries()].map(([id, row]) => ({ id, status: row.status, stateStatus: row.state.status, statusReason: row.statusReason, metadata: row.metadata })) }) + '\n');
  upstream?.closeAllConnections(); app?.server.closeAllConnections(); await app?.close(); await new Promise<void>(resolve => upstream?.close(() => resolve()));
});

describe('native HTTP cancellation physically owns provider work', () => {
  it.each(['headers', 'body'] as const)('closes delayed %s, suppresses tools and recovers the occupied admission slot', async (phase) => {
    mode = phase;
    const active = chat('cancel-me'); await entered;
    expect((await chat('blocked')).status).toBe(429);
    expect((await cancel('cancel-me', {})).status).toBe(401);
    expect((await cancel('cancel-me', { authorization: 'Bearer synthetic-b' })).status).toBe(404);
    expect((await cancel('cancel-me', headers, 'two')).status).toBe(404);
    const accepted = await cancel('cancel-me'); expect(accepted.status).toBe(200);
    await within(close);
    const response = await within(active); const result: any = await response.json();
    expect(result).toMatchObject({ status: 'interrupted', cancelled: true });
    expect(result.usage_incomplete).toBe(true);
    expect(f.sessions.get('a:cancel-me')).toMatchObject({ status: 'interrupted', state: { status: 'interrupted' } });
    expect(f.tools).not.toHaveBeenCalled(); expect(completed).toBe(0); expect(requests).toBe(1);
    expect(f.settle).toHaveBeenCalledTimes(1); expect(f.release).not.toHaveBeenCalled();
    const recovered = await chat('recovery'); expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ status: 'completed', content: 'recovered' });
    expect((await cancel('cancel-me')).status).toBe(200);
    expect(f.sessions.get('a:cancel-me').status).toBe('interrupted');
  });

  it('keeps admission until an already-started non-cooperative tool actually finishes, retaining its evidence and usage exactly once', async () => {
    mode = 'tool';
    let started!: () => void, finish!: () => void;
    const toolStarted = new Promise<void>(resolve => { started = resolve; });
    const toolDone = new Promise<void>(resolve => { finish = resolve; });
    f.tools.mockImplementation(async () => { started(); await toolDone; return { tool_call_id: 'late-tool', tool_name: 'echo', result: 'actual completed effect' }; });
    const active = chat('tool-cancel'); await within(toolStarted);
    try {
      expect((await cancel('tool-cancel')).status).toBe(200);
      expect((await chat('must-still-be-blocked')).status).toBe(429);
      expect(f.settle).not.toHaveBeenCalled();
    } finally { finish(); }
    const result: any = await (await within(active)).json();
    expect(result).toMatchObject({ status: 'interrupted', cancelled: true, totalTokens: 5 });
    expect(result.usage_incomplete).toBeUndefined();
    expect(result.all_steps[0].tool_results[0].result).toBe('actual completed effect');
    expect(requests).toBe(1); expect(f.tools).toHaveBeenCalledTimes(1);
    expect(f.settle).toHaveBeenCalledTimes(1);
    expect(f.settle.mock.calls[0][1]).toMatchObject({ tokens: 5 });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.records.mock.calls[0][8]).toBe('error');
    const recovered = await chat('recovery'); expect(((await recovered.json()) as any).content).toBe('recovered');
  });

  it('interrupts the real adapter retry backoff without another model attempt', async () => {
    mode = 'retry';
    const active = chat('retry-cancel'); await entered;
    expect((await cancel('retry-cancel')).status).toBe(200);
    const result: any = await (await within(active)).json();
    expect(result).toMatchObject({ status: 'interrupted', cancelled: true });
    expect(requests).toBe(1); expect(f.tools).not.toHaveBeenCalled();
  });

  it('cancels the native stream and persists interrupted rather than completed-success', async () => {
    mode = 'body'; const pending = chat('stream-cancel', true); await entered;
    expect((await cancel('stream-cancel')).status).toBe(200); await within(close);
    const text = await (await within(pending)).text();
    expect(text).toContain('event: done'); expect(text).toContain('"cancelled":true');
    expect(text).not.toContain('"status":"completed"');
    expect(f.sessions.get('a:stream-cancel').statusReason).toBe('cancelled');
    expect(f.tools).not.toHaveBeenCalled();
  });

  it('latches a cancellation admitted during preflight before any provider dispatch', async () => {
    let entered!: () => void, proceed!: () => void;
    const inPreflight = new Promise<void>(r => { entered = r; }); const gate = new Promise<void>(r => { proceed = r; });
    f.admission.mockImplementation(async () => { entered(); await gate; });
    const active = chat('before-start'); await inPreflight;
    try { expect((await cancel('before-start')).status).toBe(200); } finally { proceed(); }
    const result: any = await (await within(active)).json();
    expect(result).toMatchObject({ status: 'interrupted', cancelled: true });
    expect(requests).toBe(0); expect(f.tools).not.toHaveBeenCalled();
    expect(result.usage_incomplete).toBeUndefined();
  });

  it('treats cancel of a finished success as an idempotent no-op', async () => {
    const response = await chat('recovery'); expect(((await response.json()) as any).status).toBe('completed');
    const before = JSON.stringify(f.sessions.get('a:recovery'));
    expect((await cancel('recovery')).status).toBe(200);
    expect(JSON.stringify(f.sessions.get('a:recovery'))).toBe(before);
  });

  it('propagates caller disconnect to the owned upstream body and terminal checkpoint', async () => {
    mode = 'body'; const controller = new AbortController();
    const active = chat('disconnect', false, controller.signal).catch(() => undefined); await entered;
    controller.abort(); await within(close); await active;
    await within((async () => { while (f.sessions.get('a:disconnect')?.status !== 'interrupted') await new Promise(r => setTimeout(r, 5)); })());
    expect(f.tools).not.toHaveBeenCalled(); expect(completed).toBe(0);
  });
});
