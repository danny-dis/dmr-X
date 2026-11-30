import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CohereAdapter, type ProviderAdapter } from '@dmr-x/adapters';
import { Router, markTrustedExternalAccounting, isTrustedExternalAccounting } from '@dmr-x/router';
import { resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';
import type { ProviderModel, UnifiedRequest } from '@dmr-x/core';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';

let upstream: Server, db: DatabaseSync, adapter: CohereAdapter;
let payloads: Array<{model: string; max_tokens?: number}>;
let failModel: string | undefined;
let limits: Map<string, number>;
const model = (providerId: string, modelId: string, cap: number, quality = .9): ProviderModel => ({
  providerId, providerName: providerId, modelId, modality: 'llm', intelligenceLayer: 'executor', capabilityTier: 'balanced',
  capabilities: ['tool_use'], costPerInputToken: 0, costPerOutputToken: 0, costPerImage: 0, qualityScore: quality,
  isHealthy: true, contextLength: 999999, maxOutputTokens: cap, pricingTier: 'free',
});
const request = (cap?: number): UnifiedRequest => ({ modality: 'llm', model: 'auto-smart', stream: false,
  ...(cap === undefined ? {} : {max_tokens:cap}), messages: [{role:'user',content:'owned cap fixture'}],
  metadata: {freeTierStrategy:'free_only'} });
function add(providerId: string, modelId: string, cap: unknown) {
  db.prepare('INSERT OR IGNORE INTO providers VALUES (?,?)').run(providerId,providerId);
  db.prepare('INSERT INTO model_profiles VALUES (?,?,?,?)').run(providerId,modelId,cap as number,999999);
}
beforeEach(async () => {
  resetModelErrorCache(); payloads=[]; failModel=undefined; limits=new Map();
  db=new DatabaseSync(':memory:'); db.exec(`CREATE TABLE providers(id TEXT PRIMARY KEY,name TEXT UNIQUE);
    CREATE TABLE model_profiles(provider_id TEXT,model_id TEXT,max_output_tokens,context_window INTEGER);`);
  upstream=createServer(async (req,res) => {
    let text=''; for await (const c of req) text+=c;
    const p=JSON.parse(text); payloads.push(p);
    if (limits.has(p.model) && p.max_tokens>limits.get(p.model)!) { res.writeHead(400);res.end('{"message":"TOO_MANY_TOKENS fixture"}');return; }
    if(p.model===failModel) {res.writeHead(400);res.end('{"message":"owned synthetic provider failure"}');return;}
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ message: {role:'assistant',content:[{type:'text',text:'bounded response'}]},
      finish_reason:'COMPLETE',usage:{tokens:{input_tokens:3,output_tokens:2}} }));
  }); upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  adapter=new CohereAdapter();await adapter.initialize({baseUrl:`http://127.0.0.1:${(upstream.address() as {port:number}).port}`,apiKey:'owned-synthetic'});
});
afterEach(async () => {
  if(process.env.DMRX_CAPS_RECEIPT)appendFileSync(process.env.DMRX_CAPS_RECEIPT,JSON.stringify({test:expect.getState().currentTestName,payloads})+'\n');
  db.close();upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));await adapter.dispose();vi.restoreAllMocks();
});
describe('selected dispatch negative controls and HTTP fallback isolation',()=>{
  it.each([['command-r7b-12-2024',4096],['command-a-03-2025',8192],['invented-smaller',257]] as const)
  ('clamps known %s limit %i without increasing smaller caller caps',async(id,cap)=>{
    add('owned',id,cap);limits.set(id,cap);
    const executor=createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db));
    await executor.execute('owned',id,request(32000));await executor.execute('owned',id,request(128));await executor.execute('owned',id,request());
    expect(payloads.map(p=>p.max_tokens)).toEqual([cap,128,Math.min(cap,4096)]); // omission uses the effective per-turn budget, never the model maximum
  });
  it.each([null,undefined])('preserves an explicitly unknown %s limit, not context size or invented 4096',async cap=>{
    if(cap===null)add('owned','unknown',null);
    const executor=createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db));
    await executor.execute('owned','unknown',request(32000));await executor.execute('owned','unknown',request(128));await executor.execute('owned','unknown',request());
    expect(payloads.map(p=>p.max_tokens)).toEqual([32000,128,undefined]);
  });
  it.each([0,-1,1.5,Number.MAX_SAFE_INTEGER+1,Infinity,NaN,'4096',true,{}])
  ('rejects invalid metadata %s terminally before HTTP, fallback or health penalty',async cap=>{
    const health=vi.fn();const router=new Router({epsilon:0,enableDecomposition:false,onProviderFailure:health});
    router.setCandidates([model('primary','bad-metadata',4096,.99),model('fallback','bad-metadata',8192,.5)]);
    router.setAdapterExecutor(createGatewayAdapterExecutor(()=>adapter,(providerId)=>providerId==='primary'?cap:8192));
    const input=request(32000);input.model='bad-metadata';
    await expect(router.route(input,{path:'/v1/chat/completions'})).rejects.toMatchObject({statusCode:422,isRetryable:false,details:{requestValidation:true}});
    expect(payloads).toHaveLength(0);expect(health).not.toHaveBeenCalled();
  });
  it.each([[8192,257],[257,8192]])('fallback resolves its own %i -> %i caps, retaining original admission budget',async(aCap,bCap)=>{
    // Same-provider alias selection is deterministic; distinct model IDs per
    // case avoid the selector's process-wide diversity window from prior cases.
    const provider='owned-'+aCap, aId='actual-A-'+aCap, bId='actual-B-'+aCap;
    add(provider,aId,aCap);add(provider,bId,bCap);limits.set(aId,aCap);limits.set(bId,bCap);failModel=aId;
    const begin=vi.fn(),settle=vi.fn(),release=vi.fn();
    const boundary={filterByQuota:async(c:ProviderModel[])=>c,checkQuota:async()=>{},beginInferenceAttempt:async(...args:unknown[])=>{
      begin(...args);return{settle:async(...args:unknown[])=>{settle(...args);},release:async()=>{release();}};
    }};
    const router=new Router({epsilon:0,enableDecomposition:false,freeTierStrategy:'free_only',quotaService:boundary as any});
    router.setCandidates([model(provider,aId,aCap,.99),model(provider,bId,bCap,.5),
      {...model('paid','must-never-dispatch',1,1),costPerOutputToken:1,pricingTier:'paid'}]);
    router.setAdapterExecutor(createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db)));
    const input=request(32000);const result=await router.route(input,{path:'/v1/chat/completions'});
    expect(result.response?.modelId).toBe(bId);
    expect(payloads.map(p=>[p.model,p.max_tokens])).toEqual([[aId,aCap],[bId,bCap]]);
    expect(begin.mock.calls.map(c=>[c[1],c[2],c[3].max_tokens])).toEqual([[provider,aId,aCap],[provider,bId,bCap]]); // each lease matches its own payload, not a prior clamp
    expect(release).toHaveBeenCalledTimes(1);expect(settle).toHaveBeenCalledTimes(1);expect(settle.mock.calls[0]![0].usage.total_tokens).toBe(5);
    expect(input.max_tokens).toBe(32000);
  });
  it('keeps concurrent budgets, trusted metadata identities and abort ownership separate',async()=>{
    add('owned','actual',257);limits.set('actual',257);
    const observed:Array<{request:UnifiedRequest;signal?:AbortSignal}>=[];
    const execute=adapter.execute.bind(adapter);
    vi.spyOn(adapter,'execute').mockImplementation(async(req,opts)=>{observed.push({request:req,signal:opts?.signal});return execute(req,opts);});
    const executor=createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db));
    const controllers=[new AbortController(),new AbortController()];const inputs=[request(32000),request(128)];
    inputs.forEach((req,i)=>{req.signal=controllers[i]!.signal;markTrustedExternalAccounting(req);});
    await Promise.all(inputs.map(req=>executor.execute('owned','actual',req)));
    expect(payloads.map(p=>p.max_tokens).sort((a,b)=>a!-b!)).toEqual([128,257]);
    observed.forEach((row,i)=>{
      expect(row.request.metadata).toBe(inputs[i]!.metadata);expect(isTrustedExternalAccounting(row.request)).toBe(true);
      expect(row.request.signal).toBe(controllers[i]!.signal);expect(row.signal).toBe(controllers[i]!.signal);expect(row.signal?.aborted).toBe(false);
    });
    expect(inputs.map(req=>req.max_tokens)).toEqual([32000,128]);
  });
  it('aborts before catalog resolution or dispatch and never cancels a sibling controller',async()=>{
    const lookup=vi.fn();const other=new AbortController();const owner=new AbortController();owner.abort();
    const executor=createGatewayAdapterExecutor(()=>adapter,lookup);const input=request(32000);input.signal=owner.signal;
    await expect(executor.execute('owned','actual',input)).rejects.toMatchObject({name:'AbortError'});
    expect(lookup).not.toHaveBeenCalled();expect(payloads).toHaveLength(0);expect(other.signal.aborted).toBe(false);
  });
  it('does not invent output caps or consult LLM catalog metadata for non-LLM modalities',async()=>{
    const lookup=vi.fn(()=>{throw new Error('must not consult LLM limits');});let forwarded:UnifiedRequest|undefined;
    const fake={execute:async(req:UnifiedRequest)=>{forwarded=req;return{modality:'embedding',providerId:'owned',modelId:'embed',requestId:'owned',latencyMs:0};}} as ProviderAdapter;
    const executor=createGatewayAdapterExecutor(()=>fake,lookup);
    await executor.execute('owned','embed',{modality:'embedding',model:'alias',stream:false,input:'fixture',metadata:{}});
    expect(lookup).not.toHaveBeenCalled();expect(forwarded?.max_tokens).toBeUndefined();expect(forwarded?.model).toBe('embed');
  });
});
