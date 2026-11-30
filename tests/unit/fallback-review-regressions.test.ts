import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { attachCredentialPoolFailure, ProviderError } from '@dmr-x/core';
import { inspect } from 'node:util';
import { executeWithFallback, executeWithHedging, executeWithMultiBindingFallback, resetModelErrorCache, resetHedgeState, isModelOnErrorCooldown } from '../../services/router/src/fallback/fallback-executor.js';
const request:any={modality:'llm',model:'fixture',stream:false,metadata:{costFilter:'free'},messages:[{role:'user',content:'synthetic'}]};
const binding=(providerId:string,modelId='fixture')=>({providerId,modelId,adapterType:'openai',score:1});
const plan=(chain:any[]=[])=>({primary:binding('p'),chain,timeoutMs:1000,maxRetries:1});
const step=(p:string,waitMs=0)=>({provider:binding(p),trigger:'error' as const,waitMs});
const good=():any=>({modality:'llm',message:{role:'assistant',content:'ok'}});
const validation=(p:string)=>{const error=new ProviderError('safe validation',p,422,false);Object.assign(error.details!,{requestValidation:true,validationIssues:[{path:'body.messages[0].content',code:'string_type'}]});return error;};
beforeEach(()=>{resetModelErrorCache();resetHedgeState();vi.useFakeTimers();vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('External network prohibited'));});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllEnvs();});
it('R1: structured provider-capacity validation does not remove context-window recovery',async()=>{
 vi.mocked(globalThis.fetch).mockResolvedValue(Response.json({error:{message:'maximum context window exceeded'},detail:[{loc:['body','max_tokens'],type:'less_than_equal',input:32000,msg:'private-echo'}]},{status:422}));
 const adapter=new GenericOpenAIAdapter('p');await adapter.initialize({baseUrl:'https://synthetic.invalid/v1',apiKey:'synthetic'});
 try {
 const error=await adapter.execute(request).catch(e=>e);
 const pending=executeWithFallback(plan([step('q',1)]),request,{execute:async p=>{if(p==='p')throw error;return good();}}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(2);const result=await pending;
 expect(result.message?.content).toBe('ok');
 } finally {await adapter.dispose();}
});
it('R3: terminal deadline is not swallowed by final sequential quota admission',async()=>{
 const pending=executeWithFallback(plan([step('q',1)]),request,{execute:async p=>{throw new ProviderError('upstream failed',p,500);}},{globalTimeoutMs:30,tenantId:'fixture',quotaService:{checkQuota:async(_tenant:string,p:string)=>p==='q'?new Promise(()=>{}):undefined} as any}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(30);
 const error=await pending;
 expect(error.code).toBe('FALLBACK_DEADLINE_EXCEEDED');
});
it('R2a: key retry 422 must not dispatch a third request',async()=>{
 const calls:string[]=[];
 const pending=executeWithFallback(plan([step('q',1)]),request,{execute:async p=>{calls.push(p);if(calls.length===1)throw new ProviderError('rate limit',p,429,true);if(p==='p')throw validation(p);return good();}},{keyRotationService:{getNextKey:()=> 'synthetic'} as any}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(2);await pending;
 expect(calls).toEqual(['p','p']);
});
it('R2b: parallel validation must not cool the rejected model',async()=>{
 const pending=executeWithFallback(plan([step('q1'),step('q2'),step('q3',1)]),request,{execute:async p=>{if(p==='q1')throw validation(p);if(p==='q3')return good();throw new ProviderError('failed',p,500);}}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(2);await pending;
 expect(isModelOnErrorCooldown('q1','fixture')).toBe(false);
});
it('R2c: hedge failure first must not replay later primary validation',async()=>{
 vi.stubEnv('DMRX_HEDGE_DELAY_MS','1');const calls:string[]=[];let rejectPrimary:(e:Error)=>void;
 const pending=executeWithHedging(plan([step('h')]),request,{execute:async p=>{calls.push(p);if(p==='h'){setTimeout(()=>rejectPrimary(validation('p')),5);throw validation(p);}if(calls.length===1)return new Promise((_resolve,reject)=>{rejectPrimary=reject;});throw validation(p);}}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(10);await pending;
 expect(calls).toEqual(['p','h']);
});
it('R4: same-provider models preserve earliest distinct binding reset',async()=>{
 const p=plan([{provider:binding('p','model1'),trigger:'error',waitMs:0},step('q')]);p.primary.modelId='model0';
 const error=await executeWithFallback(p,request,{execute:async(provider,model)=>{throw new ProviderError('limited',provider,429,true,{'retry-after':provider==='q'?'180':model==='model0'?'47':'120'});}}).catch(e=>e);
 expect(error.retryAfter).toBe(47);
});
it('G1: cross-binding fast failures consume one absolute request budget',async()=>{
 const pending=executeWithMultiBindingFallback(plan(),request,{execute:async p=>{await new Promise(r=>setTimeout(r,20));if(p==='p')throw new ProviderError('failed',p,500);return good();}},{primary:{providerId:'p',modelId:'fixture',priority:0},fallbacks:[{providerId:'q',modelId:'fixture',priority:1}],crossBindingFailover:true},{globalTimeoutMs:30}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(40);const result=await pending;
 expect(result.code).toBe('FALLBACK_DEADLINE_EXCEEDED');
});

it.each(['max_tokens', 'max_completion_tokens', 'temperature'] as const)('R1 control: %s bounds recover without raw input or health poisoning', async field => {
 vi.mocked(fetch).mockResolvedValue(Response.json({detail:[{loc:['body',field],type:'less_than_equal',input:'private-input',msg:'private-message'}]},{status:422,headers:{'x-private':'private-header'}}));
 const adapter=new GenericOpenAIAdapter('p'); await adapter.initialize({baseUrl:'https://synthetic.invalid/v1'});
 try {
  const error=await adapter.execute(request).catch(e=>e);
  expect(error.details.requestValidation).toBe(false);
  expect(error.details.fallbackCategory).toBe(field==='temperature'?'provider_constraint':'context_window');
  expect(error.headers).toBeUndefined(); expect(error.cause).toBeUndefined(); expect(inspect(error,{depth:10})).not.toContain('private-');
  const pending=executeWithFallback(plan([step('q1'),step('q2')]),request,{execute:async p=>{if(p==='q2')return good();throw error;}}).catch(e=>e);
  const result=await pending; expect(result.message?.content).toBe('ok');
  expect(result.fallback.reason).toBe(field==='temperature'?'provider_constraint':'context_window');
  expect(isModelOnErrorCooldown('p','fixture')).toBe(false);
  expect(isModelOnErrorCooldown('q1','fixture')).toBe(false);
 } finally {await adapter.dispose();}
});

it('R2: 429 followed by schema failure returns the exact rejection without new health failures', async()=>{
 const failure=validation('p');const calls:string[]=[];const onFailure=vi.fn();const learnLimitFromError=vi.fn();
 const rls={checkLimit:()=>({allowed:true}),acquireConcurrencySlot:vi.fn(),releaseConcurrencySlot:vi.fn(),addPenalty:vi.fn(),recordRateLimitHit:vi.fn(),learnLimitFromError,recordUsage:async()=>{}};
 const error=await executeWithFallback(plan([step('q')]),request,{execute:async p=>{calls.push(p);throw calls.length===1?new ProviderError('limited',p,429):failure;}},{onFailure,rateLimitService:rls as any,keyRotationService:{getNextKey:()=> 'synthetic'} as any}).catch(e=>e);
 expect(error).toBe(failure); expect(calls).toEqual(['p','p']);expect(onFailure).toHaveBeenCalledTimes(1);expect(learnLimitFromError).toHaveBeenCalledTimes(1);expect(isModelOnErrorCooldown('p','fixture')).toBe(false);
});

it.each([false,true])('R2: parallel rejection is terminal in either completion order (schema first=%s)',async schemaFirst=>{
 const calls:string[]=[];const failure=validation('q1');const onFailure=vi.fn();
 const pending=executeWithFallback(plan([step('q1'),step('q2'),step('later',1)]),request,{execute:async p=>{
  calls.push(p);if(p==='p')throw new ProviderError('failed',p,500);
  await new Promise(r=>setTimeout(r,p==='q1'?(schemaFirst?1:2):(schemaFirst?2:1)));
  if(p==='q1')throw failure;throw new ProviderError('failed',p,500);
 }},{onFailure}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(5); expect(await pending).toBe(failure);expect(calls).toEqual(['p','q1','q2']);expect(isModelOnErrorCooldown('q1','fixture')).toBe(false);expect(onFailure.mock.calls.flat()).not.toContain('q1');
});

it('R2: parallel schema rejection stops siblings still waiting for quota admission',async()=>{
 const calls:string[]=[];const failure=validation('q1');
 const pending=executeWithFallback(plan([step('q1'),step('q2')]),request,{execute:async p=>{calls.push(p);throw p==='q1'?failure:new ProviderError('failed',p,500);}},{tenantId:'fixture',quotaService:{checkQuota:async(_t:string,p:string)=>{if(p==='q2')await new Promise(r=>setTimeout(r,5));}} as any}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(10);expect(await pending).toBe(failure);expect(calls).toEqual(['p','q1']);expect(isModelOnErrorCooldown('q2','fixture')).toBe(false);
});

it.each(['primary','hedge'] as const)('R2: %s schema rejection wins over a pending sibling without cooldown or replay',async first=>{
 vi.stubEnv('DMRX_HEDGE_DELAY_MS','1');const calls:string[]=[];const failure=validation(first==='primary'?'p':'h');const onFailure=vi.fn();
 const pending=executeWithHedging(plan([step('h')]),request,{execute:async p=>{calls.push(p);await new Promise(r=>setTimeout(r,(p==='p')===(first==='primary')?3:8));throw (p==='p')===(first==='primary')?failure:new ProviderError('failed',p,500);}},{onFailure}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(5);expect(await pending).toBe(failure);expect(calls).toEqual(['p','h']);expect(isModelOnErrorCooldown(failure.providerId,'fixture')).toBe(false);expect(onFailure.mock.calls.flat()).not.toContain(failure.providerId);
 await vi.advanceTimersByTimeAsync(10);expect(calls).toEqual(['p','h']);
});

it('R2: a nonterminal hedge failure does not replay later primary schema rejection',async()=>{
 vi.stubEnv('DMRX_HEDGE_DELAY_MS','1');const calls:string[]=[];const failure=validation('p');
 const pending=executeWithHedging(plan([step('h')]),request,{execute:async p=>{calls.push(p);await new Promise(r=>setTimeout(r,p==='p'?5:1));throw p==='p'?failure:new ProviderError('failed',p,500);}}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(10);expect(await pending).toBe(failure);expect(calls).toEqual(['p','h']);expect(isModelOnErrorCooldown('p','fixture')).toBe(false);
});

it.each([false,true])('R4: concurrent same-provider resets retain earliest eligible model (reverse=%s)',async reverse=>{
 const routing=plan([{provider:binding('p','model0'),trigger:'error',waitMs:0},{provider:binding('p','model1'),trigger:'error',waitMs:0}]);routing.primary=binding('q');
 const pending=executeWithFallback(routing,request,{execute:async(p,m)=>{if(p==='p')await new Promise(r=>setTimeout(r,(m==='model0')===reverse?2:1));throw new ProviderError('limited',p,429,true,{'retry-after':p==='q'?'180':m==='model0'?'47':'120'});}}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(5);expect((await pending).retryAfter).toBe(47);
});

it('R4 control: proven provider-wide credential rejection still blocks sibling models',async()=>{
 const error=attachCredentialPoolFailure(new ProviderError('rejected','p',401),2,[401,401]);
 await executeWithFallback(plan(),request,{execute:async()=>{throw error;}}).catch(e=>e);
 const calls:string[]=[];const routing=plan([{provider:binding('p','other'),trigger:'error',waitMs:0}]);
 const result=await executeWithFallback(routing,request,{execute:async p=>{calls.push(p);return good();}}).catch(e=>e);
 expect(result.code).toBe('PROVIDER_UNAVAILABLE');expect(result.retryAfter).toBe(900);expect(calls).toEqual([]);expect(isModelOnErrorCooldown('p','other')).toBe(true);
});

it('G1 control: explicit disabled global budget stays disabled across bindings',async()=>{
 const pending=executeWithMultiBindingFallback(plan(),request,{execute:async p=>{await new Promise(r=>setTimeout(r,20));if(p==='p')throw new ProviderError('failed',p,500);return good();}},{primary:{providerId:'p',modelId:'fixture',priority:0},fallbacks:[{providerId:'q',modelId:'fixture',priority:1}],crossBindingFailover:true},{globalTimeoutMs:0}).catch(e=>e);
 await vi.advanceTimersByTimeAsync(40);expect((await pending).message?.content).toBe('ok');
});

it('R4: repeated failures of one binding do not advertise another key as independent quota',async()=>{
 let attempts=0;
 const result=await executeWithFallback(plan([step('q')]),request,{execute:async p=>{attempts++;throw new ProviderError('limited',p,429,true,{'retry-after':p==='q'?'180':attempts===1?'47':'120'});}},{keyRotationService:{getNextKey:()=> 'synthetic'} as any}).catch(e=>e);
 expect(result.retryAfter).toBe(120);
});

it.each([
 [{loc:['body','max_tokens'],type:'string_type'}],
 [{loc:['body','max_tokens'],type:'less_than_equal'},{loc:['body','messages'],type:'list_type'}],
 [{loc:['body','unknown-private-field'],type:'unknown-private-code'}],
])('R1 control: schema or unknown constraints do not grant broad 422 replay',async(...issues)=>{
 vi.mocked(fetch).mockResolvedValue(Response.json({detail:issues},{status:422}));
 const adapter=new GenericOpenAIAdapter('p');await adapter.initialize({baseUrl:'https://synthetic.invalid/v1'});
 try {
  const failure=await adapter.execute(request).catch(e=>e);const calls:string[]=[];
  const result=await executeWithFallback(plan([step('q')]),request,{execute:async p=>{calls.push(p);throw failure;}}).catch(e=>e);
  expect(result).toBe(failure);expect(calls).toEqual(['p']);expect(isModelOnErrorCooldown('p','fixture')).toBe(false);expect(inspect(failure,{depth:10})).not.toContain('private-');
 } finally {await adapter.dispose();}
});
