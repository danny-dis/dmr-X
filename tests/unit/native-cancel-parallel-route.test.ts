import { ProviderError } from '@dmr-x/core';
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

it('REQUIRED native route retains capacity-one admission through parallel fallback losing cleanup', async () => {
 mode='headers';
 const router=(app as any).router;
 const cohort=router.getCandidates()[0];
 router.setCandidates(['fixture','first','second'].map(providerId=>({...cohort,providerId,providerName:providerId})));
 const originalRoute=router.route.bind(router);
 // Force a deterministic same-model multi-provider cohort after the real route's admission.
 router.route=(request:any, options:any)=>originalRoute({...request,model:'model'},options);
 const adapter=new CohereAdapter();await adapter.initialize({baseUrl:origin,apiKey:'fixture'});
 const selected=createGatewayAdapterExecutor(()=>adapter);
 let release!:()=>void,cleanupEntered!:()=>void,returned=false;
 const gate=new Promise<void>(r=>release=r),enteredCleanup=new Promise<void>(r=>cleanupEntered=r);
 router.setAdapterExecutor({execute:async(p:string,m:string,request:any)=>{
  if(p==='fixture')throw new ProviderError('synthetic primary failure',p,500,false);
  try{return await selected.execute(p,m,request);}finally{if(p==='second'){cleanupEntered();await gate;}}
 }});
 const pending=chat('parallel-cancel').then(async response=>({status:response.status,body:await response.json()})).finally(()=>returned=true);
 try{
  await within((async()=>{while(requests<2)await new Promise(r=>setTimeout(r,5));})());
  expect((await cancel('parallel-cancel')).status).toBe(200);await within(enteredCleanup);await new Promise(r=>setTimeout(r,70));
  const recovery=await chat('recovery'); const recoveryBody=await recovery.json();
  if (process.env.DMRX_CANCEL_HTTP_RECEIPT) appendFileSync(process.env.DMRX_CANCEL_HTTP_RECEIPT,JSON.stringify({returnedBeforeCleanup:returned,recoveryStatus:recovery.status,recoveryBody,settlements:f.settle.mock.calls.length,requests})+'\n');
  expect(returned).toBe(false);expect(recovery.status).toBe(429);
 }finally{release();await pending;}
});
