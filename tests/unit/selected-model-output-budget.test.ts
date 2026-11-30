import { createServer } from 'node:http';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import type { UnifiedRequest } from '@dmr-x/core';
import { AnthropicAdapter } from '@dmr-x/adapters';
import { Router } from '@dmr-x/router';
import { QuotaService } from '@dmr-x/quota';
import { InMemoryCapacityStore } from '../../services/quota/src/capacity-manager.js';
import { buildDimension, buildVector } from '../../services/quota/src/quota-vector.js';
import { RegistryService } from '../../services/registry/src/registry.service.js';
import { openIsolatedTestDb } from './isolated-db.js';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';

const db = await openIsolatedTestDb('dmrx-caps-review-');
const receipt = process.env.DMRX_CAPS_RECEIPT;
const pid = 'review-uuid', mid = 'actual', tenant = 'review-tenant';
let adapter: AnthropicAdapter;
let seen: Array<{ model: string; max_tokens: number; activeHold: number }> = [];
const upstream = createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += String(chunk);
  const p = JSON.parse(body) as { model: string; max_tokens: number };
  const hold = db.db.prepare('SELECT estimated_tokens FROM agent_quota_holds WHERE tenant_id = ?').get(tenant) as {estimated_tokens: number};
  seen.push({ ...p, activeHold: hold.estimated_tokens });
  const outputTokens = Math.min(p.max_tokens, 6000);
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify({id:'owned-local',model:p.model,role:'assistant',content:[{type:'text',text:'x '.repeat(outputTokens)}],
    stop_reason:'end_turn', usage:{input_tokens:3,output_tokens:outputTokens}}));
});
const nativeFetch = globalThis.fetch;
beforeAll(async () => {
  db.db.prepare('INSERT INTO tenants(id,name) VALUES (?,?)').run(tenant,tenant);
  db.db.prepare('INSERT INTO providers(id,name,adapter_type) VALUES (?,?,?)').run(pid,'ollama','anthropic');
  db.db.prepare('INSERT INTO providers(id,name,adapter_type) VALUES (?,?,?)').run('review-other',pid,'anthropic');
  const insert = db.db.prepare(`INSERT INTO model_profiles(id,provider_id,model_id,modality,max_output_tokens,context_window,input_cost_per_1k,output_cost_per_1k)
    VALUES (?,?,?,?,?,?,?,?)`);
  for (const [id,provider,model,cap] of [['p1',pid,mid,8192],['p2','review-other',mid,7],['p3',pid,'ollama/actual',3],['p4',pid,'Actual',129]] as const)
    insert.run(id,provider,model,'llm',cap,999999,0,0);
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening');
  const origin = `http://127.0.0.1:${(upstream.address() as {port:number}).port}`;
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== origin) throw new Error('External network forbidden');
    return nativeFetch(input,init);
  });
  adapter = new AnthropicAdapter(); await adapter.initialize({baseUrl:origin,apiKey:'synthetic-owned-review'});
});
afterAll(async () => {
  upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  await adapter?.dispose(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await db.close();
  if(receipt)appendFileSync(receipt,JSON.stringify({cleanup:{pid:process.pid,dbDir:db.dataDir,listenerStopped:!upstream.listening}})+'\n');
});
it('shares the effective omitted budget before admission and cannot overspend registered output capacity', async () => {
  const results = [];
  for (const candidate of [false,true]) {
    seen=[];
    const quota = new QuotaService(); const store = new InMemoryCapacityStore(); quota.configureCapacityStore(store);
    quota.registerQuotaVector(buildVector({providerId:pid,modelId:mid,keyId:'dispatch',dimensions:[buildDimension({
      unit:'output_tokens',scope:'upstream',scopeId:pid,limit:5000,remaining:5000,state:'available',confidence:1,
      staleAfterMs:Number.POSITIVE_INFINITY})]}));
    const reserve = vi.spyOn(quota,'reserveForDispatch');
    const router = new Router({quotaService:quota,enableDecomposition:false,epsilon:0,freeTierStrategy:'free_only'});
    router.setCandidates([{providerId:pid,providerName:'ollama',modelId:mid,modality:'llm',intelligenceLayer:'executor',capabilityTier:'balanced',
      capabilities:[],costPerInputToken:0,costPerOutputToken:0,costPerImage:0,qualityScore:.9,isHealthy:true,contextLength:999999,maxOutputTokens:8192,pricingTier:'free'}]);
    router.setAdapterExecutor(candidate ? createGatewayAdapterExecutor(() => adapter,createModelOutputLimitResolver(db.db)) : createGatewayAdapterExecutor(() => adapter));
    const request: UnifiedRequest = {modality:'llm',model:'auto-smart',stream:false,messages:[{role:'user',content:'owned'}],metadata:{tenant:{id:tenant},freeTierStrategy:'free_only'}};
    const response = await router.route(request,{path:'/v1/chat/completions'});
    const reservations = await Promise.all(reserve.mock.results.map(row => row.value));
    results.push({candidate,payloads:seen,reservations,actual:response.response?.usage,remaining:store.getRemaining('output_tokens',reservations[0]!.reservation!.dimensions[0]!.scopeId),inputCap:request.max_tokens,
      liveReservations:quota.getCapacityManager().getReservationCount()});
    expect(request.max_tokens).toBeUndefined(); expect(seen[0]!.activeHold).toBeGreaterThanOrEqual(seen[0]!.max_tokens);
    expect(quota.getCapacityManager().getReservationCount()).toBe(0);
  }
  if(receipt)appendFileSync(receipt,JSON.stringify({case:'omitted-budget',results})+'\n');
  expect(results.map(r=>r.payloads[0]!.max_tokens)).toEqual([4096,4096]);
  expect(results.map(r=>r.reservations[0]!.reservation!.dimensions[0]!.reserved)).toEqual([1000,4096]);
  expect(results.map(r=>r.actual!.completion_tokens)).toEqual([4096,4096]);
  expect(results.map(r=>r.remaining)).toEqual([904,904]);
});
it('hydrates actual serving catalog and resolves exact BINARY provider/model identity with id precedence', () => {
  const lookup=createModelOutputLimitResolver(db.db);
  const registry=new RegistryService(); const hydrated=registry.getCandidates('llm').filter(row=>row.providerId===pid);
  expect(hydrated.find(row=>row.modelId===mid)).toMatchObject({providerId:pid,providerName:'ollama',maxOutputTokens:8192,contextLength:999999});
  expect([lookup(pid,mid),lookup('ollama',mid),lookup('review-other',mid),lookup(pid,'ollama/actual'),lookup(pid,'Actual'),lookup(pid,'ACTUAL'),lookup('OLLAMA',mid)])
    .toEqual([8192,8192,7,3,129,undefined,undefined]);
  db.db.prepare('UPDATE model_profiles SET max_output_tokens = ? WHERE id = ?').run(257,'p1');
  expect(lookup(pid,mid)).toBe(257); expect(registry.getCandidates('llm').find(row=>row.providerId===pid&&row.modelId===mid)?.maxOutputTokens).toBe(257);
  const schema=db.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name IN ('model_profiles','providers')").all();
  if(receipt)appendFileSync(receipt,JSON.stringify({case:'catalog',hydrated:hydrated.map(row=>({providerId:row.providerId,providerName:row.providerName,modelId:row.modelId,maxOutputTokens:row.maxOutputTokens,contextLength:row.contextLength})),schema})+'\n');
});
