import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { appFixture, db, key, reset, state } from './fixtures/provider-hotactivation-admin.js';

let app: Awaited<ReturnType<typeof appFixture>>;
const normalDiscovery = state.discovery;
beforeEach(async () => {
  reset(); state.discovery = normalDiscovery;
  key('existing-key', 'fixture-existing-bearer');
  db.prepare(`INSERT INTO model_profiles(id,provider_id,model_id,input_cost_per_1k,output_cost_per_1k)
    VALUES (?,?,?,?,?)`).run('serving', 'p1', 'known-serving', 0, 0);
  db.prepare(`INSERT INTO model_profiles(id,provider_id,model_id,is_active,operator_disabled)
    VALUES (?,?,?,?,?)`).run('disabled', 'p1', 'operator-disabled', 0, 1);
  app = await appFixture();
});
afterEach(async () => { state.discovery = normalDiscovery; await app.close(); });
afterAll(() => db.close());

for (const failure of ['unsupported-404', 'listing-denied-403', 'listing-timeout']) {
  test(`optional ${failure} does not demote a previously serving provider`, async () => {
    state.discovery = async () => { throw new Error('fixture-private-discovery-' + failure); };
    const response = await app.inject({ method: 'PUT', url: '/admin/providers/p1', payload: { enabled: true } });
    expect(response.statusCode).toBe(200);
    expect(db.prepare('SELECT is_healthy FROM providers WHERE id=?').get('p1')).toEqual({ is_healthy: 1 });
    expect(response.json().runtime).toMatchObject({ ready: false, keyCount: 1, stage: 'discovery' });
    expect(state.pool).toEqual(['fixture-existing-bearer']);
    expect(state.calls).toContain('initialize');
    expect(state.calls).toContain('publish');
    expect(db.query('SELECT model_id,is_active,operator_disabled,input_cost_per_1k,output_cost_per_1k FROM model_profiles ORDER BY model_id').all()).toEqual([
      { model_id: 'known-serving', is_active: 1, operator_disabled: 0, input_cost_per_1k: 0, output_cost_per_1k: 0 },
      { model_id: 'operator-disabled', is_active: 0, operator_disabled: 1, input_cost_per_1k: null, output_cost_per_1k: null },
    ]);
    expect(response.body).not.toContain('fixture-private-discovery');
  });
}

test('genuine adapter initialization failure remains unavailable', async () => {
  state.failInitialize = true;
  const response = await app.inject({ method: 'PUT', url: '/admin/providers/p1', payload: { enabled: true } });
  expect(response.statusCode).toBe(200);
  expect(response.json().runtime.ready).toBe(false);
  expect(db.prepare('SELECT is_healthy FROM providers WHERE id=?').get('p1')).toEqual({ is_healthy: 0 });
  expect(response.body).not.toContain('fixture private error');
});

test('discovery remains not-ready when republication also fails', async () => {
  state.discovery = async () => { throw new Error('fixture-private-listing'); };
  state.failPublish = true;
  const response = await app.inject({ method: 'PUT', url: '/admin/providers/p1', payload: { enabled: true } });
  expect(response.statusCode).toBe(200);
  expect(response.json().runtime).toMatchObject({ ready: false, stage: 'discovery' });
  expect(db.prepare('SELECT is_healthy FROM providers WHERE id=?').get('p1')).toEqual({ is_healthy: 1 });
  expect(state.calls).toContain('publish');
  expect(response.body).not.toContain('fixture-private-listing');
  expect(response.body).not.toContain('fixture private publish');
});
