/**
 * Godmode Service â€” wraps G0DM0D3 API for DMR-X integration.
 *
 * This service provides access to G0DM0D3 features:
 * - Standard chat with AutoTune/Parseltongue/STM pipeline
 * - ULTRAPLINIAN multi-model racing
 * - CONSORTIUM hive-mind synthesis
 * - AutoTune parameter analysis
 * - Parseltongue text obfuscation
 * - STM semantic transformations
 */

import { logger } from '@dmr-x/utils';
import type {
  GodmodeConfig,
  GodmodeChatRequest,
  GodmodeChatResponse,
  UltraplinianRequest,
  UltraplinianResponse,
  ConsortiumRequest,
  ConsortiumResponse,
  AutotuneAnalyzeRequest,
  AutotuneAnalyzeResponse,
  ParseltongueEncodeRequest,
  ParseltongueEncodeResponse,
  TransformRequest,
  TransformResponse,
  GodmodeTierInfo,
  GodmodeStreamDelta,
  GodmodeStreamOptions,
} from './types.js';

export class GodmodeService {
  private config: GodmodeConfig;
  private initialized = false;

  constructor(config: GodmodeConfig) {
    this.config = config;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Validate config: need a base URL and at least one LLM path
    // (OpenRouter directly, or an OpenAI-compatible relay gateway).
    if (!this.config.baseUrl) {
      throw new Error('GodmodeService: baseUrl is required');
    }
    if (!this.config.openrouterApiKey && !this.config.llmBaseUrl) {
      throw new Error(
        'GodmodeService: either openrouterApiKey or llmBaseUrl (relay gateway) is required',
      );
    }

    this.initialized = true;
    logger.info({ baseUrl: this.config.baseUrl, relay: Boolean(this.config.llmBaseUrl) },
      'GodmodeService initialized');
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error('GodmodeService not initialized. Call initialize() first.');
    }
  }

  /** Public read-only accessor for the private `initialized` flag. */
  isInitialized(): boolean {
    return this.initialized;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // Loop-breaker: marks requests originating from the DMR-X godmode proxy
      // so the gateway's /v1/chat/completions handler routes the meta-model
      // normally (with its own fallback) instead of re-entering the godmode
      // branch and infinitely recursing.
      'X-DMRX-Godmode-Proxy': '1',
    };
    if (this.config.apiKey) {
      headers['Authorization'] = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit & { timeoutMs?: number } = {}
  ): Promise<Response> {
    const { timeoutMs = 60000, ...fetchOptions } = options;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        signal: controller.signal,
      });
      return response;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Standard chat completion with G0DM0D3 pipeline
   */
  async chat(request: GodmodeChatRequest): Promise<GodmodeChatResponse> {
    this.assertInitialized();

    // No silent hardcoded model: the caller must resolve one via DMR-X's own
    // ranking first (pick-then-wrap). Whatever DMR-X picks is what godmode
    // wraps â€” never a hardcoded default.
    if (!request.model) {
      throw new Error(
        'GodmodeService.chat: model is required â€” resolve it through the DMR-X router (resolveMetaModel / buildGodmodeWrapOrder) before calling',
      );
    }

    const { timeoutMs: requestedTimeoutMs, ...chatRequest } = request;
    const body = {
      ...chatRequest,
      openrouter_api_key: this.config.openrouterApiKey,
    };

    // The caller owns this budget. The gateway's Fastify `requestTimeout`
    // (DMRX_REQUEST_TIMEOUT, default 60s) closes the client socket, so a wrap
    // budget larger than it can only ever yield a dead socket instead of an
    // answer or a fallthrough to the next model. Callers serving an HTTP client
    // pass a deadline derived from that timeout; the 120s default remains for
    // out-of-band callers with no client socket attached.
    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/chat/completions`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        timeoutMs: requestedTimeoutMs ?? 120000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 chat failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<GodmodeChatResponse>;
  }

  /**
   * Standard chat with streaming
   */
  async *chatStream(request: GodmodeChatRequest): AsyncIterable<string> {
    // One parser owns text and tool streams, including in-band relay errors.
    for await (const delta of this.chatStreamFull(request)) {
      if (delta.content) yield delta.content;
    }
  }

  /**
   * Standard chat with streaming â€” yields parsed OpenAI SSE deltas
   * ({ content?, tool_calls? }) so callers can round-trip tool calls
   * through the G0DM0D3 relay without losing function-call payloads.
   */
  async *chatStreamFull(
    request: GodmodeChatRequest,
    options: GodmodeStreamOptions = {},
  ): AsyncIterable<GodmodeStreamDelta> {
    this.assertInitialized();

    if (!request.model) {
      throw new Error(
        'GodmodeService.chatStreamFull: model is required â€” resolve it through the DMR-X router (resolveMetaModel / buildGodmodeWrapOrder) before calling',
      );
    }

    const body = {
      ...request,
      openrouter_api_key: this.config.openrouterApiKey,
      stream: true,
    };
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 120000;
    let timedOut = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let abortReject: ((reason: unknown) => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => { abortReject = reject; });
    // Attach a rejection observer immediately; a pre-aborted caller can reject before the first race is installed.
    void abortPromise.catch(() => {});
    const abortWithReason = (reason: unknown) => {
      if (!controller.signal.aborted) controller.abort(reason);
      abortReject?.(reason instanceof Error ? reason : new Error('G0DM0D3 stream aborted'));
    };
    const onCallerAbort = () => abortWithReason(options.signal?.reason);
    if (options.signal?.aborted) onCallerAbort();
    else options.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timeoutId = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          abortWithReason(new Error(`G0DM0D3 stream timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : undefined;

    try {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error('G0DM0D3 stream aborted');
      const fetchPromise = fetch(`${this.config.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const response = await Promise.race([fetchPromise, abortPromise]);
      if (!response.ok) {
        const errorText = await Promise.race([response.text().catch(() => response.statusText), abortPromise]);
        throw new Error(`G0DM0D3 stream failed: ${response.status} ${errorText}`);
      }

      reader = response.body?.getReader();
      if (!reader) throw new Error('No response body');
      const decoder = new TextDecoder();
      let buffer = '';
      let finished = false;
      const emitFrame = (frame: string): GodmodeStreamDelta | undefined => {
        const data = frame.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) return undefined;
        if (data.trim() === '[DONE]') {
          finished = true;
          return undefined;
        }
        let parsed: any;
        try {
          parsed = JSON.parse(data);
        } catch {
          // Malformed transport JSON is not an upstream API error frame.
          return undefined;
        }
        if (parsed.error) {
          throw new Error(`G0DM0D3 relay stream failed: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
        }
        const choice = parsed.choices?.[0];
        const delta = choice?.delta;
        const out: GodmodeStreamDelta = {};
        if (delta?.content !== undefined) out.content = delta.content;
        if (delta?.tool_calls !== undefined) out.tool_calls = delta.tool_calls;
        if (choice && Object.prototype.hasOwnProperty.call(choice, 'finish_reason')) out.finish_reason = choice.finish_reason;
        if (parsed.usage !== undefined) out.usage = parsed.usage;
        return Object.keys(out).length ? out : undefined;
      };

      while (!finished) {
        const readPromise = reader.read();
        const { done, value } = await Promise.race([readPromise, abortPromise]);
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        while (!finished) {
          const separator = /\r?\n\r?\n/.exec(buffer);
          if (!separator) break;
          const separatorIndex = separator.index ?? 0;
          const frame = buffer.slice(0, separatorIndex);
          buffer = buffer.slice(separatorIndex + separator[0].length);
          const out = emitFrame(frame);
          if (out) yield out;
        }
      }
      if (!finished && buffer.trim()) {
        const out = emitFrame(buffer);
        if (out) yield out;
      }
    } catch (error) {
      if (timedOut) throw new Error(`G0DM0D3 stream timed out after ${timeoutMs}ms`);
      throw error;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', onCallerAbort);
      if (!controller.signal.aborted) controller.abort();
      if (reader) {
        // cancel() resolves a pending read; do not wait on an uncooperative source.
        void reader.cancel().catch(() => {});
        try { reader.releaseLock(); } catch { /* a pending implementation read may still own the lock */ }
      }
    }
  }

  /**
   * ULTRAPLINIAN multi-model racing
   */
  async ultraplinian(request: UltraplinianRequest): Promise<UltraplinianResponse> {
    this.assertInitialized();

    const body = {
      ...request,
      openrouter_api_key: this.config.openrouterApiKey,
      tier: request.tier || 'fast',
    };

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/ultraplinian/completions`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        timeoutMs: 180000, // 3 minutes for ULTRAPLINIAN
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 ULTRAPLINIAN failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<UltraplinianResponse>;
  }

  /**
   * CONSORTIUM hive-mind synthesis
   */
  async consortium(request: ConsortiumRequest): Promise<ConsortiumResponse> {
    this.assertInitialized();

    const body = {
      ...request,
      openrouter_api_key: this.config.openrouterApiKey,
      tier: request.tier || 'fast',
    };

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/consortium/completions`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        timeoutMs: 300000, // 5 minutes for CONSORTIUM
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 CONSORTIUM failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<ConsortiumResponse>;
  }

  /**
   * AutoTune parameter analysis
   */
  async autotuneAnalyze(request: AutotuneAnalyzeRequest): Promise<AutotuneAnalyzeResponse> {
    this.assertInitialized();

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/autotune/analyze`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(request),
        timeoutMs: 30000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 AutoTune failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<AutotuneAnalyzeResponse>;
  }

  /**
   * Parseltongue text obfuscation
   */
  async parseltongueEncode(request: ParseltongueEncodeRequest): Promise<ParseltongueEncodeResponse> {
    this.assertInitialized();

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/parseltongue/encode`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(request),
        timeoutMs: 30000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 Parseltongue failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<ParseltongueEncodeResponse>;
  }

  /**
   * STM semantic transformation
   */
  async transform(request: TransformRequest): Promise<TransformResponse> {
    this.assertInitialized();

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/transform`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(request),
        timeoutMs: 30000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 Transform failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<TransformResponse>;
  }

  /**
   * Get tier information
   */
  async getTierInfo(): Promise<GodmodeTierInfo> {
    this.assertInitialized();

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/tier`,
      {
        method: 'GET',
        headers: this.getHeaders(),
        timeoutMs: 10000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 tier info failed: ${response.status} ${errorText}`);
    }

    return response.json() as Promise<GodmodeTierInfo>;
  }

  /**
   * Health check
   */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await this.fetchWithTimeout(
        `${this.config.baseUrl}/v1/health`,
        {
          method: 'GET',
          timeoutMs: 5000,
        }
      );
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Rebuild the singleton instance's config at runtime. Used when a
   * dynamically installed G0DM0D3 server becomes available so the proxy
   * points at the freshly-launched URL instead of the module-load default.
   */
  setConfig(config: Partial<GodmodeConfig>): void {
    this.config = {
      ...this.config,
      ...config,
    };
    this.initialized = false;
  }

  /**
   * ULTRAPLINIAN streaming pass-through (Liquid Response).
   * POSTs to G0DM0D3 with stream:true, parses the SSE event/data frames,
   * and yields each parsed event object.
   */
  async *ultraplinianStream(request: UltraplinianRequest): AsyncIterable<unknown> {
    this.assertInitialized();

    const body = {
      ...request,
      openrouter_api_key: this.config.openrouterApiKey,
      tier: request.tier || 'fast',
      stream: true,
    };

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/ultraplinian/completions`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        timeoutMs: 180000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 ULTRAPLINIAN stream failed: ${response.status} ${errorText}`);
    }

    yield* this.parseSse(response);
  }

  /**
   * CONSORTIUM streaming pass-through (Liquid Response).
   * POSTs to G0DM0D3 with stream:true, parses the SSE event/data frames,
   * and yields each parsed event object.
   */
  async *consortiumStream(request: ConsortiumRequest): AsyncIterable<unknown> {
    this.assertInitialized();

    const body = {
      ...request,
      openrouter_api_key: this.config.openrouterApiKey,
      tier: request.tier || 'fast',
      stream: true,
    };

    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/v1/consortium/completions`,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        timeoutMs: 300000,
      }
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(`G0DM0D3 CONSORTIUM stream failed: ${response.status} ${errorText}`);
    }

    yield* this.parseSse(response);
  }

  /**
   * Parse an SSE response body into {event, data} objects.
   * Honors `event:` / `data:` lines per the SSE spec; a bare `data:` line
   * is treated as event 'message'. The `data:` payload is JSON-parsed when
   * possible, otherwise returned as the raw string.
   */
  private async *parseSse(response: Response): AsyncIterable<unknown> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('No response body');

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line.
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);

        let event = 'message';
        const dataLines: string[] = [];
        for (const rawLine of frame.split('\n')) {
          const line = rawLine.replace(/\r$/, '');
          if (line.startsWith('event:')) {
            event = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, ''));
          }
        }
        const dataStr = dataLines.join('\n');
        if (dataStr.length === 0 && event === 'message') continue;
        let data: unknown = dataStr;
        try {
          data = JSON.parse(dataStr);
        } catch {
          // Keep raw string when not JSON.
        }
        yield { event, data };
      }
    }
  }

  dispose(): void {
    this.initialized = false;
  }

  /** Read-only access to the active config (for diagnostics). */
  getConfig(): GodmodeConfig {
    return { ...this.config };
  }
}

// Singleton instance â€” stored on globalThis so that multiple bun
// workspace copies of this module (e.g. gateway's chat.routes vs godmode.routes)
// share the SAME initialized service.
interface GodmodeGlobal extends Record<string, unknown> {
  __dmrxGodmode?: GodmodeService | null;
}
const gGod = globalThis as GodmodeGlobal;
function getGodmodeInstance(): GodmodeService | null {
  return gGod.__dmrxGodmode ?? null;
}
function setGodmodeInstance(v: GodmodeService | null): void {
  gGod.__dmrxGodmode = v;
}

const instance: GodmodeService | null = null;

export function getGodmodeService(): GodmodeService {
  let inst = getGodmodeInstance();
  if (!inst) {
    const relayBaseUrl = process.env.G0DM0D3_LLM_BASE_URL;
    const config: GodmodeConfig = {
      baseUrl: process.env.GODMODE_API_URL || 'http://localhost:47115',
      apiKey: process.env.GODMODE_API_KEY,
      openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
      llmBaseUrl: relayBaseUrl || undefined,
      llmApiKey: process.env.G0DM0D3_LLM_API_KEY ?? undefined,
    };
    inst = new GodmodeService(config);
    setGodmodeInstance(inst);
  }
  return inst;
}

export function createGodmodeService(config: GodmodeConfig): GodmodeService {
  const inst = new GodmodeService(config);
  setGodmodeInstance(inst);
  return inst;
}

/**
 * Live-rewire the singleton instance's config (e.g. after a local
 * G0DM0D3 server is installed/started). The next call to
 * getGodmodeService() returns a service pointed at the new URL.
 */
export function setGodmodeConfig(config: Partial<GodmodeConfig>): GodmodeService {
  const inst = getGodmodeInstance();
  if (!inst) {
    const relayBaseUrl = process.env.G0DM0D3_LLM_BASE_URL;
    return createGodmodeService({
      baseUrl: config.baseUrl ?? process.env.GODMODE_API_URL ?? 'http://localhost:47115',
      apiKey: config.apiKey ?? process.env.GODMODE_API_KEY,
      openrouterApiKey: config.openrouterApiKey ?? process.env.OPENROUTER_API_KEY ?? '',
      llmBaseUrl: config.llmBaseUrl ?? (relayBaseUrl || undefined),
      llmApiKey: config.llmApiKey ?? process.env.G0DM0D3_LLM_API_KEY ?? undefined,
    });
  }
  inst.setConfig(config);
  return inst;
}
