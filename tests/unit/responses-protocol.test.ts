import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { responsesRoutes } from '../../apps/gateway/src/routes/responses.routes.js';
import { convertResponsesRequestToChat, convertChatResponseToResponses } from '../../apps/gateway/src/converters/responses-converter.js';
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
async function fixture(handler: any, timeoutMs = 1000, maxResponseBytes = 8 * 1024 * 1024) {
  const app = Fastify(); apps.push(app);
  app.post('/v1/chat/completions', handler);
  await app.register(responsesRoutes, { timeoutMs, maxResponseBytes });
  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, url: `http://127.0.0.1:${(app.server.address() as any).port}/v1/responses` };
}
const body = { model: 'auto-free', input: 'hello' };
function chunk(delta: any, finish_reason: any = null, extra = {}) { return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`; }
function events(text: string) { return text.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.split('\ndata: ')[1])); }
describe('Responses minimal stateless bridge', () => {
  it('preserves instructions, history, tool schemas, choice and outputs', () => {
    const chat = convertResponsesRequestToChat({ ...body, instructions: 'system', input: [
      { role: 'developer', content: [{ type: 'input_text', text: 'dev' }] },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"x":1}' },
      { type: 'function_call_output', call_id: 'c1', output: 'answer' },
    ], tools: [{ type: 'function', name: 'f', strict: true, parameters: { type: 'object' } }], tool_choice: { type: 'function', name: 'f' }, max_output_tokens: 99 });
    expect(chat.messages).toEqual([{ role: 'system', content: 'system' }, { role: 'system', content: [{ type: 'text', text: 'dev' }] }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'answer' }]);
    expect(chat.tools[0].function).toMatchObject({ name: 'f', strict: true });
    expect(chat.tool_choice).toEqual({ type: 'function', function: { name: 'f' } });
    expect(chat.max_tokens).toBe(99);
  });
  it('groups parallel function calls with their assistant text before outputs', () => {
    const chat = convertResponsesRequestToChat({ ...body, input: [
      { role: 'assistant', content: 'I will check both.' },
      { type: 'function_call', call_id: 'a', name: 'lookup', arguments: '{}' },
      { type: 'function_call', call_id: 'b', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'a', output: 'A' },
      { type: 'function_call_output', call_id: 'b', output: 'B' },
    ] });
    expect(chat.messages).toHaveLength(3);
    expect(chat.messages[0]).toMatchObject({ role: 'assistant', content: 'I will check both.', tool_calls: [{ id: 'a' }, { id: 'b' }] });
    expect(chat.messages.slice(1).map((m: any) => m.tool_call_id)).toEqual(['a', 'b']);
  });
  it('nonstream deadline closes any canonical work that started', async () => {
    let started = false; let release!: () => void; let closed!: () => void;
    const gate = new Promise<void>(resolve => release = resolve);
    const canonicalClosed = new Promise<void>(resolve => closed = resolve);
    const { url } = await fixture(async (_req: any, reply: any) => { started = true; reply.raw.once('close', closed); await gate; }, 100);
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      // On a starved host the dispatch can abort before its handler starts,
      // which surfaces as 502. Once canonical work has started, the deadline
      // must produce 504 and socket closure is mandatory, not a sleep.
      if (started) {
        expect(response.status).toBe(504);
        await Promise.race([canonicalClosed, new Promise((_, reject) => {
          closeTimer = setTimeout(() => reject(new Error('Canonical work was not cancelled')), 1500);
        })]);
      } else {
        expect([502, 504]).toContain(response.status);
      }
    } finally { if (closeTimer !== undefined) clearTimeout(closeTimer); release(); }
  });
  it.each([{ previous_response_id: 'resp_old' }, { store: true }, { conversation: 'old' }, { background: true }, { reasoning: { effort: 'high' } }, { text: { format: { type: 'json_schema' } } }, { input: [{ type: 'item_reference', id: 'old' }] }, { input: [{ role: 'user', content: [{ type: 'input_audio' }] }] }, { tools: [{ type: 'web_search' }] }])('fails closed for unsupported %j', options => { expect(() => convertResponsesRequestToChat({ ...body, ...options })).toThrow(); });
  it('nonstream forwards key/tenant/cost policy without client Host or length', async () => {
    const { app } = await fixture((req: any, reply: any) => {
      expect(req.headers.authorization).toBe('Bearer original'); expect(req.headers['x-api-key']).toBe('key');
      expect(req.headers['x-tenant-id']).toBe('tenant'); expect(req.headers['x-cost-filter']).toBe('free');
      expect(req.headers.host).not.toBe('evil.invalid');
      return reply.header('x-dmrx-test', 'canonical').send({ model: 'routed', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
    });
    const response = await app.inject({ method: 'POST', url: '/v1/responses', headers: { authorization: 'Bearer original', 'x-api-key': 'key', 'x-tenant-id': 'tenant', 'x-cost-filter': 'free', host: 'evil.invalid' }, payload: body });
    expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({ status: 'completed', model: 'routed', usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } });
    expect(response.headers['x-dmrx-test']).toBe('canonical');
  });
  it('returns truthful validation and canonical policy errors', async () => {
    const { app } = await fixture((_req: any, reply: any) => reply.code(403).send({ error: { message: 'denied' } }));
    expect((await app.inject({ method: 'POST', url: '/v1/responses', payload: { ...body, previous_response_id: 'old' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/responses', payload: body })).statusCode).toBe(403);
  });
  it.each([200, 403])('bounds canonical nonstream response bytes for status %s', async status => {
    const { app } = await fixture((_req: any, reply: any) => reply.code(status).send(status === 200
      ? { choices: [{ message: { content: 'x'.repeat(2048) }, finish_reason: 'stop' }] }
      : { error: { message: 'x'.repeat(2048) } }), 2000, 256);
    const response = await app.inject({ method: 'POST', url: '/v1/responses', payload: body });
    expect(response.statusCode).toBe(502);
    expect(response.json().error.message).toMatch(/body limit/i);
    expect(response.body.length).toBeLessThan(256);
  });
  it.each([-1, 0, 1])('enforces inclusive chunked UTF-8 byte boundary delta=%s', async delta => {
    const prefix = 'é😀';
    const overhead = Buffer.byteLength(JSON.stringify({ error: { message: prefix } }));
    const message = prefix + 'x'.repeat(256 - overhead + delta);
    const encoded = Buffer.from(JSON.stringify({ error: { message } }));
    const { app } = await fixture((_req: any, reply: any) => {
      reply.hijack(); reply.raw.writeHead(400, { 'content-type': 'application/json' });
      reply.raw.write(encoded.subarray(0, 24)); reply.raw.end(encoded.subarray(24));
    }, 2000, 256);
    const response = await app.inject({ method: 'POST', url: '/v1/responses', payload: body });
    expect(response.statusCode).toBe(delta <= 0 ? 400 : 502);
    if (delta <= 0) expect(response.json().error.message).toBe(message);
    else expect(response.json().error.message).toMatch(/body limit/i);
  });
  it('streams live before canonical completion, fragmented CRLF, tools and usage', async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
    const { url } = await fixture(async (_req: any, reply: any) => {
      reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      const first = chunk({ content: 'hé' }).replace(/\n/g, '\r\n');
      reply.raw.write(first.slice(0, 17)); reply.raw.write(first.slice(17));
      await gate;
      reply.raw.write(chunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '{"x":' } }] }));
      reply.raw.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }));
      reply.raw.write(chunk({}, 'tool_calls'));
      reply.raw.end(chunk({}, null, { choices: [], usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 } }) + 'data: [DONE]\n\n');
    });
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', host: 'evil.invalid' }, body: JSON.stringify({ ...body, stream: true }) });
    const reader = response.body!.getReader(); let text = '';
    try {
      while (!text.includes('response.output_text.delta')) { const next = await reader.read(); text += new TextDecoder().decode(next.value); }
      expect(text).not.toContain('response.completed');
    } finally { release(); }
    while (true) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
    const all = events(text); expect(all.map(e => e.sequence_number)).toEqual(all.map((_, index) => index));
    expect(all.filter(e => e.type === 'response.function_call_arguments.delta').map(e => e.delta)).toEqual(['{"x":', '1}']);
    expect(all.at(-1)).toMatchObject({ type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 6 } } });
    expect(all.at(-1).response.output[1]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{"x":1}' });
  });
  it.each(['error', 'truncated', 'malformed'])('never completes successfully on %s stream', async mode => {
    const { url } = await fixture((_req: any, reply: any) => { reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream' }); reply.raw.write(chunk({ content: 'partial' })); reply.raw.end(mode === 'error' ? 'data: {"error":{"message":"provider failed"}}\n\n' : mode === 'malformed' ? 'data: nope\n\n' : ''); });
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, stream: true }) });
    const text = await response.text(); expect(text).toContain('response.failed'); expect(text).not.toContain('response.completed');
  });
  it('bounds a stalled upstream', async () => {
    const { url } = await fixture((_req: any, reply: any) => { reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream' }); reply.raw.write(chunk({ content: 'x' })); }, 80);
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, stream: true }) });
    expect(await response.text()).toContain('response.failed');
  });
  it('length stop produces incomplete, never completed', () => { expect(convertChatResponseToResponses({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }, body)).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }); });
});
