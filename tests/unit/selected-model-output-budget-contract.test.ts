import { createServer } from 'node:http';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi } from 'vitest';
import type { UnifiedRequest, ProviderModel } from '@dmr-x/core';
import { AnthropicAdapter } from '@dmr-x/adapters';
import { Router } from '@dmr-x/router';
import { wrapAccountedExecutor, markTrustedExternalAccounting, isTrustedExternalAccounting } from '@dmr-x/router';
import { resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';
import { QuotaService } from '@dmr-x/quota';
import { InMemoryCapacityStore, CapacityManager } from '../../services/quota/src/capacity-manager.js';
import { buildDimension, buildVector } from '../../services/quota/src/quota-vector.js';
import { openIsolatedTestDb } from './isolated-db.js';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';

const db = await openIsolatedTestDb('dmrx-caps-budget-');
const receipt = process.env.DMRX_CAPS_RECEIPT!;
const provider = 'budget-provider', tenant = 'budget-tenant';
let adapter: AnthropicAdapter, quota: QuotaService, store: InMemoryCapacityStore;
let payloads: Array<{model:string;max_tokens:number;hold:number}>;
let fail = new Set<string>();
const upstream = createServer(async (req,res) => {
  let body=''; for await (const c of req) body+=String(c);
  const p=JSON.parse(body) as {model:string;max_tokens:number};
  const hold=db.db.prepare('SELECT estimated_tokens FROM agent_quota_holds WHERE tenant_id = ?').get(tenant) as {estimated_tokens:number}|undefined;
  payloads.push({...p,hold:hold?.estimated_tokens??0});
  if(fail.has(p.model)){res.writeHead(400);res.end('{"error":{"message":"owned pre-output failure"}}');return;}
  const tokens=p.max_tokens;
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({id:'owned',model:p.model,role:'assistant',content:[{type:'text',text:'x '.repeat(tokens)}],
    stop_reason:'max_tokens',usage:{input_tokens:3,output_tokens:tokens}}));
});
const nativeFetch=globalThis.fetch;
beforeAll(async()=>{
  db.db.prepare('INSERT INTO tenants(id,name) VALUES (?,?)').run(tenant,tenant);
  db.db.prepare('INSERT INTO providers(id,name,adapter_type) VALUES (?,?,?)').run(provider,'ollama','anthropic');
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const origin=`http://127.0.0.1:${(upstream.address() as {port:number}).port}`;
  vi.stubGlobal('fetch',async(input:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    if(new URL(input instanceof Request?input.url:String(input)).origin!==origin)throw new Error('External network forbidden');
    return nativeFetch(input,init);
  });
  adapter=new AnthropicAdapter();await adapter.initialize({baseUrl:origin,apiKey:'owned...'});
});
beforeEach(()=>{resetModelErrorCache();payloads=[];fail=new Set();quota=new QuotaService();store=new InMemoryCapacityStore();quota.configureCapacityStore(store);});
afterEach(()=>{
  if(receipt)appendFileSync(receipt,JSON.stringify({test:expect.getState().currentTestName,payloads,liveReservations:quota.getCapacityManager().getReservationCount()})+'\n');
  vi.restoreAllMocks();
  expect(quota.getCapacityManager().getReservationCount()).toBe(0);
  expect(db.db.prepare('SELECT COUNT(*) AS n FROM agent_quota_holds WHERE tenant_id = ?').get(tenant)).toMatchObject({n:0});
});
afterAll(async()=>{upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await adapter.dispose();vi.unstubAllGlobals();await db.close();
 if(receipt)appendFileSync(receipt,JSON.stringify({cleanup:{pid:process.pid,dbDir:db.dataDir,listenerStopped:!upstream.listening}})+'\n');});
function add(id:string,cap:number|null,remaining=50000):ProviderModel{
 db.db.prepare(`INSERT OR REPLACE INTO model_profiles(id,provider_id,model_id,modality,max_output_tokens,context_window,input_cost_per_1k,output_cost_per_1k)
 VALUES (?,?,?,?,?,?,?,?)`).run(id,provider,id,'llm',cap,999999,0,0);
 quota.registerQuotaVector(buildVector({providerId:provider,modelId:id,keyId:'dispatch',dimensions:[buildDimension({unit:'output_tokens',scope:'upstream',scopeId:provider+id,limit:remaining,remaining,state:'available',confidence:1,staleAfterMs:Infinity})]}));
 return {providerId:provider,providerName:'ollama',modelId:id,modality:'llm',intelligenceLayer:'executor',capabilityTier:'balanced',capabilities:[],costPerInputToken:0,costPerOutputToken:0,costPerImage:0,qualityScore:.9,isHealthy:true,contextLength:999999,...(cap==null?{}:{maxOutputTokens:cap}),pricingTier:'free'};
}
function request(cap?:number):UnifiedRequest{return {modality:'llm',model:'auto-smart',stream:false,...(cap===undefined?{}:{max_tokens:cap}),messages:[{role:'user',content:'owned'}],metadata:{tenant:{id:tenant},freeTierStrategy:'free_only'}};}
function route(models:ProviderModel[]){const health=vi.fn();const router=new Router({quotaService:quota,enableDecomposition:false,epsilon:0,freeTierStrategy:'free_only',onProviderFailure:health});router.setCandidates(models);router.setAdapterExecutor(createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db.db)));return {router,health};}
it.each([[8192,undefined,4096],[257,undefined,257],[8192,128,128],[257,128,128],[null,128,128]] as const)
 ('real admission covers worst physically allowed output for model=%s caller=%s',async(cap,caller,expected)=>{
  const id=`single-${cap}-${caller}`,m=add(id,cap,5000);const reserve=vi.spyOn(quota,'reserveForDispatch');const settle=vi.spyOn(quota,'commitDispatch');
  const input=request(caller);const {router}=route([m]);const response=await router.route(input,{path:'/v1/chat/completions'});
  const reservations=await Promise.all(reserve.mock.results.map(r=>r.value));const dim=reservations[0]!.reservation!.dimensions[0]!;
  expect(payloads[0]!.max_tokens).toBe(expected);expect(dim.reserved).toBe(expected);expect(response.response?.usage?.completion_tokens).toBe(expected);
  expect(payloads[0]!.hold).toBeGreaterThanOrEqual(expected+3);expect(store.getRemaining('output_tokens',dim.scopeId)).toBe(5000-expected);
  expect(settle).toHaveBeenCalledTimes(1);expect(input.max_tokens).toBe(caller);
  if(receipt)appendFileSync(receipt,JSON.stringify({case:'capacity',cap,caller,expected,reservations,remaining:store.getRemaining('output_tokens',dim.scopeId)})+'\n');
 });
it('rejects insufficient remaining capacity before any HTTP without a health penalty',async()=>{
 const {router,health}=route([add('too-low',8192,500)]);await expect(router.route(request(),{path:'/v1/chat/completions'})).rejects.toThrow();expect(payloads).toEqual([]);expect(health).toHaveBeenCalledTimes(0);
});
it.each([[8192,257,undefined],[257,8192,undefined],[8192,257,32000],[257,8192,32000],[null,257,32000],[257,null,32000]] as const)
 ('fresh caller budget for real HTTP fallback %s -> %s caller=%s',async(a,b,caller)=>{
  const prefix=`fallback-${a}-${b}-${caller}`,aId=prefix+'a',bId=prefix+'b';fail.add(aId);
  const {router}=route([{...add(aId,a),qualityScore:.99},{...add(bId,b),qualityScore:.5}]);
  const begin=vi.spyOn(quota,'beginInferenceAttempt');const release=vi.spyOn(quota,'releaseDispatch'),settle=vi.spyOn(quota,'commitDispatch');
  const input=request(caller);await router.route(input,{path:'/v1/chat/completions'});
  const bounds=[a,b].map(cap=>cap==null?caller:Math.min(cap,caller??4096));
  expect(payloads.map(p=>p.max_tokens)).toEqual(bounds);expect(begin.mock.calls.map(c=>c[3].max_tokens)).toEqual(bounds);
  expect(input.max_tokens).toBe(caller);expect(release).toHaveBeenCalledTimes(1);expect(settle).toHaveBeenCalledTimes(1);
 });
it.each([[8192,null],[null,8192]] as const)('unknown omission compatibility %s -> %s is explicitly not universally qualified',async(a,b)=>{
 const prefix=`unknown-${a}-${b}`;fail.add(prefix+'a');const {router}=route([{...add(prefix+'a',a),qualityScore:.99},{...add(prefix+'b',b),qualityScore:.5}]);
 const begin=vi.spyOn(quota,'beginInferenceAttempt');await router.route(request(),{path:'/v1/chat/completions'});
 expect(begin.mock.calls.map(c=>c[3].max_tokens)).toEqual([a==null?undefined:4096,b==null?undefined:4096]);
 expect(payloads.map(p=>p.max_tokens)).toEqual([4096,4096]);
});
it.each([8192,129,null])('catalog update to %s cannot raise an already admitted bound',async(next)=>{
 const m=add('changing-'+next,257);const input=request(32000);const begin=quota.beginInferenceAttempt.bind(quota);
 vi.spyOn(quota,'beginInferenceAttempt').mockImplementation(async(...args)=>{const lease=await begin(...args);db.db.prepare('UPDATE model_profiles SET max_output_tokens=? WHERE model_id=?').run(next,m.modelId);return lease;});
 const {router}=route([m]);await router.route(input,{path:'/v1/chat/completions'});expect(payloads[0]!.max_tokens).toBe(next===129?129:257);expect(input.max_tokens).toBe(32000);
});
it('keeps trusted metadata and signal identities across preparation and admission',async()=>{
 const m=add('identity',8192);const input=request();input.signal=new AbortController().signal;markTrustedExternalAccounting(input);
 const begin=vi.spyOn(quota,'beginInferenceAttempt');const execute=vi.spyOn(adapter,'execute');await route([m]).router.route(input,{path:'/v1/chat/completions'});
 const prepared=begin.mock.calls[0]![3],outbound=execute.mock.calls[0]![0];expect(prepared.metadata).toBe(input.metadata);expect(outbound.metadata).toBe(input.metadata);
 expect(isTrustedExternalAccounting(prepared)).toBe(true);expect(isTrustedExternalAccounting(outbound)).toBe(true);
 // Router owns the child attempt signal; preparation must retain THAT identity.
 expect(outbound.signal).toBe(prepared.signal);expect(execute.mock.calls[0]![1]?.signal).toBe(prepared.signal);expect(input.signal.aborted).toBe(false);expect(input.max_tokens).toBeUndefined();
});
it('old executors keep exact request identity and do not require prepare',async()=>{
 const input=request(128),execute=vi.fn(async()=>({modality:'llm' as const,requestId:'owned',providerId:provider,modelId:'old',latencyMs:0}));const release=vi.fn(),settle=vi.fn();
 const begin=vi.fn(async(_tenant:string|undefined,_provider:string,_model:string,_request:UnifiedRequest)=>({release,settle}));const executor=wrapAccountedExecutor({execute},{getBoundary:()=>({beginInferenceAttempt:begin})});
 await executor.execute(provider,'old',input);expect(execute.mock.calls[0]).toEqual([provider,'old',input]);expect(begin.mock.calls[0]![3]).toBe(input);expect(settle).toHaveBeenCalledTimes(1);expect(release).toHaveBeenCalledTimes(0);
});
it('fails closed if a configured provider demand estimator under-reserves the explicit physical cap',async()=>{
 const m=add('bad-estimator',8192);const manager=new CapacityManager({store,estimateDemand:()=>({requests:1,inputTokens:1,outputTokens:1,concurrency:1})});
 // Inject the actual public configurable CapacityManager at its owner boundary.
 Object.defineProperty(quota,'capacityManager',{value:manager});add(m.modelId,8192);
 const {router,health}=route([m]);await expect(router.route(request(128),{path:'/v1/chat/completions'})).rejects.toThrow();expect(payloads).toEqual([]);expect(health).toHaveBeenCalledTimes(0);
});
it.each(['AbortError','TimeoutError'] as const)('pre-%s never enters prepare or admission',async(name)=>{
 const controller=new AbortController();controller.abort(new DOMException('owned',name));const input=request();input.signal=controller.signal;
 const prepare=vi.fn((_:string,__:string,r:UnifiedRequest)=>r),execute=vi.fn();const begin=vi.fn();
 const executor=wrapAccountedExecutor({prepare,execute},{getBoundary:()=>({beginInferenceAttempt:begin})});
 await expect(executor.execute(provider,'never',input)).rejects.toMatchObject({name});expect(prepare).toHaveBeenCalledTimes(0);expect(begin).toHaveBeenCalledTimes(0);expect(execute).toHaveBeenCalledTimes(0);
});
it.each(['AbortError','TimeoutError'] as const)('abandons undispatched %s admission and releases a late real lease once',async(name)=>{
 const m=add('late-'+name,8192);let open!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>{open=r;}),started=new Promise<void>(r=>{entered=r;});
 const original=quota.beginInferenceAttempt.bind(quota);const release=vi.spyOn(quota,'releaseDispatch'),settle=vi.spyOn(quota,'commitDispatch');
 vi.spyOn(quota,'beginInferenceAttempt').mockImplementation(async(...args)=>{const lease=await original(...args);entered();await gate;return lease;});
 const controller=new AbortController(),input=request();input.signal=controller.signal;const executor=wrapAccountedExecutor(createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db.db)),{getBoundary:()=>quota});
 const result=executor.execute(provider,m.modelId,input);await started;controller.abort(new DOMException('owned',name));
 const observed=await Promise.race([result.then(()=>false,e=>(e as Error).name===name),new Promise<boolean>(r=>setTimeout(()=>r(false),100))]);
 open();await result.catch(()=>{});await vi.waitFor(()=>expect(quota.getCapacityManager().getReservationCount()).toBe(0));
 expect(observed).toBe(true);expect(payloads).toEqual([]);expect(release).toHaveBeenCalledTimes(1);expect(settle).toHaveBeenCalledTimes(0);
});
