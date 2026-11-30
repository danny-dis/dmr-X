import { createServer } from 'node:http';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { it, expect, vi, afterEach } from 'vitest';
import { executeWithFallback, resetHedgeState, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';
import { ProviderError } from '@dmr-x/core';
import { CohereAdapter } from '@dmr-x/adapters';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
const receipt = (id: string, data: any) => { if (process.env.DMRX_CANCEL_HTTP_RECEIPT) appendFileSync(process.env.DMRX_CANCEL_HTTP_RECEIPT, JSON.stringify({id,...data})+'\n'); };
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const req=(signal:AbortSignal)=>({modality:'llm' as const,model:'one',stream:false,signal,metadata:{},messages:[{role:'user' as const,content:'owned cancellation race fixture'}]});
afterEach(()=>{vi.useRealTimers(); resetModelErrorCache(); resetHedgeState();});
it('REQUIRED: all started parallel fallback transports retain caller until losing cleanup finishes',async()=>{
 resetModelErrorCache();
 let enter!:()=>void, gateEnter!:()=>void, release!:()=>void;
 const both=new Promise<void>(r=>enter=r), gated=new Promise<void>(r=>gateEnter=r), gate=new Promise<void>(r=>release=r);
 let calls=0,closes=0,returned=false; const attempts:string[]=[];
 const upstream=createServer(async(req,res)=>{for await(const c of req) void c; calls++;res.once('close',()=>closes++);if(calls===2)enter();});
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const adapter=new CohereAdapter();await adapter.initialize({baseUrl:`http://127.0.0.1:${(upstream.address() as any).port}`,apiKey:'fixture'});
 const selected=createGatewayAdapterExecutor(()=>adapter);const owner=new AbortController();
 const pending=executeWithFallback({primary:{providerId:'primary',modelId:'one'},chain:[{provider:{providerId:'first',modelId:'two'},trigger:'error'},{provider:{providerId:'second',modelId:'three'},trigger:'error'}],timeoutMs:5000} as any,req(owner.signal),{
 execute:async(p,m,r)=>{attempts.push(p);if(p==='primary')throw new ProviderError('fixture failure',p,500,false);try{return await selected.execute(p,m,r);}finally{if(p==='second'){gateEnter();await gate;}}}
 },{globalTimeoutMs:5000}).catch(e=>e).finally(()=>returned=true);
 try{
  await both;owner.abort(new DOMException('fixture cancel','AbortError'));await gated;await sleep(70);
  receipt('parallel-fallback-cleanup',{attempts,calls,closes,returnedBeforeCleanup:returned});
  expect(closes).toBe(2);expect(returned).toBe(false);
 }finally{release();await pending;upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));}
});
it('REQUIRED: caller cancellation disposes explicit fallback wait instead of awaiting its full delay',async()=>{
 vi.useFakeTimers();resetModelErrorCache();const owner=new AbortController();const attempts:string[]=[];let returned=false;
 const pending=executeWithFallback({primary:{providerId:'wait-primary',modelId:'one'},chain:[{provider:{providerId:'wait-second',modelId:'two'},trigger:'error',waitMs:60000}],timeoutMs:30} as any,req(owner.signal),{execute:async p=>{attempts.push(p);throw new ProviderError('fixture failure',p,500,false);}},{globalTimeoutMs:30}).catch(e=>e).finally(()=>returned=true);
 try{
  await vi.advanceTimersByTimeAsync(0);owner.abort(new DOMException('fixture cancel','AbortError'));await vi.advanceTimersByTimeAsync(40);
  receipt('fallback-wait',{attempts,returnedAt40ms:returned,pendingTimers:vi.getTimerCount()});expect(returned).toBe(true);expect(attempts).toEqual(['wait-primary']);
 }finally{await vi.advanceTimersByTimeAsync(60000);await pending;}
});
it('REQUIRED: unstarted primary quota wait is interruptible and does not require quota cleanup',async()=>{
 vi.useFakeTimers();resetModelErrorCache();const owner=new AbortController();let entered=false,returned=false,dispatches=0,release!:()=>void;
 const gate=new Promise<void>(r=>release=r);
 const pending=executeWithFallback({primary:{providerId:'quota-primary',modelId:'one'},chain:[],timeoutMs:30} as any,req(owner.signal),{execute:async()=>{dispatches++;throw new Error('must not dispatch');}},{globalTimeoutMs:30,tenantId:'fixture',quotaService:{checkQuota:async()=>{entered=true;await gate;}} as any}).catch(e=>e).finally(()=>returned=true);
 try{await vi.advanceTimersByTimeAsync(0);expect(entered).toBe(true);owner.abort(new DOMException('fixture cancel','AbortError'));await vi.advanceTimersByTimeAsync(40);
 receipt('primary-quota-cancel',{returnedAt40ms:returned,dispatches,pendingTimers:vi.getTimerCount()});expect(returned).toBe(true);expect(dispatches).toBe(0);
 }finally{release();await vi.advanceTimersByTimeAsync(0);await pending;}
});
