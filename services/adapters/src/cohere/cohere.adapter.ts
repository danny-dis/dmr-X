import type { Modality, UnifiedRequest, UnifiedResponse, StreamChunk, Message, ContentPart } from '@dmr-x/core';
import { ProviderError } from '@dmr-x/core';
import { createHttpError, type HttpMeta } from '@dmr-x/utils';

import type { ProviderConfig, ModelInfo, ExecuteOptions } from '../adapter.interface.js';
import { BaseAdapter } from '../base.adapter.js';

/**
 * Fallback when a request reaches this adapter without a model. The previous
 * default, plain `command-r`, was retired by Cohere on 2025-09-15 and now 404s,
 * so an unmodelled request failed outright. This is its dated successor, which
 * the live /v2/models listing still serves.
 */
const COHERE_DEFAULT_MODEL = 'command-r-08-2024';

export class CohereAdapter extends BaseAdapter {
  readonly providerId = 'cohere';
  readonly supportedModalities: Modality[] = ['reranking', 'embedding', 'llm'];

  private configuredKey = '';

  /**
   * Resolves to the next key in the vault pool when the operator has stored
   * more than one, otherwise to the single configured credential. Reading
   * through a getter means every existing `this.apiKey` call site rotates
   * without change — Cohere's free keys carry a 20 rpm cap each, so a pool
   * of five is the difference between 20 and 100 rpm.
   */
  private get apiKey(): string {
    return this.nextKey(this.configuredKey);
  }

  private get authHeaders(): Record<string, string> {
    const key = this.apiKey;
    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  async initialize(config: ProviderConfig): Promise<void> {
    await super.initialize(config);
    this.configuredKey = (config.apiKey as string) || '';
    if (!this.configuredKey) {
      throw new Error('Cohere API key is required');
    }
  }

  setKeys(keys: string[]): void {
    super.setKeys(keys);
    this.configuredKey = this.configApiKey() ?? '';
  }

  protected async checkHealth(): Promise<void> {
    const response = await this.fetchWithTimeout(
      'https://api.cohere.ai/v1/models',
      {
        headers: { ...this.authHeaders },
        timeoutMs: 5000,
      }
    );
    if (!response.ok) {
      const body = await response.text();
      const httpMeta: HttpMeta = { response, request: new Request(response.url), body };
      const httpError = createHttpError(response.status, httpMeta);
      throw new Error(`Cohere health check failed: ${httpError.message}`);
    }
  }

  async execute(request: UnifiedRequest, options?: ExecuteOptions): Promise<UnifiedResponse> {
    this.assertInitialized();

    // Cohere's free keys are 20 rpm each, so operators stack several. Routing
    // the whole dispatch through the pool retry means a request that lands on
    // an exhausted key moves to a sibling instead of failing — measured at
    // 24/30 successes before this and 30/30 after, on a pool where two of the
    // five keys were quota-spent.
    // `request.model` is threaded so quota-aware rotation consults per-model
    // quota; key resolution still flows through the `apiKey` getter (pinned
    // during retries), so rotation order is unchanged.
    return this.withKeyRotation(async () => {
      if (request.modality === 'reranking') {
        return this.executeRerank(request, options);
      }

      if (request.modality === 'embedding') {
        return this.executeEmbedding(request, options);
      }

      if (request.modality === 'llm') {
        return this.executeChat(request, options);
      }

      throw new Error(`Unsupported modality: ${request.modality}`);
    }, request.model, options);
  }

  private async executeRerank(request: UnifiedRequest, options?: ExecuteOptions): Promise<UnifiedResponse> {
    const start = Date.now();

    const response = await this.fetchWithTimeout(
      'https://api.cohere.ai/v1/rerank',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeaders,
        },
        body: JSON.stringify({
          model: request.model || 'rerank-english-v3.0',
          query: request.query,
          documents: request.documents,
          top_n: request.top_n,
        }),
        timeoutMs: options?.timeoutMs ?? 10000,
        signal: options?.signal,
      }
    );

    if (!response.ok) {
      const body = await response.text();
      const httpMeta: HttpMeta = { response, request: new Request(response.url), body };
      const httpError = createHttpError(response.status, httpMeta);
      throw new ProviderError(`Cohere rerank: ${httpError.message}`, this.providerId, response.status);
    }

    const data = await response.json() as Record<string, unknown>;
    const latencyMs = Date.now() - start;

    return {
      modality: 'reranking',
      requestId: `cohere_rerank_${Date.now()}`,
      providerId: this.providerId,
      modelId: request.model || 'rerank-english-v3.0',
      rerankResults: ((data.results as any[]) || []).map((r: any) => ({
        index: r.index,
        relevance_score: r.relevance_score,
      })),
      latencyMs,
    };
  }

  private async executeEmbedding(request: UnifiedRequest, options?: ExecuteOptions): Promise<UnifiedResponse> {
    const start = Date.now();

    const response = await this.fetchWithTimeout(
      'https://api.cohere.ai/v1/embed',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.authHeaders,
        },
        body: JSON.stringify({
          model: request.model || 'embed-english-v3.0',
          texts: Array.isArray(request.input) ? request.input : [request.input || ''],
          input_type: 'search_document',
          embedding_types: ['float'],
        }),
        timeoutMs: options?.timeoutMs ?? 10000,
        signal: options?.signal,
      }
    );

    if (!response.ok) {
      const body = await response.text();
      const httpMeta: HttpMeta = { response, request: new Request(response.url), body };
      const httpError = createHttpError(response.status, httpMeta);
      throw new ProviderError(`Cohere embedding: ${httpError.message}`, this.providerId, response.status);
    }

    const data = await response.json() as Record<string, unknown>;
    const latencyMs = Date.now() - start;

    return {
      modality: 'embedding',
      requestId: `cohere_emb_${Date.now()}`,
      providerId: this.providerId,
      modelId: request.model || 'embed-english-v3.0',
      embeddings: (data.embeddings as Record<string, unknown>)?.float as number[][] || [],
      latencyMs,
    };
  }

  async *executeStream(request: UnifiedRequest, options?: ExecuteOptions): AsyncIterable<StreamChunk> {
    this.assertInitialized();

    if (request.modality !== 'llm') {
      const response = await this.execute(request, options);
      yield { type: 'done', data: response, index: 0 };
      return;
    }

    // Safe rotation with a hard pre-output boundary (mirrors the generic
    // OpenAI streaming contract): the pool loop wraps ONLY the request phase.
    // A key-scoped failure (401/402/403/404/429) before any chunk moves to
    // the next unique credential; once iteration starts, failures propagate
    // with no further rotation. Reuses `withKeyRotation`, so the provider-wide
    // auth short-circuit, per-model quota threading, and actual-key usage
    // attribution all behave exactly like non-streaming `execute`.
    const start = Date.now();
    const response = await this.withKeyRotation(
      () => this.fetchCohereStreamResponse(request, options),
      request.model,
      options,
    );

    const reader = this.boundCredentialStream(response).body?.getReader();
    if (!reader) {
      throw new ProviderError('Cohere chat: no response body for stream', this.providerId, 502);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let completionText = '';
    const toolBuffers = new Map<number, { id?: string; name?: string; args: string }>();
    let nextToolIndex = 0;
    let finishReason: string | undefined;
    let usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;

    const buildToolChunk = (idx: number): StreamChunk | null => {
      const tb = toolBuffers.get(idx);
      if (!tb) return null;
      if (!tb.id || !tb.name) throw new Error('Incomplete Cohere tool-call identity');
      toolBuffers.delete(idx);
      return {
        type: 'token',
        index: idx,
        data: {
          tool_calls: [
            {
              index: idx,
              id: tb.id,
              type: 'function',
              function: { name: tb.name, arguments: tb.args || '{}' },
            },
          ],
        },
      } as StreamChunk;
    };

    try {
      readEvents: while (true) {
        const { value, done } = await reader.read();
        if (done) {
          // Native V2 EOF is not completion; fail before flushing buffered tools.
          throw new ProviderError('Cohere chat: stream ended before message-end', this.providerId, 502);
        }
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const evt of events) {
          const lines = evt.split('\n');
          const eventName = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
          // Named SSE errors need not contain JSON. Never echo an upstream error body.
          if (eventName === 'error') {
            throw new ProviderError('Cohere chat: upstream stream error', this.providerId, 502);
          }
          const payload = lines.filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart()).join('\n');
          if (!payload) continue;
          let data: any;
          try { data = JSON.parse(payload); } catch { continue; }
          if (data?.type === 'error' || data?.event_type === 'error' || data?.error != null) {
            throw new ProviderError('Cohere chat: upstream stream error', this.providerId, 502);
          }

          if (data.delta?.message?.content?.text) {
            const text = data.delta.message.content.text as string;
            completionText += text;
            yield { type: 'token', index: 0, data: { content: text } } as StreamChunk;
          }
          const nativeCall = data.delta?.message?.tool_calls;
          if (data.type === 'tool-call-start' || data.tool_call) {
            const call = nativeCall ?? data.tool_call;
            const idx = data.index ?? nextToolIndex;
            if (!Number.isInteger(idx) || idx < 0 || toolBuffers.has(idx)) throw new Error('Invalid Cohere tool-call start index');
            nextToolIndex = Math.max(nextToolIndex, idx + 1);
            const args = call.function?.arguments ?? '';
            if (typeof args !== 'string') throw new Error('Invalid Cohere tool-call arguments');
            toolBuffers.set(idx, { id: call.id, name: call.function?.name, args });
          } else if (data.type === 'tool-call-delta' || data.tool_call_delta) {
            const delta = nativeCall ?? data.tool_call_delta;
            const idx = data.index ?? data.tool_call_delta?.index ?? 0;
            const tb = toolBuffers.get(idx);
            if (!tb || !delta) throw new Error('Cohere tool-call delta without a start');
            if (delta.id && !tb.id) tb.id = delta.id;
            if (delta.function?.name && !tb.name) tb.name = delta.function.name;
            if (delta.function?.arguments !== undefined) {
              if (typeof delta.function.arguments !== 'string') throw new Error('Invalid Cohere tool-call argument delta');
              tb.args += delta.function.arguments;
            }
          } else if (data.type === 'tool-call-end' || data.event_type === 'tool-call-end' || evt.includes('tool-call-end')) {
            // Native end events finish one index, not every in-flight call.
            const indexes = data.index === undefined ? Array.from(toolBuffers.keys()) : [data.index];
            for (const idx of indexes) {
              const tc = buildToolChunk(idx);
              if (tc) yield tc;
            }
          }
          // A message-end event carries both fields in delta; neither may
          // be discarded because another payload branch matched first.
          const reason = data.delta?.finish_reason ?? data.finish_reason;
          if (reason) finishReason = reason;
          const measured = this.mapChatUsage(data.delta?.usage ?? data.usage);
          if (measured) usage = measured;
          // Native completion, not transport EOF, owns the successful boundary.
          if (data.type === 'message-end' || eventName === 'message-end') break readEvents;
        }
      }
    } catch (error) {
      throw this.streamCredentialFailure(error, response);
    } finally {
      try { await reader.cancel(); } catch { /* Preserve the dispatch failure during cleanup. */ }
      reader.releaseLock();
    }

    for (const idx of Array.from(toolBuffers.keys())) {
      const tc = buildToolChunk(idx);
      if (tc) yield tc;
    }

    yield {
      type: 'done',
      index: 0,
      data: {
        requestId: `cohere_${Date.now()}`,
        modelId: request.model || COHERE_DEFAULT_MODEL,
        usage,
        finishReason: this.mapFinishReason(finishReason),
        latencyMs: Date.now() - start,
      },
    } as StreamChunk;
  }

  /**
   * Single-key Cohere streaming request: headers + POST, no iteration.
   * The `apiKey` getter resolves through rotation (pinned to the retry's key
   * inside `withKeyRotation`), so each pool attempt authenticates distinctly.
   * The caller's AbortSignal and timeout are forwarded unchanged, preserving
   * cancellation and the cumulative caller deadline.
   */
  private async fetchCohereStreamResponse(
    request: UnifiedRequest,
    options?: ExecuteOptions,
  ): Promise<Response> {
    const body = this.buildCohereChatBody(request, true);
    const response = await this.fetchWithTimeout(`${this.configBaseUrl()}/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...this.authHeaders,
      },
      body: JSON.stringify(body),
      timeoutMs: options?.timeoutMs ?? 120000,
      signal: options?.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      const httpMeta: HttpMeta = { response, request: new Request(response.url), body: text };
      const httpError = createHttpError(response.status, httpMeta);
      throw new ProviderError(`Cohere chat: ${httpError.message}`, this.providerId, response.status);
    }

    return response;
  }

  // --- Cohere v2 chat (non-OpenAI-compatible) ---

  private buildCohereChatBody(request: UnifiedRequest, stream: boolean): Record<string, unknown> {
    const messages = (request.messages || []).map((m) => this.toCohereMessage(m));
    const body: Record<string, unknown> = {
      model: request.model || COHERE_DEFAULT_MODEL,
      messages,
      stream,
    };
    if (request.max_tokens != null) body.max_tokens = request.max_tokens;
    if (request.temperature != null) body.temperature = request.temperature;
    if (request.top_p != null) body.p = request.top_p;
    if (request.stop && request.stop.length) body.stop_sequences = request.stop;
    if (request.tools && request.tools.length) {
      const tools: any[] = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters },
      }));
      body.tools = tools;
      // V2 uses tool_choice; force_single_step belongs to the legacy API
      // and is rejected as an unknown field by /v2/chat.
      if (request.tool_choice === 'required') body.tool_choice = 'REQUIRED';
      else if (request.tool_choice === 'none') body.tool_choice = 'NONE';
      else if (typeof request.tool_choice === 'object' && request.tool_choice.type === 'function') {
        const chosen = (request.tool_choice as { type: 'function'; function: { name: string } }).function.name;
        const found = tools.find((t: any) => t.function?.name === chosen);
        body.tools = found ? [found] : tools;
        body.tool_choice = 'REQUIRED';
      }
    }
    return body;
  }

  private toCohereMessage(m: Message): Record<string, unknown> {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.tool_call_id,
        content: typeof m.content === 'string' ? m.content : this.textOf(m.content),
      };
    }
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length) {
      return {
        role: 'assistant',
        tool_calls: m.tool_calls.map((tc: any) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments },
        })),
      };
    }
    const content: unknown =
      typeof m.content === 'string'
        ? m.content
        : m.content.map((p: ContentPart) =>
            p.type === 'text'
              ? { type: 'text', text: p.text }
              : p.type === 'image_url'
                ? { type: 'image', url: p.image_url.url }
                : { type: 'text', text: '' }
          );
    return { role: m.role, content };
  }

  private textOf(parts: ContentPart[] | string): string {
    if (typeof parts === 'string') return parts;
    return parts.filter((p) => p.type === 'text').map((p) => (p as any).text).join('');
  }

  /** Native V2 token counts are not the smaller billed/cache-discounted units. */
  private mapChatUsage(reported: any): UnifiedResponse['usage'] {
    const tokens = reported?.tokens;
    if (!tokens) return undefined;
    const input = tokens.input_tokens ?? tokens.input;
    const output = tokens.output_tokens ?? tokens.output;
    // Missing/malformed metrics are unknown, not invented zero usage.
    if (typeof input !== 'number' || typeof output !== 'number' ||
        !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return undefined;
    return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  }

  private async executeChat(request: UnifiedRequest, options?: ExecuteOptions): Promise<UnifiedResponse> {
    const start = Date.now();
    const body = this.buildCohereChatBody(request, false);

    const response = await this.fetchWithTimeout(`${this.configBaseUrl()}/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders,
      },
      body: JSON.stringify(body),
      timeoutMs: options?.timeoutMs ?? 120000,
      signal: options?.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      const httpMeta: HttpMeta = { response, request: new Request(response.url), body: text };
      const httpError = createHttpError(response.status, httpMeta);
      throw new ProviderError(`Cohere chat: ${httpError.message}`, this.providerId, response.status);
    }

    const data = (await response.json()) as any;
    const message = data.message || {};
    const textParts = (message.content || [])
      .filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('');
    const toolCalls = (message.tool_calls || []).map((tc: any) => ({
      id: tc.id,
      type: 'function' as const,
      function: {
        name: tc.function?.name,
        arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
      },
    }));

    const usage = this.mapChatUsage(data.usage);

    return {
      modality: 'llm',
      requestId: `cohere_${Date.now()}`,
      providerId: this.providerId,
      modelId: request.model || COHERE_DEFAULT_MODEL,
      message: {
        role: 'assistant',
        content: textParts,
        tool_calls: toolCalls.length ? toolCalls : undefined,
      },
      usage,
      finishReason: this.mapFinishReason(data.finish_reason),
      latencyMs: Date.now() - start,
    };
  }

  private mapFinishReason(reason?: string): UnifiedResponse['finishReason'] {
    switch (reason) {
      case 'COMPLETE':
      case 'STOP':
        return 'stop';
      case 'MAX_TOKENS':
        return 'length';
      case 'TOOL_CALL':
        return 'tool_calls';
      case 'CONTENT_FILTER':
        return 'content_filter';
      default:
        return reason ? ('stop' as const) : null;
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    return [
      { modelId: 'rerank-english-v3.0', modality: 'reranking', capabilities: ['reranking'] },
      { modelId: 'rerank-multilingual-v3.0', modality: 'reranking', capabilities: ['reranking', 'multilingual'] },
      { modelId: 'embed-english-v3.0', modality: 'embedding', capabilities: ['embedding'] },
      { modelId: 'embed-multilingual-v3.0', modality: 'embedding', capabilities: ['embedding', 'multilingual'] },
    ];
  }
}
