import { describe, expect, test } from 'bun:test';
import type { DoneStreamChunk, StreamChunk, TokenStreamChunk } from '@dmr-x/core';
import { EventStream } from '@dmr-x/utils';
import { createOpenAISSEIterator, createSSESerializer } from '../../services/adapters/src/stream-normalizer.ts';

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const choice = (delta: unknown, reason: string | null = null) => ({
  id: 'chatcmpl-upstream', model: 'upstream-model',
  choices: [{ index: 0, delta, finish_reason: reason }],
});
const sentinel = 'data: [DONE]\n\n';
const usage = { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 };
function response(parts: string[]): Response {
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index === parts.length) controller.close();
      else controller.enqueue(new TextEncoder().encode(parts[index++]));
    },
  }, { highWaterMark: 0 }));
}
async function collect(input: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = [];
  let error: unknown;
  try { for await (const chunk of input) chunks.push(chunk); }
  catch (caught) { error = caught; }
  return { chunks, error };
}
const doneChunks = (chunks: StreamChunk[]) => chunks.filter((chunk): chunk is DoneStreamChunk => chunk?.type === 'done');
const tokenChunks = (chunks: StreamChunk[]) => chunks.filter((chunk): chunk is TokenStreamChunk => chunk?.type === 'token');

describe('actual OpenAI SSE normalizer completion contract', () => {
  for (const reason of ['stop', 'length', 'tool_calls', 'function_call']) {
    test(`retains ${reason} until DONE and includes terminal usage and identity`, async () => {
      const result = await collect(createOpenAISSEIterator(response([
        frame(choice({ role: 'assistant', content: 'prefix' })),
        frame(choice({}, reason)),
        frame({ choices: [], usage }), sentinel,
      ])));
      expect(result.error).toBeUndefined();
      expect(doneChunks(result.chunks).map(chunk => chunk.data)).toEqual([{
        requestId: 'chatcmpl-upstream', modelId: 'upstream-model', finishReason: reason, usage,
      }]);
      expect(result.chunks.every(chunk => chunk != null)).toBe(true);
      expect(result.chunks.map(chunk => chunk.index)).toEqual(result.chunks.map((_, index) => index));
    });
  }
  test('does not drop simultaneous final text and tool fragments while recording finish metadata', async () => {
    const tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'inspect', arguments: '{"x":1}' }, extra_content: { google: { thought_signature: 'signature' } } }];
    const result = await collect(createOpenAISSEIterator(response([
      frame({ ...choice({ content: 'last', tool_calls }, 'tool_calls'), usage }), sentinel,
    ])));
    expect(result.error).toBeUndefined();
    expect(result.chunks.map(chunk => chunk.type)).toEqual(['token', 'done']);
    expect(tokenChunks(result.chunks)[0].data).toMatchObject({ content: 'last', tool_calls });
    expect(doneChunks(result.chunks)[0].data).toEqual({ requestId: 'chatcmpl-upstream', modelId: 'upstream-model', finishReason: 'tool_calls', usage });
  });
  for (const missingUsage of [undefined, null]) {
    test(`accepts providers with ${String(missingUsage)} usage without inventing zero counts`, async () => {
      const result = await collect(createOpenAISSEIterator(response([
        frame({ ...choice({ content: 'complete' }, 'stop'), usage: missingUsage }), sentinel,
      ])));
      expect(result.error).toBeUndefined();
      expect(doneChunks(result.chunks)).toHaveLength(1);
      expect(doneChunks(result.chunks)[0].data.finishReason).toBe('stop');
      expect(doneChunks(result.chunks)[0].data).not.toHaveProperty('usage');
    });
  }
  test('does not infer a finish reason from a legacy sentinel-only terminal', async () => {
    const result = await collect(createOpenAISSEIterator(response([frame(choice({ content: 'legacy' })), sentinel])));
    expect(result.error).toBeUndefined();
    expect(doneChunks(result.chunks)[0].data).toEqual({ requestId: 'chatcmpl-upstream', modelId: 'upstream-model' });
  });
  test('preserves reported zero usage instead of treating zero as absent', async () => {
    const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const result = await collect(createOpenAISSEIterator(response([frame({ ...choice({ content: 'x' }, 'stop'), usage: zero }), sentinel])));
    expect(result.error).toBeUndefined();
    expect(doneChunks(result.chunks)[0].data.usage).toEqual(zero);
  });
  for (const invalidUsage of [{ prompt_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 1, total_tokens: 0 }, { prompt_tokens: '7', completion_tokens: 4, total_tokens: 11 }]) {
    test(`does not synthesize a complete usage record from ${JSON.stringify(invalidUsage)}`, async () => {
      const result = await collect(createOpenAISSEIterator(response([frame({ ...choice({ content: 'x' }, 'stop'), usage: invalidUsage }), sentinel])));
      expect(result.error).toBeUndefined();
      expect(doneChunks(result.chunks)[0].data).not.toHaveProperty('usage');
    });
  }
  test('skips comment/event/id/empty/metadata messages without enqueueing undefined', async () => {
    const result = await collect(createOpenAISSEIterator(response([
      ': keepalive\n\n', 'event: ping\n\n', 'id: heartbeat\n\n', 'data:\n\n',
      frame({ choices: [], usage: null }), frame({ heartbeat: true }),
      frame(choice({ content: 'one' }, 'stop')), sentinel,
    ])));
    expect(result.error).toBeUndefined();
    expect(result.chunks.map(chunk => chunk?.type)).toEqual(['token', 'done']);
  });
  test('retains the EventStream return behavior and yields one terminal before ignoring later frames', async () => {
    const input = createOpenAISSEIterator(response([frame(choice({ content: 'one' }, 'stop')), sentinel + sentinel + frame(choice({ content: 'MUST_NOT_REPLAY' }))]));
    expect(input).toBeInstanceOf(EventStream);
    const result = await collect(input);
    expect(result.error).toBeUndefined();
    expect(doneChunks(result.chunks)).toHaveLength(1);
    expect(tokenChunks(result.chunks).map(chunk => chunk.data.content).join('')).toBe('one');
  });
  test('DONE ends a held-open upstream and cancels its reader without waiting for transport EOF', async () => {
    let control!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { control = controller; controller.enqueue(new TextEncoder().encode(frame(choice({ content: 'one' }, 'stop')) + sentinel)); },
      cancel() { cancelled = true; },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        collect(createOpenAISSEIterator(new Response(body))),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('normalizer waited past DONE for EOF')), 500); }),
      ]);
      expect(result.error).toBeUndefined();
      expect(doneChunks(result.chunks)).toHaveLength(1);
      expect(cancelled).toBe(true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (!cancelled) control.close();
    }
  });
  for (const tail of [
    'data: {broken\n\n',
    'event: error\ndata: {"message":"failure"}\n\n',
    frame({ error: { message: 'failure' } }),
    frame(choice({}, 'content_filter')), frame(choice({}, 'safety')),
    '', 'data: {"choices":', frame(choice({}, 'stop')),
  ]) {
    test(`rejects a failed/truncated stream after already-consumed output (${JSON.stringify(tail)})`, async () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(control) { controller = control; } });
      const iterator = createOpenAISSEIterator(new Response(body))[Symbol.asyncIterator]();
      controller.enqueue(new TextEncoder().encode(frame(choice({ content: 'PARTIAL' }))));
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect((first.value as TokenStreamChunk).data.content).toBe('PARTIAL');
      controller.enqueue(new TextEncoder().encode(tail)); controller.close();
      const remainder = await collect({ [Symbol.asyncIterator]: () => iterator });
      expect(remainder.error).toBeDefined();
      expect(doneChunks(remainder.chunks)).toHaveLength(0);
    });
  }
  test('malformed JSON before output rejects rather than accepting a later DONE', async () => {
    const result = await collect(createOpenAISSEIterator(response(['data: {broken\n\n', sentinel])));
    expect(result.error).toBeDefined();
    expect(doneChunks(result.chunks)).toHaveLength(0);
  });
  for (const value of [null, [], 42]) {
    test(`rejects non-object JSON payload ${JSON.stringify(value)}`, async () => {
      const result = await collect(createOpenAISSEIterator(response([frame(value), sentinel])));
      expect(result.error).toBeDefined();
      expect(doneChunks(result.chunks)).toHaveLength(0);
    });
  }

  test('retains metadata reported on a usage-only frame and does not erase measured usage with null', async () => {
    const result = await collect(createOpenAISSEIterator(response([
      frame(choice({ content: 'x' }, 'length')),
      frame({ id: 'terminal-id', model: 'terminal-model', choices: [], usage }),
      frame({ choices: [], usage: null }), sentinel,
    ])));
    expect(result.error).toBeUndefined();
    expect(doneChunks(result.chunks)[0].data).toEqual({ requestId: 'terminal-id', modelId: 'terminal-model', finishReason: 'length', usage });
  });
  test('keeps framing with split CRLF boundaries and split UTF-8 bytes', async () => {
    const bytes = new TextEncoder().encode((frame(choice({ content: 'A€B' }, 'stop')) + sentinel).replaceAll('\n', '\r\n'));
    let index = 0;
    const input = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { if (index === bytes.length) controller.close(); else controller.enqueue(bytes.slice(index, ++index)); },
    }, { highWaterMark: 0 }));
    const result = await collect(createOpenAISSEIterator(input));
    expect(result.error).toBeUndefined();
    expect(tokenChunks(result.chunks).map(chunk => chunk.data.content).join('')).toBe('A€B');
    expect(doneChunks(result.chunks)[0].data.finishReason).toBe('stop');
  });
  test('rejects empty EOF without a terminal', async () => {
    const result = await collect(createOpenAISSEIterator(response([])));
    expect(result.error).toBeDefined();
    expect(result.chunks).toEqual([]);
  });
  test('propagates a raw transport read error after output', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(control) { controller = control; } });
    const iterator = createOpenAISSEIterator(new Response(body))[Symbol.asyncIterator]();
    controller.enqueue(new TextEncoder().encode(frame(choice({ content: 'PARTIAL' }))));
    expect((await iterator.next()).done).toBe(false);
    controller.error(new Error('fixture transport reset'));
    const rest = await collect({ [Symbol.asyncIterator]: () => iterator });
    expect(String(rest.error)).toContain('fixture transport reset');
    expect(doneChunks(rest.chunks)).toHaveLength(0);
  });
  test('treats an error event without data as an upstream error, not an ignored heartbeat', async () => {
    const result = await collect(createOpenAISSEIterator(response(['event: error\n\n', sentinel])));
    expect((result.error as { code?: string } | undefined)?.code).toBe('upstream_sse_error');
    expect(doneChunks(result.chunks)).toHaveLength(0);
  });
  test('abort while a reader is locked cancels the upstream without producing a successful terminal', async () => {
    const abort = new AbortController();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start(control) { controller = control; }, cancel() { cancelled = true; } });
    const iterator = createOpenAISSEIterator(new Response(body), { signal: abort.signal })[Symbol.asyncIterator]();
    controller.enqueue(new TextEncoder().encode(frame(choice({ content: 'PARTIAL' }))));
    expect((await iterator.next()).done).toBe(false);
    const pending = iterator.next();
    abort.abort(new Error('fixture caller disconnected'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const last = await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('abort did not unblock locked reader')), 500); })]);
      expect(last.done).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (!cancelled) controller.close();
      await iterator.return?.();
    }
  });
  test('pre-aborted input remains a cancelled iterator rather than a truncated success', async () => {
    const abort = new AbortController(); abort.abort();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const result = await collect(createOpenAISSEIterator(new Response(body), { signal: abort.signal }));
    expect(result.error).toBeUndefined();
    expect(result.chunks).toEqual([]);
    expect(cancelled).toBe(true);
  });
  test('real downstream serializer forwards final text/tool data and terminates exactly once', async () => {
    const tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'inspect', arguments: '{}' } }];
    const serialized: string[] = [];
    for await (const text of createSSESerializer(createOpenAISSEIterator(response([
      frame(choice({ content: 'last', tool_calls }, 'tool_calls')), frame({ choices: [], usage }), sentinel,
    ])))) serialized.push(text);
    const wire = serialized.join('');
    const data = wire.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
    expect(data.filter(value => value === '[DONE]')).toHaveLength(1);
    const frames = data.filter(value => value !== '[DONE]').map(value => JSON.parse(value));
    expect(frames[0].choices[0].delta).toMatchObject({ content: 'last', tool_calls });
    expect(frames.at(-1).choices[0].finish_reason).toBe('tool_calls');
    // Standalone serializer drops usage/id/length today: tested at the chat route
    // in the separate fixture, not silently "fixed" outside this symbol's scope.
  });
});
