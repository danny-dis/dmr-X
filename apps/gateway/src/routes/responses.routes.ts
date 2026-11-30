import type { FastifyInstance, FastifyPluginOptions } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import { convertResponsesRequestToChat, convertChatResponseToResponses, ResponsesStreamConverter, ResponsesValidationError, type ResponsesRequest } from '../converters/responses-converter.js';
import { waitForStreamingWork, writeStreamingFrame } from '../lib/streaming-lifecycle.js';

export interface ResponsesRouteOptions extends FastifyPluginOptions { timeoutMs?: number; maxResponseBytes?: number }

/** Bound retained bytes before decoding JSON, including chunked/error bodies. */
async function boundedCanonicalBody(response: Response, limit: number, deadline: number, signal: AbortSignal): Promise<string> {
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if ((!encoding || encoding === 'identity') && length && Number(length) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Canonical response exceeds bridge body limit');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  let complete = false;
  try {
    while (true) {
      const next = await waitForStreamingWork(reader.read(), deadline, signal);
      if (next.done) { complete = true; break; }
      bytes += next.value.byteLength;
      if (bytes > limit) throw new Error('Canonical response exceeds bridge body limit');
      parts.push(decoder.decode(next.value, { stream: true }));
    }
    return parts.join('') + decoder.decode();
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function forwardedHeaders(original: IncomingHttpHeaders): Record<string, string> {
  const omit = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect', 'accept-encoding']);
  for (const token of String(original.connection ?? '').split(',')) omit.add(token.trim().toLowerCase());
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(original)) if (!omit.has(key.toLowerCase()) && value !== undefined) headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
  headers['content-type'] = 'application/json';
  return headers;
}
/** Re-enters canonical Chat route: no alternative router or provider invocation. */
export async function responsesRoutes(server: FastifyInstance, options: ResponsesRouteOptions = {}): Promise<void> {
  const budget = Math.min(120_000, Math.max(1, options.timeoutMs ?? 120_000));
  const bodyLimit = Number.isSafeInteger(options.maxResponseBytes) && options.maxResponseBytes! > 0
    ? Math.min(options.maxResponseBytes!, 8 * 1024 * 1024) : 8 * 1024 * 1024;
  server.post('/v1/responses', async (request, reply) => {
    let chat: Record<string, any>;
    try { chat = convertResponsesRequestToChat(request.body); }
    catch (error) { return reply.code(error instanceof ResponsesValidationError ? 400 : 500).send({ error: { type: 'invalid_request_error', message: error instanceof Error ? error.message : 'Invalid request' } }); }
    const body = request.body as ResponsesRequest;
    const deadline = Date.now() + budget;
    const controller = new AbortController();
    const disconnected = () => controller.abort(new Error('Responses caller disconnected'));
    request.raw.once('aborted', disconnected); reply.raw.once('close', disconnected);
    const timer = setTimeout(() => controller.abort(new Error('Responses deadline exceeded')), budget);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let streaming = false;
    const converter = new ResponsesStreamConverter(body);
    try {
      const headers = forwardedHeaders(request.headers);
      const address = server.server.address();
      if (!address || typeof address === 'string') return reply.code(503).send({ error: { message: 'Responses requires a TCP-listening gateway' } });
      // Never trust client Host; target this server's actual bound port only.
      const host = address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
      const upstream = await waitForStreamingWork(fetch(`http://${host}:${address.port}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(chat), signal: controller.signal, redirect: 'error' }), deadline, controller.signal);
      for (const [key, value] of upstream.headers) if (key.startsWith('x-') || key === 'retry-after') reply.header(key, value);
      if (!upstream.ok) return reply.code(upstream.status).type(upstream.headers.get('content-type') ?? 'application/json').send(await boundedCanonicalBody(upstream, bodyLimit, deadline, controller.signal));
      if (!chat.stream) return reply.send(convertChatResponseToResponses(JSON.parse(await boundedCanonicalBody(upstream, bodyLimit, deadline, controller.signal)), body));
      if (!upstream.body || !upstream.headers.get('content-type')?.includes('text/event-stream')) throw new Error('Canonical streaming response is not SSE');
      reader = upstream.body.getReader();
      reply.hijack(); streaming = true;
      const responseHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) responseHeaders[key] = Array.isArray(value) ? value.map(String) : String(value);
      }
      reply.raw.writeHead(200, { ...responseHeaders, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
      const emit = async (frames: string[]) => { for (const frame of frames) await writeStreamingFrame(reply.raw, frame, deadline, controller.signal); };
      await emit(converter.start());
      const decoder = new TextDecoder(); let buffer = ''; let finished = false;
      while (!finished) {
        const next = await waitForStreamingWork(reader.read(), deadline, controller.signal);
        if (next.done) throw new Error('Canonical SSE closed before [DONE]');
        buffer += decoder.decode(next.value, { stream: true });
        if (buffer.length > 1024 * 1024) throw new Error('Canonical SSE frame exceeds bridge limit');
        while (true) {
          const separator = /\r?\n\r?\n/.exec(buffer); if (!separator) break;
          const frame = buffer.slice(0, separator.index); buffer = buffer.slice(separator.index + separator[0].length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (!data) continue;
          if (data === '[DONE]') { await emit(converter.done()); finished = true; break; }
          await emit(converter.consume(JSON.parse(data)));
        }
      }
      reply.raw.end();
    } catch (error) {
      if (streaming) {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          // A terminal failure gets a separate small write budget, even on deadline.
          try { await writeStreamingFrame(reply.raw, converter.fail(error), Date.now() + 250); reply.raw.end(); }
          catch { reply.raw.destroy(); }
        }
      } else return reply.code(controller.signal.aborted || Date.now() >= deadline ? 504 : 502).send({ error: { type: 'api_error', message: error instanceof Error ? error.message : 'Canonical Responses bridge failed' } });
    } finally {
      clearTimeout(timer); request.raw.off('aborted', disconnected); reply.raw.off('close', disconnected);
      controller.abort(); if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
  });
}
