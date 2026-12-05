import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { appendFileSync } from 'node:fs';
import { CohereAdapter } from '@dmr-x/adapters';
// '@dmr-x/router' is only linked under apps/gateway/node_modules (it is not a
// root dependency), so a root-level native test cannot resolve the bare
// specifier. Consume the same compiled package entry the gateway dist uses.
import { Router } from '../../services/router/dist/index.js';
import type { ProviderModel, UnifiedRequest } from '@dmr-x/core';
import { createGatewayAdapterExecutor } from '../../apps/gateway/dist/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/dist/lib/model-output-limit.js';

// Consume real private package exports + actual native SQLite and owned HTTP.
// No aliases back to source, no canonical DB/configuration or provider network.
test('Bun compiled dispatch applies exact SQLite model output caps and preserves lower caller budgets', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE providers(id TEXT PRIMARY KEY,name TEXT UNIQUE);
    CREATE TABLE model_profiles(provider_id TEXT,model_id TEXT,max_output_tokens INTEGER,context_window INTEGER);
    INSERT INTO providers VALUES ('native-provider','owned');
    INSERT INTO model_profiles VALUES ('native-provider','command-r7b-12-2024',4096,999999);`);
  const payloads: Array<{model:string;max_tokens:number}> = [];
  const upstream = Bun.serve({hostname:'127.0.0.1',port:0,fetch:async req=>{
    const payload = await req.json() as {model:string;max_tokens:number};payloads.push(payload);
    if(payload.max_tokens>4096)return Response.json({message:'TOO_MANY_TOKENS owned fixture'},{status:400});
    return Response.json({message:{role:'assistant',content:[{type:'text',text:'native bounded result'}]},finish_reason:'COMPLETE',usage:{tokens:{input_tokens:3,output_tokens:2}}});
  }});
  const adapter=new CohereAdapter();
  try {
    await adapter.initialize({baseUrl:`http://127.0.0.1:${upstream.port}`,apiKey:'owned-synthetic'});
    const router=new Router({enableDecomposition:false});
    router.setCandidates([{providerId:'native-provider',providerName:'owned',modelId:'command-r7b-12-2024',modality:'llm',intelligenceLayer:'executor',capabilityTier:'balanced',
      capabilities:[],costPerInputToken:0,costPerOutputToken:0,costPerImage:0,qualityScore:.9,isHealthy:true,contextLength:999999,maxOutputTokens:4096} satisfies ProviderModel]);
    router.setAdapterExecutor(createGatewayAdapterExecutor(()=>adapter,createModelOutputLimitResolver(db)));
    for(const cap of [32000,128]){
      const input:UnifiedRequest={modality:'llm',model:'owned/auto',stream:false,max_tokens:cap,messages:[{role:'user',content:'native owned fixture '+cap}],metadata:{}};
      const result=await router.route(input,{path:'/v1/chat/completions'});
      expect(result.response?.message?.content).toBe('native bounded result');expect(input.max_tokens).toBe(cap);
    }
    expect(payloads.map(p=>[p.model,p.max_tokens])).toEqual([['command-r7b-12-2024',4096],['command-r7b-12-2024',128]]);
    if(process.env.DMRX_CAPS_RECEIPT)appendFileSync(process.env.DMRX_CAPS_RECEIPT,JSON.stringify({runtime:Bun.version,payloads})+'\n');
  } finally {await adapter.dispose();db.close();await upstream.stop(true);}
});
