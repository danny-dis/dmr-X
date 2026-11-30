import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { appFixture, db, key, reset, state } from './fixtures/provider-hotactivation-admin.js';
const registry = await import('@dmr-x/registry');

let app: Awaited<ReturnType<typeof appFixture>>;
let discovery: ReturnType<typeof spyOn>;
beforeEach(async () => {
  reset();
  discovery = spyOn(registry, 'discoverOpenAIModels').mockImplementation(async () => {
    state.calls.push('discovery');
    return state.discovery();
  });
  app = await appFixture();
});
afterEach(async () => { discovery.mockRestore(); await app.close(); });
afterAll(() => db.close());

for (const mixed of [false, true]) {
  test(`${mixed ? 'mixed-vault' : 'OAuth-only'} discovery uses the runtime-selected OAuth bearer`, async () => {
    if (mixed) key('higher-priority-api', 'unrelated-api');
    db.prepare(`INSERT INTO provider_keys(id,provider_id,auth_method,oauth_access_token_encrypted)
      VALUES (?,?,?,?)`).run('oauth', 'p1', 'oauth', 'fixture:selected-oauth');
    db.exec("UPDATE providers SET auth_method='oauth' WHERE id='p1'");
    const response = await app.inject({ method: 'PUT', url: '/admin/providers/p1', payload: { enabled: true } });
    expect(response.statusCode).toBe(200);
    expect(response.json().runtime.ready).toBe(true);
    expect(state.pool).toEqual(['selected-oauth']);
    expect(discovery).toHaveBeenLastCalledWith({
      baseUrl: 'https://fixture.invalid/v1', apiKey: 'selected-oauth', throwOnError: true,
    });
    await app.inject({ method: 'POST', url: '/admin/providers/p1/discover' });
    expect(discovery).toHaveBeenLastCalledWith({
      baseUrl: 'https://fixture.invalid/v1', apiKey: 'selected-oauth', throwOnError: true,
    });
  });
}

test('fresh catalog activation retains unknown token and image prices through mounted registration', async () => {
  db.exec('DELETE FROM providers');
  const response = await app.inject({ method: 'POST', url: '/admin/providers/activate', payload: {
    template_id: 'inception', api_key: 'fixture-api',
  } });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ success: true, persisted: true, runtime: { ready: true } });
  expect(db.query(`SELECT input_cost_per_1k, output_cost_per_1k, cost_per_image
    FROM model_profiles WHERE model_id='new-model'`).get()).toEqual({
    input_cost_per_1k: null, output_cost_per_1k: null, cost_per_image: null,
  });
});
