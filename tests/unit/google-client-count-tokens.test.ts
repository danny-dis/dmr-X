import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { geminiNativeRoutes } from '../../apps/gateway/src/routes/gemini.routes.js';
import { hashApiKeyWithSalt } from '@dmr-x/utils';
import { authMiddleware } from '../../apps/gateway/src/middleware/auth.middleware.js';
import { geminiRoutes } from '../../apps/gateway/src/routes/gemini.routes.js';

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock('@dmr-x/db', async () => ({
  MemoryCache: (await import('../../packages/db/src/cache.js')).MemoryCache,
  getDb,
}));

/**
 * Native Gemini `POST /v1beta/models/<model>:countTokens`.
 *
 * The official SDK builds that URL itself; before this route existed the
 * gateway answered 404 and `client.countTokens()` was unusable against DMR-X.
 *
 * Count tests register the real `geminiNativeRoutes` and decorate a `router`
 * whose `route()` throws if it is ever called, so a green run proves
 * countTokens is served from the local tokenizer and never reaches the
 * inference pipeline.
 */
const apps: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  getDb.mockReset();
});

async function buildApp(auth = false) {
  // Unexpected provider HTTP calls fail even if they bypass the router.
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('network forbidden'); }));
  const app = Fastify({ logger: false });
  apps.push(app);
  const route = vi.fn(async (_request?: unknown, _options?: unknown): Promise<unknown> => {
    throw new Error('inference must not be invoked by countTokens');
  });
  const getAdapter = vi.fn((_providerId?: string): unknown => {
    throw new Error('adapter must not be invoked by countTokens');
  });
  app.decorate('router', { route });
  app.decorate('getAdapter', getAdapter);
  if (auth) await app.register(authMiddleware);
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

describe('Gemini local count fidelity and validation', () => {
  it.each(['v1', 'v1beta'])('mounts /%s and accepts omitted roles and a native wrapper model', async (version) => {
    const { app, route, getAdapter } = await buildApp();
    const payload = { contents: [{ parts: [{ text: 'Hello' }] }], systemInstruction: { parts: [{ text: 'You are terse.' }] } };
    const url = `/${version}/models/gemini-2.5-flash:countTokens`;
    const flat = await app.inject({ method: 'POST', url, payload });
    const wrapped = await app.inject({ method: 'POST', url, payload: { generateContentRequest: { model: 'models/gemini-2.5-flash', ...payload } } });
    expect(flat.statusCode).toBe(200);
    expect(wrapped.statusCode).toBe(200);
    expect(flat.json()).toEqual({ totalTokens: 14, tokenizerUsed: 'heuristic', estimated: true });
    expect(wrapped.json()).toEqual(flat.json());
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('counts ordered multipart text and additional system text instead of returning a constant', async () => {
    const { app, route, getAdapter } = await buildApp();
    const url = '/v1beta/models/gemini-2.5-flash:countTokens';
    const send = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
    const single = await send({ contents: [{ role: 'user', parts: [{ text: 'Hello world' }] }] });
    const multipart = await send({ contents: [{ role: 'user', parts: [{ text: 'Hello ' }, { text: 'world' }] }] });
    const system = await send({ contents: [{ role: 'user', parts: [{ text: 'Hello world' }] }], systemInstruction: { role: 'user', parts: [{ text: 'You are ' }, { text: 'terse.' }] } });
    expect([single.statusCode, multipart.statusCode, system.statusCode]).toEqual([200, 200, 200]);
    expect(single.json().totalTokens).toBe(7);
    expect(multipart.json().totalTokens).toBe(single.json().totalTokens);
    expect(system.json().totalTokens).toBe(15);
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves converted function-response text in the count', async () => {
    const { app, route, getAdapter } = await buildApp();
    const send = (output: string) => app.inject({ method: 'POST', url: '/v1beta/models/gemini-2.5-flash:countTokens', payload: {
      contents: [{ role: 'function', parts: [{ functionResponse: { name: 'lookup', response: { output } } }] }],
    } });
    const short = await send('ok');
    const long = await send('A long synthetic tool result. '.repeat(20));
    expect([short.statusCode, long.statusCode]).toEqual([200, 200]);
    expect(short.json().totalTokens).toBeGreaterThan(0);
    expect(long.json().totalTokens).toBeGreaterThan(short.json().totalTokens);
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('labels non-Gemini aliases as estimates too', async () => {
    const { app, route, getAdapter } = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1beta/models/gpt-4o:countTokens', payload: CONTENTS });
    expect(res.statusCode).toBe(200);
    expect(res.json().totalTokens).toBeGreaterThan(0);
    expect(res.json().estimated).toBe(true);
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  const nestedFunctionResponseCases = ['flat', 'wrapped'].flatMap(form => [
    { form, name: 'nested parts.inlineData', extra: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } },
    { form, name: 'arbitrary unsupported nested field', extra: { unsupported: 'must not be stripped' } },
  ]);
  it.each(nestedFunctionResponseCases)('rejects $name in $form function responses without inference', async ({ form, extra }) => {
    const { app, route, getAdapter } = await buildApp();
    const generationRequest = {
      contents: [{ role: 'function', parts: [{ functionResponse: { name: 'lookup', response: { output: 'ok' }, ...extra } }] }],
    };
    const payload = form === 'wrapped' ? { generateContentRequest: generationRequest } : generationRequest;
    const url = form === 'wrapped' ? '/v1/models/gemini-2.5-flash:countTokens' : '/v1beta/models/gemini-2.5-flash:countTokens';
    const res = await app.inject({ method: 'POST', url, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 400, status: 'INVALID_ARGUMENT' });
    expect(res.json()).not.toHaveProperty('totalTokens');
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['flat', 'wrapped'])('preserves arbitrary JSON response data in a %s function response', async form => {
    const { app, route, getAdapter } = await buildApp();
    // These are application DATA keys inside response, not envelope fields.
    const response = { output: 'ok', unsupported: { nested: 'application data' }, parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] };
    const generationRequest = { contents: [{ role: 'function', parts: [{ functionResponse: { name: 'lookup', response } }] }] };
    const payload = form === 'wrapped' ? { generateContentRequest: generationRequest } : generationRequest;
    const res = await app.inject({ method: 'POST', url: '/v1beta/models/gemini-2.5-flash:countTokens', payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ totalTokens: Math.ceil(JSON.stringify(response).length / 4) + 4, tokenizerUsed: 'heuristic', estimated: true });
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  const invalid = [
    ['missing contents', {}],
    ['null', null],
    ['array', []],
    ['empty contents', { contents: [] }],
    ['empty parts', { contents: [{ role: 'user', parts: [] }] }],
    ['blank text', { contents: [{ role: 'user', parts: [{ text: '   ' }] }] }],
    ['unsupported part', { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://fixture' } }] }] }],
    ['inline image', { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } }] }] }],
    ['function call', { contents: [{ role: 'model', parts: [{ functionCall: { name: 'lookup', args: {} } }] }] }],
    ['thought text', { contents: [{ role: 'model', parts: [{ text: 'reasoning', thought: true }] }] }],
    ['tool declarations', { ...CONTENTS, tools: [{ functionDeclarations: [{ name: 'lookup' }] }] }],
    ['cached content', { ...CONTENTS, cachedContent: 'cachedContents/fixture' }],
    ['mixed text and unsupported data', { contents: [{ role: 'user', parts: [{ text: 'hello', inlineData: { mimeType: 'audio/wav', data: 'AAAA' } }] }] }],
    ['function-role text ignored by converter', { contents: [{ role: 'function', parts: [{ text: 'not a tool response' }] }] }],
    ['nontext system instruction', { ...CONTENTS, systemInstruction: { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: {} } }] } }],
    ['wrapper plus flat contents', { ...CONTENTS, generateContentRequest: CONTENTS }],
    ['malformed wrapper plus flat contents', { ...CONTENTS, generateContentRequest: null }],
    ['empty wrapper', { generateContentRequest: {} }],
  ] as const;
  it.each(invalid)('rejects %s explicitly without inference', async (_name, payload) => {
    const { app, route, getAdapter } = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1beta/models/gemini-2.5-flash:countTokens', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 400, status: 'INVALID_ARGUMENT' });
    expect(res.json()).not.toHaveProperty('totalTokens');
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON with a Gemini error and no inference', async () => {
    const { app, route, getAdapter } = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1beta/models/gemini-2.5-flash:countTokens', headers: { 'content-type': 'application/json' }, payload: '{' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 400, status: 'INVALID_ARGUMENT' });
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
  });

  it.each(['v1', 'v1beta'])('keeps existing auth middleware in front of /%s countTokens', async (version) => {
    const { app, route, getAdapter } = await buildApp(true);
    const url = `/${version}/models/gemini-2.5-flash:countTokens`;
    const denied = await app.inject({ method: 'POST', url, payload: CONTENTS });
    expect(denied.statusCode).toBe(401);
    expect(getDb).not.toHaveBeenCalled();
    const fixtureKey = 'synthetic-count-test-key';
    getDb.mockReturnValue({ prepare: () => ({ get: () => ({ id: `count-${version}`, key_hash: hashApiKeyWithSalt(fixtureKey), tenant_id: 'synthetic-tenant', role: 'developer', tenant_name: 'fixture' }), run: vi.fn() }) });
    const allowed = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${fixtureKey}` }, payload: CONTENTS });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().totalTokens).toBeGreaterThan(0);
    expect(getDb).toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
    expect(getAdapter).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('registered Gemini generation remains separate', () => {
  const response = {
    modality: 'llm', providerId: 'fixture', modelId: 'gemini-2.5-flash', finishReason: 'stop',
    message: { role: 'assistant', content: 'Synthetic answer.' },
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  it.each(['v1', 'v1beta'])('preserves /%s native generation and URL model selection', async (version) => {
    const { app, route, getAdapter } = await buildApp();
    route.mockResolvedValueOnce({ plan: { primary: { providerId: 'fixture', modelId: 'gemini-2.5-flash' } }, response });
    const res = await app.inject({ method: 'POST', url: `/${version}/models/gemini-2.5-flash:generateContent`, payload: CONTENTS });
    expect(res.statusCode).toBe(200);
    expect(res.json().candidates[0].content.parts).toEqual([{ text: 'Synthetic answer.' }]);
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-2.5-flash', stream: false }), expect.objectContaining({ path: '/v1beta/models/gemini-2.5-flash:generateContent' }));
    expect(getAdapter).not.toHaveBeenCalled();
  });

  it('preserves the DMR-X generation route', async () => {
    const { app, route } = await buildApp();
    await app.register(geminiRoutes, { prefix: '/v1' });
    route.mockResolvedValueOnce({ plan: { primary: { providerId: 'fixture', modelId: 'gemini-2.5-flash' } }, response });
    const res = await app.inject({ method: 'POST', url: '/v1/gemini/generateContent', payload: CONTENTS });
    expect(res.statusCode).toBe(200);
    expect(res.json().usageMetadata.totalTokenCount).toBe(15);
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ model: undefined }), expect.objectContaining({ path: '/v1/gemini/generateContent' }));
  });

  it('preserves native streaming dispatch and SSE terminal usage', async () => {
    const { app, route, getAdapter } = await buildApp();
    route.mockResolvedValueOnce({ plan: { primary: { providerId: 'fixture', modelId: 'gemini-2.5-flash' } } });
    const executeStream = vi.fn(async function* () {
      yield { type: 'token', data: { content: 'Synthetic stream.' } };
      yield { type: 'done', data: { finishReason: 'stop', usage: response.usage } };
    });
    getAdapter.mockReturnValueOnce({ executeStream });
    const res = await app.inject({ method: 'POST', url: '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', payload: CONTENTS });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = res.body.split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6)));
    expect(events.some(event => event.candidates[0].content.parts[0].text === 'Synthetic stream.')).toBe(true);
    expect(events.some(event => event.candidates[0].finishReason === 'STOP' && event.usageMetadata?.totalTokenCount === 15)).toBe(true);
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-2.5-flash', stream: true }), expect.objectContaining({ planOnly: true }));
    expect(executeStream).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-2.5-flash' }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
});
