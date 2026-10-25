import type { StreamChunk, TokenStreamChunk, DoneStreamChunk } from '@dmr-x/core';
import { EventStream, logger, type SseMessage } from '@dmr-x/utils';

import { mapAnthropicStopReason } from './anthropic-tools.js';
import { normalizeAnthropicUsage } from './cache-usage.js';

/** Error, unlike close, retracts a native queued value even while locked. */
function discardQueuedOutput(
  controller: ReadableStreamDefaultController<StreamChunk>,
  reason: unknown,
): boolean {
  if ((controller.desiredSize ?? 0) >= 0) return false;
  controller.error(Object.assign(new DOMException('The operation was aborted', 'AbortError'), { cause: reason }));
  return true;
}

// A terminal may have entered a native queue after a pending reader was
// released. Native close must still settle reader.closed when it is consumed.
// Keep cancellation of that unread terminal possible without retaining the
// completed parser/stream through a long-lived caller signal.
function watchQueuedTerminal(
  signal: AbortSignal,
  controllerRef: WeakRef<ReadableStreamDefaultController<StreamChunk>>,
): void {
  const onAbort = () => {
    const controller = controllerRef.deref();
    if (controller) discardQueuedOutput(controller, signal.reason);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
}

/**
 * Parse an OpenAI-compatible SSE response into StreamChunks.
 * Uses the robust EventStream parser that handles multiple boundary formats.
 *
 * If `options.signal` is provided and aborts while we're still reading the
 * upstream body, the underlying ReadableStream is cancelled. This is what
 * lets a client-disconnect AbortController in a streaming route propagate
 * all the way down to the provider connection — without it, the body would
 * keep draining into the void after the response had already been torn down.
 */
export function createOpenAISSEIterator(
  response: Response,
  options?: { signal?: AbortSignal },
): AsyncIterable<StreamChunk> {
  const body = response.body;
  if (!body) {
    throw new Error('Response body is null');
  }

  let index = 0;
  let requestId = '';
  let modelId = '';
  let finishReason: string | undefined;
  let usage: DoneStreamChunk['data']['usage'];
  let completed = false;
  const signal = options?.signal;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  };

  // Keep EventStream's framing and return type. This demand-only byte wrapper
  // detects EOF only after EventStream has exhausted its buffered messages;
  // a prefetching transform could see EOF before a buffered [DONE] is parsed.
  const upstream = body.getReader();
  let byteCancelled = false;
  const guardedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: Awaited<ReturnType<typeof upstream.read>>;
      try {
        next = await upstream.read();
      } catch (error) {
        if (byteCancelled) return;
        upstream.releaseLock();
        throw error;
      }
      if (byteCancelled) return;
      if (next.done) {
        upstream.releaseLock();
        if (!completed && !signal?.aborted) {
          controller.error(Object.assign(new Error('Upstream SSE stream closed before [DONE]'), {
            code: 'upstream_sse_truncated',
          }));
        } else {
          controller.close();
        }
        return;
      }
      controller.enqueue(next.value);
    },
    cancel(reason) {
      byteCancelled = true;
      const cancelled = upstream.cancel(reason);
      upstream.releaseLock();
      return cancelled;
    },
  }, { highWaterMark: 0 });

  // EventStream treats a bare undefined parse result as "skip". Wrapping
  // undefined in {done:false, value:undefined} instead enqueues a broken chunk.
  const eventStream = new EventStream<StreamChunk>(
    guardedBody,
    (msg: SseMessage<string>): IteratorResult<StreamChunk, undefined> | undefined => {
      if (completed) return { done: true, value: undefined };

      if (msg.event === 'error') {
        const err = new Error(`SSE error from upstream: ${msg.data || 'Unknown error'}`) as Error & { code?: string; __streamChunkError?: boolean };
        err.code = 'upstream_sse_error';
        err.__streamChunkError = true;
        throw err;
      }
      if (!msg.data) return undefined;
      if (msg.data === '[DONE]') {
        completed = true;
        // The sentinel is terminal even when the provider leaves HTTP open.
        // Cancel the owned reader, not the locked EventStream exposed to callers.
        void upstream.cancel('done').catch(() => undefined);
        return {
          done: false,
          value: {
            type: 'done',
            data: {
              requestId,
              modelId,
              ...(finishReason !== undefined ? { finishReason } : {}),
              ...(usage !== undefined ? { usage } : {}),
            },
            index: index++,
          } as DoneStreamChunk,
        };
      }

      let parsed;
      try {
        parsed = JSON.parse(msg.data);
      } catch {
        // A damaged data frame may have contained output. Silently dropping it
        // and then accepting [DONE] would certify an incomplete response.
        throw Object.assign(new Error('Malformed JSON in upstream SSE data frame'), {
          code: 'upstream_sse_invalid_json',
        });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid upstream SSE data object');
      }
      if (parsed.error) {
        throw new Error(
          `Upstream streaming error: ${typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error)}`,
        );
      }

      if (typeof parsed.id === 'string') requestId = parsed.id;
      if (typeof parsed.model === 'string') modelId = parsed.model;
      // Usage is optional, often arriving in a final choices:[] message.
      // Do not treat absence/null/partial usage as measured zero tokens.
      const reportedUsage = parsed.usage;
      if (reportedUsage && ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(
        key => typeof reportedUsage[key] === 'number' && Number.isFinite(reportedUsage[key]) && reportedUsage[key] >= 0,
      )) {
        usage = {
          prompt_tokens: reportedUsage.prompt_tokens,
          completion_tokens: reportedUsage.completion_tokens,
          total_tokens: reportedUsage.total_tokens,
        };
      }

      const choice = parsed.choices?.[0];
      if (choice?.finish_reason === 'content_filter' || choice?.finish_reason === 'safety') {
        throw new Error(`Stream blocked by content safety filters: ${choice.finish_reason}`);
      }
      if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason;
      const delta = choice?.delta;
      // Capture terminal metadata AND forward any output on the same frame.
      // Emitting done here would lose the later optional usage-only frame.
      if (delta && (delta.content !== undefined || delta.tool_calls !== undefined || delta.role !== undefined)) {
        return {
          done: false,
          value: {
            type: 'token',
            data: {
              content: delta.content,
              tool_calls: delta.tool_calls,
              role: delta.role,
            },
            index: index++,
          } as TokenStreamChunk,
        };
      }
      return undefined;
    },
    { dataRequired: false },
  );

  // Cancelling only the byte reader cannot retract EventStream's parsed queue
  // or private buffer. Own that reader and expose a zero-prefetch boundary so
  // abort can discard every not-yet-delivered token/terminal, including to
  // direct ReadableStream consumers. close() alone does not discard queues:
  // https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/cancel
  const parsed = eventStream.getReader();
  let closed = false;
  let cancellationRequested = false;
  let outputController: ReadableStreamDefaultController<StreamChunk>;
  const stop = (reason: unknown) => {
    cleanup();
    if (cancellationRequested) return;
    cancellationRequested = true;
    const cancelled = parsed.cancel(reason);
    parsed.releaseLock();
    // A hostile cancellation hook must not hang iterator return or replace a
    // primary parser error. Its stream is already closed/discarded by cancel.
    void cancelled.catch(() => undefined);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    cleanup();
    outputController.close();
  };
  const output = new EventStream<StreamChunk>({
    start(controller) { outputController = controller; },
    async pull(controller) {
      if (closed) return;
      if (signal?.aborted) { close(); stop(signal.reason); return; }
      try {
        const next = await parsed.read();
        if (closed) return;
        if (signal?.aborted) { close(); stop(signal.reason); return; }
        if (next.done) { close(); stop('done'); return; }
        controller.enqueue(next.value);
        if (next.value.type === 'done') {
          const queued = (controller.desiredSize ?? 0) < 0;
          close(); stop('done');
          if (queued && signal) watchQueuedTerminal(signal, new WeakRef(controller));
        }
      } catch (error) {
        if (closed) return;
        if (signal?.aborted) { close(); stop(signal.reason); return; }
        closed = true;
        controller.error(error);
        stop(error);
      }
    },
    cancel(reason) { closed = true; stop(reason); },
  }, { highWaterMark: 0 });
  if (signal) {
    onAbort = () => {
      if (discardQueuedOutput(outputController, signal.reason)) { closed = true; cleanup(); }
      else close();
      stop(signal.reason);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return output;
}

/**
 * Parse an Anthropic-compatible SSE response (native `/v1/messages` wire
 * format) into StreamChunks.
 *
 * Anthropic's stream is event-typed rather than choice/delta-shaped like
 * OpenAI's: message_start / content_block_start / content_block_delta /
 * content_block_stop / message_delta / message_stop / ping / error. None of
 * those carry a `.choices` array, so `createOpenAISSEIterator` (which only
 * reads `parsed.choices?.[0]?.delta`) silently yields nothing for an
 * Anthropic-shaped stream -- this is what left GenericAnthropicAdapter's
 * streaming responses empty.
 *
 * Events that carry no chunk-worthy data (message_start, content_block_stop,
 * ping, unrecognized malformed JSON) make the parser return bare `undefined`
 * rather than an IteratorResult wrapping `undefined`. Returning the latter
 * would enqueue an `undefined` chunk into the stream -- in EventStream.pull,
 * `item && !item.done` is true for `{done:false, value:undefined}` and that
 * gets enqueued -- and every downstream consumer dereferences `chunk.type`
 * unconditionally, so an `undefined` chunk would throw.
 */
export function createAnthropicSSEIterator(
  response: Response,
  options?: { signal?: AbortSignal },
): AsyncIterable<StreamChunk> {
  const body = response.body;
  if (!body) {
    throw new Error('Response body is null');
  }

  let index = 0;
  let requestId = '';
  let modelId = '';
  let outputTokens = 0;
  let stopReason: string | undefined;

  // Anthropic splits usage across two events: the input side (including cache
  // read/write counts) arrives once on `message_start`, while the final output
  // count only settles on `message_delta`. Both have to be held until
  // `message_stop` to emit a complete usage record.
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;

  const skip = undefined as unknown as IteratorResult<StreamChunk, undefined>;

  const eventStream = new EventStream<StreamChunk>(
    body,
    (msg: SseMessage<string>): IteratorResult<StreamChunk, undefined> => {
      if (!msg.data) return skip;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(msg.data);
      } catch (parseErr) {
        logger.debug({ err: parseErr }, 'Anthropic SSE: skipped malformed JSON chunk');
        return skip;
      }

      switch (parsed.type) {
        case 'message_start': {
          const message = parsed.message as Record<string, unknown> | undefined;
          if (typeof message?.id === 'string') requestId = message.id;
          if (typeof message?.model === 'string') modelId = message.model;

          const usage = message?.usage as Record<string, unknown> | undefined;
          if (typeof usage?.input_tokens === 'number') inputTokens = usage.input_tokens;
          if (typeof usage?.cache_read_input_tokens === 'number') {
            cacheReadTokens = usage.cache_read_input_tokens;
          }
          if (typeof usage?.cache_creation_input_tokens === 'number') {
            cacheWriteTokens = usage.cache_creation_input_tokens;
          }
          return skip;
        }

        case 'content_block_start': {
          const block = parsed.content_block as Record<string, unknown> | undefined;
          if (block?.type !== 'tool_use') return skip;
          return {
            done: false,
            value: {
              type: 'token',
              index: index++,
              data: {
                tool_calls: [{
                  index: (parsed.index as number) ?? 0,
                  id: block.id as string | undefined,
                  type: 'function' as const,
                  function: { name: block.name as string | undefined },
                }],
              },
            } as TokenStreamChunk,
          };
        }

        case 'content_block_delta': {
          const delta = parsed.delta as Record<string, unknown> | undefined;
          if (delta?.type === 'text_delta') {
            return {
              done: false,
              value: {
                type: 'token',
                index: index++,
                data: { content: (delta.text as string) ?? '' },
              } as TokenStreamChunk,
            };
          }
          if (delta?.type === 'input_json_delta') {
            return {
              done: false,
              value: {
                type: 'token',
                index: index++,
                data: {
                  tool_calls: [{
                    index: (parsed.index as number) ?? 0,
                    function: { arguments: (delta.partial_json as string) ?? '' },
                  }],
                },
              } as TokenStreamChunk,
            };
          }
          return skip;
        }

        case 'message_delta': {
          const delta = parsed.delta as Record<string, unknown> | undefined;
          if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason;
          const usage = parsed.usage as Record<string, unknown> | undefined;
          if (typeof usage?.output_tokens === 'number') outputTokens = usage.output_tokens;
          return skip;
        }

        case 'message_stop': {
          return {
            done: false,
            value: {
              type: 'done',
              index: index++,
              data: {
                requestId,
                modelId,
                finishReason: mapAnthropicStopReason(stopReason) ?? 'stop',
                // Routed through the shared normalizer so streamed responses
                // account for cached prompt tokens the same way non-streamed
                // ones do. `input_tokens` is Anthropic's uncached remainder,
                // so the cache components have to be added back in to get the
                // real prompt size -- reading it alone reported 0 here, which
                // zeroed out cost tracking for every streamed request.
                usage: normalizeAnthropicUsage({
                  input_tokens: inputTokens,
                  cache_read_input_tokens: cacheReadTokens,
                  cache_creation_input_tokens: cacheWriteTokens,
                  output_tokens: outputTokens,
                }),
              },
            } as DoneStreamChunk,
          };
        }

        case 'error': {
          const err = parsed.error as Record<string, unknown> | undefined;
          throw new Error(`Anthropic SSE error: ${(err?.message as string) ?? 'Unknown error'}`);
        }

        case 'content_block_stop':
        case 'ping':
        default:
          return skip;
      }
    },
    { dataRequired: true },
  );

  // Wire external abort signal → cancel the upstream ReadableStream. See
  // createOpenAISSEIterator for the full rationale.
  if (options?.signal) {
    const signal = options.signal;
    if (signal.aborted) {
      void eventStream.cancel(signal.reason);
    } else {
      const onAbort = () => { void eventStream.cancel(signal.reason); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return eventStream;
}

/**
 * Convert StreamChunks back to SSE text format for writing to HTTP responses.
 * Uses the EventStream-based SSE serializer from @dmr-x/utils for robust parsing,
 * then re-serializes into OpenAI-compatible SSE format.
 */
export async function* createSSESerializer(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<string> {
  let sawToolCalls = false;
  for await (const chunk of chunks) {
    if (chunk.type === 'token') {
      const delta = (chunk as TokenStreamChunk).data as {
        content?: string;
        role?: string;
        tool_calls?: unknown[];
      };
      // tool_calls ride INSIDE a token chunk's data (OpenAI shape). Forwarding only
      // `content` silently drops them, and the terminal frame then reports
      // finish_reason:'stop' — a spec violation that makes tool-calling clients hang.
      const outDelta: Record<string, unknown> = { content: delta.content, role: delta.role };
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        outDelta.tool_calls = delta.tool_calls;
        sawToolCalls = true;
      }
      const data = {
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: outDelta,
          finish_reason: null,
        }],
      };
      yield `data: ${JSON.stringify(data)}\n\n`;
    } else if (chunk.type === 'done') {
      const data = {
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: {},
          finish_reason: sawToolCalls ? 'tool_calls' : 'stop',
        }],
      };
      yield `data: ${JSON.stringify(data)}\n\n`;
      yield 'data: [DONE]\n\n';
    } else if (chunk.type === 'error') {
      yield `data: ${JSON.stringify({ error: (chunk as any).data })}\n\n`;
    }
  }
}

/**
 * Format a single StreamChunk as an OpenAI-compatible SSE data line.
 * Returns the formatted string or undefined for unrecognized chunk types.
 * Does NOT include the [DONE] marker -- callers handle stream termination.
 */
export function formatSSEChunk(chunk: StreamChunk, requestId: string): string | undefined {
  if (chunk.type === 'token') {
    const delta = (chunk as TokenStreamChunk).data as {
      content?: string;
      role?: string;
      tool_calls?: unknown[];
    };
    const outDelta: Record<string, unknown> = { content: delta.content, role: delta.role };
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      outDelta.tool_calls = delta.tool_calls;
    }
    return `data: ${JSON.stringify({
      id: requestId,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: outDelta, finish_reason: null }],
    })}\n\n`;
  }
  if (chunk.type === 'done') {
    // NOTE: this helper is stateless, so it cannot know whether earlier token chunks
    // carried tool_calls. Callers that stream tool calls must emit their own terminal
    // frame with finish_reason:'tool_calls' (see chat.routes.ts) rather than rely on this.
    return `data: ${JSON.stringify({
      id: requestId,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`;
  }
  return undefined;
}
