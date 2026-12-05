import { createServer } from 'node:http';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { ProviderModel, UnifiedRequest } from '@dmr-x/core';
import { AnthropicAdapter } from '@dmr-x/adapters';
import { Router, accountedLLMStream } from '@dmr-x/router';
import { QuotaService } from '@dmr-x/quota';
import { InMemoryCapacityStore, CapacityManager } from '../../services/quota/src/capacity-manager.js';
import { buildDimension, buildVector } from '../../services/quota/src/quota-vector.js';
import { openIsolatedTestDb } from './isolated-db.ts';
import { chatRoutes } from '../../apps/gateway/src/routes/chat.routes.ts';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';
const record=(x:unknown)=>{if(process.env.DIAG_DIR)appendFileSync(process.env.DIAG_DIR+'/contract-wire.jsonl',JSON.stringify(x)+'\n');};
const db=await openIsolatedTestDb('ordinary-stream-safe-');
const provider='owned-stream-provider',tenant='owned-stream-tenant';
let quota:QuotaService,store:InMemoryCapacityStore,origin:string,adapter:AnthropicAdapter;
let payloads:Array<{model:string;max_tokens:number;hold:number}>;
let fail:Set<string>,partial:Set<string>,worst:boolean;
const nativeFetch=globalThis.fetch;
const upstream=createServer(async(req,res)=>{
 let raw='';for await(const c of req)raw+=String(c);const p=JSON.parse(raw) as {model:string;max_tokens:number};
 const hold=db.db.prepare('SELECT estimated_tokens FROM agent_quota_holds WHERE tenant_id=?').get(tenant) as {estimated_tokens:number}|undefined;
 payloads.push({...p,hold:hold?.estimated_tokens??0});record({phase:'before-provider-response',test:expect.getState().currentTestName,payload:p,hold});
 if(fail.has(p.model)){res.writeHead(503);res.end('{"error":{"message":"owned unavailable"}}');return;}
 res.writeHead(200,{'content-type':'text/event-stream'});
 const tokens=worst?p.max_tokens:4;
 const events=[{type:'message_start',message:{id:'owned',model:p.model,usage:{input_tokens:3,output_tokens:0}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:worst?'x '.repeat(tokens):'owned stream answer'}},{type:'content_block_stop',index:0},...(partial.has(p.model)?[]:[{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:tokens}},{type:'message_stop'}])];
 for(const e of events)res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);res.end();
});
beforeAll(async()=>{
 db.db.prepare('INSERT INTO tenants(id,name) VALUES (?,?)').run(tenant,tenant);
 db.db.prepare('INSERT INTO providers(id,name,adapter_type) VALUES (?,?,?)').run(provider,'ollama','anthropic');
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');origin=`http://127.0.0.1:${(upstream.address() as {port:number}).port}`;
 adapter=new AnthropicAdapter();await adapter.initialize({baseUrl:origin,apiKey:'owned-synthetic'});
 vi.stubGlobal('fetch',async(input:Parameters<typeof fetch>[0],init?:RequestInit)=>{if(new URL(input instanceof Request?input.url:String(input)).hostname!=='127.0.0.1')throw new Error('External network forbidden');return nativeFetch(input,init);});
});
beforeEach(()=>{payloads=[];fail=new Set();partial=new Set();worst=false;quota=new QuotaService();store=new InMemoryCapacityStore();quota.configureCapacityStore(store);});
afterEach(()=>{record({phase:'completed',test:expect.getState().currentTestName,payloads,reservations:quota.getCapacityManager().getReservationCount()});expect(quota.getCapacityManager().getReservationCount()).toBe(0);expect(db.db.prepare('SELECT COUNT(*) AS n FROM agent_quota_holds WHERE tenant_id=?').get(tenant)).toMatchObject({n:0});vi.restoreAllMocks();});
afterAll(async()=>{upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await adapter.dispose();vi.unstubAllGlobals();await db.close();record({cleanup:{pid:process.pid,dbDir:db.dataDir,listenerStopped:!upstream.listening}});});
function add(id:string,cap:number|null):ProviderModel{
 db.db.prepare('INSERT INTO model_profiles(id,provider_id,model_id,modality,max_output_tokens,context_window,input_cost_per_1k,output_cost_per_1k) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(provider_id,model_id) DO UPDATE SET max_output_tokens=excluded.max_output_tokens').run(id,provider,id,'llm',cap,999999,0,0);
 quota.registerQuotaVector(buildVector({providerId:provider,modelId:id,keyId:'dispatch',dimensions:[buildDimension({unit:'output_tokens',scope:'upstream',scopeId:provider+id,limit:50000,remaining:50000,state:'available',confidence:1,staleAfterMs:Infinity})]}));
 return {providerId:provider,providerName:'ollama',modelId:id,modality:'llm',intelligenceLayer:'executor',capabilityTier:'balanced',capabilities:[],costPerInputToken:0,costPerOutputToken:0,costPerImage:0,qualityScore:.9,isHealthy:true,contextLength:999999,...(cap===null?{}:{maxOutputTokens:cap}),pricingTier:'free'};
}
async function serve(models:ProviderModel[],caller?:number,signal?:AbortSignal){
 const health=vi.fn();const router=new Router({quotaService:quota,enableDecomposition:false,epsilon:0,freeTierStrategy:'free_only',onProviderFailure:health});router.setCandidates(models.map((m,i)=>({...m,qualityScore:i===0?.99:.5})));router.setAdapterExecutor(createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db.db)));
 const app=Fastify({logger:false});app.decorate('router',router);app.decorate('quotaService',quota);app.decorate('getAdapter',()=>adapter);
 // Synthetic auth only. Real selection, registered route, quota, adapter and HTTP/SSE.
 app.addHook('preHandler',async(req)=>{(req as unknown as {tenant:{id:string}}).tenant={id:tenant};});
 await app.register(chatRoutes,{prefix:'/v1'});await app.listen({host:'127.0.0.1',port:0});
 const url=`http://127.0.0.1:${(app.server.address() as {port:number}).port}/v1/chat/completions`;
 try{const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:models.length>1?'auto-smart':models[0]!.modelId,messages:[{role:'user',content:'owned'}],stream:true,decompose:false,...(caller===undefined?{}:{max_tokens:caller})}),signal:signal??AbortSignal.timeout(10000)});return {status:response.status,text:await response.text(),health};}finally{await app.close();}
}
for(const [name,cap,caller,expected] of [['omitted-low',257,undefined,257],['explicit-large',8192,32000,8192],['caller-small',8192,128,128],['omitted-default',8192,undefined,4096],['unknown-explicit',null,128,128],['unknown-omitted',null,undefined,4096]] as const){
 it(name,async()=>{
  const m=add(name,cap),begin=vi.spyOn(quota,'beginInferenceAttempt'),reserve=vi.spyOn(quota,'reserveForDispatch'),settle=vi.spyOn(quota,'commitDispatch');
  const r=await serve([m],caller);expect(r.status).toBe(200);expect(r.text).toContain('owned stream answer');expect(r.text.match(/data: \[DONE\]/g)).toHaveLength(1);expect(r.text).not.toContain('"error"');expect(r.text).toContain('"finish_reason":"stop"');
  const reservations=await Promise.all(reserve.mock.results.map(r=>r.value));record({test:name,reservations,begins:begin.mock.calls.map(c=>({max_tokens:c[3].max_tokens})),settlements:settle.mock.calls});
  expect(payloads[0]!.max_tokens).toBe(expected);expect(begin.mock.calls[0]![3].max_tokens).toBe(cap===null?caller:expected);
  const dim=reservations[0]!.reservation!.dimensions[0]!;if(cap!==null){expect(dim.reserved).toBe(expected);expect(payloads[0]!.hold).toBeGreaterThanOrEqual(expected+3);}
  expect(settle).toHaveBeenCalledTimes(1);expect(settle.mock.calls[0]![1].outputTokens).toBe(4);expect(store.getRemaining('output_tokens',dim.scopeId)).toBe(49996);
 });
}
it.each([[257,8192],[8192,257]] as const)('fresh fallback %s to %s',async(a,b)=>{const id=`fallback-${a}-${b}`,one=add(id+'a',a),two=add(id+'b',b);fail.add(one.modelId);const begin=vi.spyOn(quota,'beginInferenceAttempt');const r=await serve([one,two],32000);expect(r.text).toContain('owned stream answer');expect(payloads.map(p=>p.max_tokens)).toEqual([a,a,b]);expect(begin.mock.calls.map(c=>c[3].max_tokens)).toEqual([a,b]);});
it.each([8192,129,null])('post-admission metadata %s cannot raise prepared cap',async(next)=>{const m=add('changing-'+next,257),begin=quota.beginInferenceAttempt.bind(quota);vi.spyOn(quota,'beginInferenceAttempt').mockImplementation(async(...args)=>{const lease=await begin(...args);db.db.prepare('UPDATE model_profiles SET max_output_tokens=? WHERE model_id=?').run(next,m.modelId);return lease;});const r=await serve([m],32000);expect(r.text).toContain('owned stream answer');expect(payloads[0]!.max_tokens).toBe(next===129?129:257);});
it('worst allowed output is physically reserved and measured without clamping',async()=>{worst=true;const m=add('worst',257),reserve=vi.spyOn(quota,'reserveForDispatch'),settle=vi.spyOn(quota,'commitDispatch');const r=await serve([m]);expect(r.text).toContain('"completion_tokens":257');const dim=(await reserve.mock.results[0]!.value).reservation!.dimensions[0]!;expect(payloads[0]!.max_tokens).toBe(257);expect(dim.reserved).toBe(257);expect(payloads[0]!.hold).toBeGreaterThanOrEqual(260);expect(settle.mock.calls[0]![1].outputTokens).toBe(257);expect(store.getRemaining('output_tokens',dim.scopeId)).toBe(49743);});
it('invalid metadata is terminal before admission, HTTP and fallback with no health penalty',async()=>{const a=add('invalid-a',257),b=add('invalid-b',8192);db.db.prepare('UPDATE model_profiles SET max_output_tokens=0 WHERE model_id=?').run(a.modelId);const begin=vi.spyOn(quota,'beginInferenceAttempt');const r=await serve([a,b],32000);expect(r.text).toContain('Invalid selected-model');expect(payloads).toEqual([]);expect(begin).not.toHaveBeenCalled();expect(r.health).not.toHaveBeenCalled();});
it('partial streamed output never falls back and settles exactly once',async()=>{const a=add('partial-a',257),b=add('partial-b',8192);partial.add(a.modelId);const settle=vi.spyOn(quota,'commitDispatch');const r=await serve([a,b],128);expect(r.text).toContain('owned stream answer');expect(payloads).toHaveLength(1);expect(settle).toHaveBeenCalledTimes(1);});
it('underestimating capacity rejects without shrinking caller or opening HTTP',async()=>{
 const m=add('underestimated',8192);const manager=new CapacityManager({store,estimateDemand:()=>({requests:1,inputTokens:1,outputTokens:1,concurrency:1})});Object.defineProperty(quota,'capacityManager',{value:manager});
 quota.registerQuotaVector(buildVector({providerId:provider,modelId:m.modelId,keyId:'dispatch',dimensions:[buildDimension({unit:'output_tokens',scope:'upstream',scopeId:'under',limit:50000,remaining:50000,state:'available',confidence:1,staleAfterMs:Infinity})]}));
 const begin=vi.spyOn(quota,'beginInferenceAttempt');const r=await serve([m],128);expect(r.text).toContain('error');expect(payloads).toEqual([]);expect(begin.mock.calls[0]![3].max_tokens).toBe(128);expect(r.health).not.toHaveBeenCalled();
});
it('pre-aborted stream options signal never begins admission or invokes factory',async()=>{
 const controller=new AbortController();controller.abort(new Error('owned abort'));const begin=vi.fn(),factory=vi.fn(async function*(){yield {type:'done' as const,data:{},index:0};});
 const request:UnifiedRequest={modality:'llm',stream:true,metadata:{},model:'unused',messages:[{role:'user',content:'owned'}]};
 const result=(async()=>{for await(const c of accountedLLMStream({boundary:{beginInferenceAttempt:begin},request,providerId:provider,modelId:'unused',signal:controller.signal,factory})){void c;}})();
 await expect(result).rejects.toThrow('owned abort');expect(begin).not.toHaveBeenCalled();expect(factory).not.toHaveBeenCalled();
});
it.each(['AbortError','TimeoutError'] as const)('stream options %s abandons admission and releases late real lease once',async(name)=>{
 const m=add('late-'+name,8192);let open!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>{open=r;}),started=new Promise<void>(r=>{entered=r;});
 const original=quota.beginInferenceAttempt.bind(quota);const release=vi.spyOn(quota,'releaseDispatch'),settle=vi.spyOn(quota,'commitDispatch');
 vi.spyOn(quota,'beginInferenceAttempt').mockImplementation(async(...args)=>{const lease=await original(...args);entered();await gate;return lease;});
 const controller=new AbortController(),request:UnifiedRequest={modality:'llm',stream:true,model:m.modelId,max_tokens:128,messages:[{role:'user',content:'owned'}],metadata:{tenant:{id:tenant}}};
 const factory=vi.fn(()=>adapter.executeStream(request,{signal:controller.signal}));
 const result=(async()=>{for await(const c of accountedLLMStream({boundary:quota,request,providerId:provider,modelId:m.modelId,tenantId:tenant,signal:controller.signal,factory})){void c;}})();
 await started;controller.abort(new DOMException('owned',name));const observed=await Promise.race([result.then(()=>false,e=>(e as Error).name===name),new Promise<boolean>(r=>setTimeout(()=>r(false),100))]);
 open();await result.catch(()=>{});await vi.waitFor(()=>expect(quota.getCapacityManager().getReservationCount()).toBe(0));expect(observed).toBe(true);expect(factory).not.toHaveBeenCalled();expect(payloads).toEqual([]);expect(release).toHaveBeenCalledTimes(1);expect(settle).not.toHaveBeenCalled();
});
it('selected provider UUID wins a colliding provider name and exact model namespace',async()=>{
 const m=add('namespace/model',257);db.db.prepare('INSERT INTO providers(id,name,adapter_type) VALUES (?,?,?)').run('collision-id',provider,'anthropic');
 db.db.prepare('INSERT INTO model_profiles(id,provider_id,model_id,modality,max_output_tokens) VALUES (?,?,?,?,?)').run('collision-profile','collision-id',m.modelId,'llm',1);
 add('model',11);const r=await serve([m],32000);expect(r.text).toContain('owned stream answer');expect(payloads[0]!.model).toBe('namespace/model');expect(payloads[0]!.max_tokens).toBe(257);
});
it('registered HTTP disconnect abandons undispatched admission and releases its late lease',async()=>{
 const m=add('route-late',8192);let admissionSignal:AbortSignal|undefined;let open!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>{open=r;}),started=new Promise<void>(r=>{entered=r;});
 const original=quota.beginInferenceAttempt.bind(quota);const release=vi.spyOn(quota,'releaseDispatch'),settle=vi.spyOn(quota,'commitDispatch');
 vi.spyOn(quota,'beginInferenceAttempt').mockImplementation(async(...args)=>{const lease=await original(...args);admissionSignal=args[3].signal;entered();await gate;return lease;});
 const controller=new AbortController();const pending=serve([m],128,controller.signal);await started;controller.abort(new DOMException('owned','AbortError'));
 const observed=await Promise.race([pending.then(()=>false,()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),500))]);
 // Client-side rejection precedes delivery of the socket-close event. Keep
 // admission closed until the production controller has actually observed it.
 await vi.waitFor(()=>expect(admissionSignal?.aborted).toBe(true));
 open();await pending.catch(()=>{});await vi.waitFor(()=>expect(quota.getCapacityManager().getReservationCount()).toBe(0));expect(observed).toBe(true);expect(payloads).toEqual([]);expect(release).toHaveBeenCalledTimes(1);expect(settle).not.toHaveBeenCalled();
});
