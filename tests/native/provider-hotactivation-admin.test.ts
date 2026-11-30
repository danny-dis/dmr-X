import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { appFixture, catalog, db, key, reset, state } from './fixtures/provider-hotactivation-admin.js';
let app: Awaited<ReturnType<typeof appFixture>>;
const discovery = state.discovery;
beforeEach(async () => { reset(); state.discovery = discovery; app = await appFixture(); });
afterEach(async () => { await app.close(); });
afterAll(() => db.close());
const request = (method: string, url: string, payload?: object) => app.inject({ method, url, payload });

test('key addition installs the complete authoritative pool despite an open serving breaker', async () => {
 key('default','first'); key('inactive','stale',0);
 const response = await request('POST','/admin/providers/p1/keys',{ api_key:'second' });
 expect(response.statusCode).toBe(201);
 expect(response.json()).toMatchObject({ success:true, persisted:true, runtime:{ ready:true,keyCount:2 } });
 expect(state.pool).toEqual(['first','second']);
 expect(state.calls).toEqual(['initialize','pool','discovery','publish']);
 expect(db.query('SELECT * FROM settings').all()).toHaveLength(0);
});
test('key rotation and delete replace full, singleton and empty pools without legacy resurrection', async () => {
 key('default','first'); key('other','second');
 let response = await request('PUT','/admin/providers/p1/keys/other',{ api_key:'rotated' });
 expect(response.json().runtime).toMatchObject({ ready:true,keyCount:2 });
 expect(state.pool).toEqual(['first','rotated']);
 response = await request('DELETE','/admin/providers/p1/keys/other');
 expect(response.json().runtime).toMatchObject({ ready:true,keyCount:1 });
 expect(state.pool).toEqual(['first']);
 response = await request('PUT','/admin/providers/p1/keys/default',{ is_active:false });
 expect(response.json()).toMatchObject({ success:false,persisted:true,runtime:{ ready:false,stage:'credentials',keyCount:0 } });
 expect(state.pool).toEqual([]);
 response = await request('DELETE','/admin/providers/p1/keys/default');
 expect(response.json().runtime).toMatchObject({ ready:false,keyCount:0 });
 expect(state.pool).toEqual([]);
});
test('API key update persists explicit routing intent without reviving disabled or inactive models', async () => {
 key('default','first'); key('other','second');
 db.exec(`INSERT INTO model_profiles(id,provider_id,model_id,is_active,operator_disabled) VALUES
 ('m1','p1','mercury-2',0,0), ('m2','p1','mercury-2.5',0,1);`);
 const response = await request('PUT','/admin/providers/p1/api-key',{ api_key:'changed',routing_enabled:false });
 expect(response.json()).toMatchObject({ persisted:true,runtime:{ ready:true,keyCount:2 } });
 expect(state.pool).toEqual(['changed','second']);
 expect(db.query('SELECT is_active FROM model_profiles WHERE id IN (\'m1\',\'m2\')').all()).toEqual([{is_active:0},{is_active:0}]);
 const record = db.query('SELECT value FROM settings').get() as {value:string};
 expect(JSON.parse(record.value)).toMatchObject({providerId:'p1',enabled:false,source:'apikey'});
 expect(db.query('SELECT action FROM admin_audit_log').all()).toEqual([{action:'provider.routing_policy'}]);
});
test('activation explicitly authorizes only this provider and preserves model curation', async () => {
 key('default','first'); key('other','second');
 db.exec("INSERT INTO model_profiles(id,provider_id,model_id,is_active) VALUES ('curated','p1','mercury-2',0)");
 const response = await request('POST','/admin/providers/activate',{template_id:'inception',api_key:'changed'});
 expect(response.json()).toMatchObject({success:true,persisted:true,runtime:{ready:true,keyCount:2}});
 expect(state.pool).toEqual(['changed','second']);
 expect(db.query("SELECT is_active FROM model_profiles WHERE id='curated'").get()).toEqual({is_active:0});
 const record = db.query('SELECT value FROM settings').get() as {value:string};
 expect(JSON.parse(record.value)).toMatchObject({enabled:true,source:'activate'});
});
test('discovery persistence completes before publication and unions catalog capabilities', async () => {
 key('default','first');
 let finish!: () => void;
 const gate = new Promise<void>(resolve => { finish=resolve; });
 state.discovery = async () => { await gate; return discovery(); };
 const response = request('POST','/admin/providers/p1/keys',{api_key:'second'});
 await new Promise(resolve => setTimeout(resolve,30));
 try { expect(state.calls).not.toContain('publish'); }
 finally { finish(); await response; }
 expect(state.calls.at(-1)).toBe('publish');
 expect(db.query("SELECT supports_tool_use,supports_reasoning,input_cost_per_1k FROM model_profiles WHERE model_id='new-model'").get())
 .toEqual({supports_tool_use:1,supports_reasoning:1,input_cost_per_1k:null});
});
test('initialization failure is persisted unavailable and published before a sanitized not-ready response', async () => {
 key('default','first'); state.failInitialize=true;
 const response = await request('PUT','/admin/providers/p1/keys/default',{api_key:'changed'});
 expect(response.json()).toMatchObject({success:false,persisted:true,runtime:{ready:false,stage:'initialize'}});
 expect(response.body).not.toContain('fixture private');
 expect(db.query("SELECT is_healthy FROM providers WHERE id='p1'").get()).toEqual({is_healthy:0});
 expect(state.calls.at(-1)).toBe('publish');
});
test('discovery and publication failures cannot report serving success', async () => {
 key('default','first'); state.discovery = async () => { throw new Error('fixture private discovery'); };
 let response = await request('PUT','/admin/providers/p1/api-key',{api_key:'changed'});
 expect(response.json()).toMatchObject({success:false,persisted:true,runtime:{ready:false,stage:'discovery'}});
 state.discovery=discovery; state.failPublish=true;
 response = await request('PUT','/admin/providers/p1/api-key',{api_key:'next'});
 expect(response.json()).toMatchObject({success:false,persisted:true,runtime:{ready:false,stage:'publish'}});
 expect(response.body).not.toContain('fixture private');
});
test('manual discovery awaits candidate publication after preserving inactive rows and null pricing', async () => {
 key('default','first');
 db.exec("INSERT INTO model_profiles(id,provider_id,model_id,is_active) VALUES ('curated','p1','new-model',0)");
 const response = await request('POST','/admin/providers/p1/discover');
 expect(response.statusCode).toBe(200);
 expect(state.calls).toEqual(['discovery','publish']);
 expect(db.query("SELECT is_active FROM model_profiles WHERE id='curated'").get()).toEqual({is_active:0});
});
test('a saved API key is not evidence of upstream health', async () => {
 db.exec("UPDATE providers SET is_healthy=0 WHERE id='p1'"); key('default','first');
 await request('PUT','/admin/providers/p1/api-key',{api_key:'changed'});
 expect(db.query("SELECT is_healthy FROM providers WHERE id='p1'").get()).toEqual({is_healthy:0});
});
test('custom provider creation uses authoritative reconciliation and nullable discovery pricing', async () => {
 const response = await request('POST','/admin/providers',{name:'custom-lab',adapter_type:'generic-openai',
  base_url:'https://fixture.invalid/v1',api_key_ref:'custom-key'});
 expect(response.statusCode).toBe(201);
 expect(response.json()).toMatchObject({persisted:true,runtime:{ready:true,keyCount:1}});
 expect(state.calls).toEqual(['initialize','pool','discovery','publish']);
 expect(db.query('SELECT input_cost_per_1k FROM model_profiles').get()).toEqual({input_cost_per_1k:null});
 expect(db.query('SELECT * FROM settings').all()).toHaveLength(0);
});
test('general provider update mirrors changed credentials into the vault and preserves inactive models', async () => {
 key('default','first'); key('other','second');
 db.exec("INSERT INTO model_profiles(id,provider_id,model_id,is_active) VALUES ('curated','p1','new-model',0)");
 const response = await request('PUT','/admin/providers/p1',{oauth_access_token:'updated-token'});
 expect(response.json()).toMatchObject({persisted:true,runtime:{ready:true}});
 expect(db.query("SELECT oauth_access_token_encrypted FROM provider_keys WHERE id='default'").get())
 .toEqual({oauth_access_token_encrypted:'fixture:updated-token'});
 expect(state.calls).toEqual(['initialize','pool','discovery','publish']);
 expect(db.query("SELECT is_active FROM model_profiles WHERE id='curated'").get()).toEqual({is_active:0});
});
for (const [method,url,flow,payload] of [
 ['POST','/admin/providers/p1/oauth/authorize','client_credentials',{}],
 ['POST','/admin/providers/p1/oauth/callback','authorization_code',{code:'fixture',state:'fixture'}],
 ['GET','/admin/providers/p1/oauth/callback?code=fixture&state=fixture','authorization_code',undefined],
 ['POST','/admin/providers/p1/oauth/refresh','authorization_code',{}],
 ['POST','/admin/providers/p1/oauth/device-code/poll','device_code',{device_code:'fixture'}],
] as const) {
 test(`${method} ${url} reconciles current OAuth vault without reviving inactive models`, async () => {
  (catalog[0] as any).oauthConfig={flow};
  db.exec("UPDATE providers SET auth_method='oauth',oauth_refresh_token='fixture:refresh' WHERE id='p1'");
  db.exec("INSERT INTO model_profiles(id,provider_id,model_id,is_active) VALUES ('curated','p1','new-model',0)");
  key('default','first');
  const response = await request(method,url,payload);
  expect(response.statusCode).toBe(200);
  if (method !== 'GET') expect(response.json()).toMatchObject({persisted:true,runtime:{ready:true}});
  expect(state.calls).toEqual(['initialize','pool','discovery','publish']);
  expect(state.pool).toEqual(['oauth-current']);
  expect(db.query("SELECT api_key_encrypted FROM provider_keys WHERE id='default'").get())
   .toEqual({api_key_encrypted:'fixture:first'});
  expect(db.query("SELECT is_active FROM model_profiles WHERE id='curated'").get()).toEqual({is_active:0});
  expect(db.query('SELECT * FROM settings').all()).toHaveLength(0);
 });
}
