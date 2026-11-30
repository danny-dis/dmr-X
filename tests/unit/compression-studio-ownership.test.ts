import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
const mode = vi.hoisted(() => ({ local: false, managed: false }));
vi.mock('@dmr-x/db', () => ({ getDb: vi.fn(() => { throw new Error('Preview must not access DB'); }) }));
vi.mock('@dmr-x/utils', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('../../apps/gateway/src/middleware/auth.middleware.js', () => ({
  cachedAdminKey: 'fixture-admin',
  get LOCAL_MODE() { return mode.local; },
  get DEPLOYMENT_MODE() { return mode.managed ? 'managed' : 'selfhosted'; },
}));
import { compressionRoutes } from '../../apps/gateway/src/routes/compression.routes.js';
const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => { mode.local = false; mode.managed = false; await Promise.all(apps.splice(0).map(app => app.close())); });
async function fixture(tenant = false) {
  const app = Fastify(); apps.push(app);
  if (tenant) app.addHook('onRequest', async request => { (request as any).tenant = { id: 'tenant-a', role: 'admin' }; });
  await app.register(compressionRoutes);
  return app;
}
it('does not expose previews anonymously or elevate tenant admins into budget readers', async () => {
  const anonymous = await fixture();
  expect((await anonymous.inject({ method: 'POST', url: '/compression/preview', payload: { text: 'text' } })).statusCode).toBe(401);
  const tenant = await fixture(true);
  expect((await tenant.inject({ method: 'POST', url: '/compression/preview', payload: { text: 'text' } })).statusCode).toBe(200);
  expect((await tenant.inject({ method: 'POST', url: '/admin/compression/preview', payload: { text: 'text' } })).statusCode).toBe(401);
  expect((await tenant.inject('/admin/compression/budgets')).statusCode).toBe(401);
});
it('preserves self-hosted global admin / local mode and managed-mode global denial', async () => {
  const app = await fixture();
  const request = { method: 'POST' as const, url: '/admin/compression/preview', payload: { text: 'text' }, headers: { authorization: 'Bearer fixture-admin' } };
  expect((await app.inject(request)).statusCode).toBe(200);
  mode.managed = true;
  expect((await app.inject(request)).statusCode).toBe(401);
  mode.managed = false; mode.local = true;
  expect((await app.inject({ ...request, headers: {} })).statusCode).toBe(200);
});
