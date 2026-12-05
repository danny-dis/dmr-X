import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { geminiNativeRoutes } from '../../apps/gateway/src/routes/gemini.routes.js';

/**
 * Native Gemini `POST /v1beta/models/<model>:countTokens`.
 *
 * The official SDK builds that URL itself; before this route existed the
 * gateway answered 404 and `client.countTokens()` was unusable against DMR-X.
 *
 * These tests register ONLY `geminiNativeRoutes` and decorate a `router`
 * whose `route()` throws if it is ever called, so a green run proves
 * countTokens is served from the local tokenizer and never reaches the
 * inference pipeline.
 */
const apps: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

async function buildApp() {
  const app = Fastify({ logger: false });
  apps.push(app);
  const route = vi.fn(async () => {
    throw new Error('inference must not be invoked by countTokens');
  });
  const getAdapter = vi.fn(() => {
    throw new Error('adapter must not be invoked by countTokens');
  });
  app.decorate('router', { route });
  app.decorate('getAdapter', getAdapter);
  await app.register(geminiNativeRoutes);
  return { app, route, getAdapter };
}

const CONTENTS = {
  contents: [{ role: 'user', parts: [{ text: 'hello world from the gateway token counter' }] }],
};

describe('Gemini native countTokens', () => {
  it('answers totalTokens with tokenizer/estimate metadata and no inference', async () => {
    const { app, route, getAdapter } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/v1beta/models/gemini-2.5-flash:countTokens',
      payload: CONTENTS,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Number.isInteger(body.totalTokens)).toBe(true);
    expect(body.totalTokens).toBeGreaterThan(0);
    // Gemini models resolve to the local heuristic tokenizer, so the count is
    // an estimate and must say so instead of claiming Google's server count.
    expect(body.tokenizerUsed).toBe('heuristic');
    expect(body.estimated).toBe(true);
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
  });

  it('accepts the generateContent-style wrapper body', async () => {
    const { app, route } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/v1/models/gemini-2.5-flash:countTokens',
      payload: {
        generateContentRequest: {
          ...CONTENTS,
          systemInstruction: { role: 'user', parts: [{ text: 'You are terse.' }] },
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Number.isInteger(body.totalTokens)).toBe(true);
    expect(body.totalTokens).toBeGreaterThan(0);
    expect(route).not.toHaveBeenCalled();
  });

  it('rejects an invalid body with the Google wire error envelope', async () => {
    const { app, route } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/v1beta/models/gemini-2.5-flash:countTokens',
      payload: { contents: 'not-an-array' },
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error?.code).toBe(400);
    expect(typeof body.error?.message).toBe('string');
    expect(typeof body.error?.status).toBe('string');
    expect(route).not.toHaveBeenCalled();
  });

  it('keeps the existing <model>:<action> dispatcher behaviour for other actions', async () => {
    const { app, route } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/v1beta/models/gemini-2.5-flash:deleteContent',
      payload: CONTENTS,
    });

    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error?.code).toBe(404);
    expect(body.error?.status).toBe('NOT_FOUND');
    expect(String(body.error?.message)).toContain('Unsupported Gemini action');
    expect(route).not.toHaveBeenCalled();
  });
});
