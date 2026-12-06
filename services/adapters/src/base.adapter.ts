import type { Modality, UnifiedRequest, UnifiedResponse, StreamChunk } from '@dmr-x/core';
import { attachCredentialPoolFailure, ProviderError } from '@dmr-x/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { boundCredentialResponse } from './credential-stream.js';
import { summarizeValidationIssues, validationRecoveryCategory } from './validation-diagnostics.js';
import {
  logger,
  DefaultHttpHooks,
  type BeforeRequestHook,
  type AfterSuccessHook,
  type AfterErrorHook,
  createHttpError,
  HttpError,
  withRetry,
  TemporaryError,
  PermanentError,
  isConnectionError,
  isTimeoutError,
  isAbortError,
  type RetryConfig,
  ConnectionError,
  ClientTimeoutError,
  match,
  type Result,
} from '@dmr-x/utils';
import { trace, SpanStatusCode, SpanKind, propagation, context } from '@opentelemetry/api';
import { getRateLimitTracker, supportsRateLimitHeaders, keyRotationService, parseLimitFromError } from '@dmr-x/quota';

import type {
  ProviderAdapter,
  ProviderConfig,
  HealthStatus,
  ModelInfo,
  ExecuteOptions,
} from './adapter.interface.js';

// All adapters share a single tracer instance (see services/telemetry/src/tracer.ts).
// `adapter.fetch` spans get the active gateway request as their parent
// because they are called from `router.execute`, which runs inside the
// `http.request` span started in apps/gateway/src/server.ts.
const tracer = trace.getTracer('dmr-x-gateway', '0.4.0');

/**
 * HTTP status codes retried against the SAME provider.
 *
 * 502 = Bad Gateway (upstream failure)
 * 503 = Service Unavailable (transient outage)
 * 504 = Gateway Timeout (upstream timeout)
 *
 * These are transient server-side hiccups where the same provider is likely
 * to succeed shortly, so sleeping and retrying in place is worthwhile.
 *
 * 429 is deliberately NOT here. A rate limit means "this key has no capacity
 * right now" — waiting does not change that, and DMR-X almost always has other
 * providers and other keys ready. Retrying in place burned the full
 * `maxElapsedTime` budget per provider before the fallback chain was even
 * consulted; with several rate-limited providers in a chain (cohere and
 * zukijourney each hit attempt 4 dozens of times in one run) a single request
 * took 22-47s while idle models sat unused. Returning immediately lets the
 * fallback executor move to the next candidate, which IS the correct retry for
 * a quota error. Free-tier keys make this the common path, not the rare one.
 */
const RETRYABLE_PROVIDER_STATUSES = new Set([408, 425, 500, 502, 503, 504]);

interface CredentialBudget {
  deadline?: number;
  signal?: AbortSignal;
  cancel?: () => void;
}

interface CredentialResponseContext {
  budget: CredentialBudget;
  poolSize: number;
  statuses: readonly number[];
}

export abstract class BaseAdapter implements ProviderAdapter {
  abstract readonly providerId: string;
  abstract readonly supportedModalities: Modality[];

  protected config: ProviderConfig = { baseUrl: '' };
  protected initialized = false;

  /** Narrow read accessors. Subclasses read config through these instead of the field. */
  protected configBaseUrl(): string | undefined {
    return this.config.baseUrl;
  }

  protected configApiKey(): string | undefined {
    return this.config.apiKey;
  }

  protected configHealthCheckTimeoutMs() {
    return this.config.healthCheckTimeoutMs;
  }

  protected configModel(): unknown {
    return (this.config as { model?: unknown }).model;
  }
  protected readonly hooks: DefaultHttpHooks = new DefaultHttpHooks();

  /**
   * Retry configuration for all HTTP requests made by this adapter.
   *
   * Defaults to exponential backoff: 1 s initial delay, 2x exponent, 10 s max
   * interval, 30 s total budget. Retries on HTTP 502/503/504 (NOT 429 — that
   * fails over to the next provider instead, see RETRYABLE_STATUS_CODES), connection
   * errors (ECONNRESET, "fetch failed"), and timeout errors.  Respects
   * Retry-After headers when present.
   *
   * Subclasses can override this to customise retry behaviour.
   * Set to `{ strategy: 'none' }` to disable retries entirely.
   */
  protected retryConfig: RetryConfig = {
    strategy: 'backoff',
    backoff: {
      initialInterval: 800,
      maxInterval: 4000,
      exponent: 2,
      // Trimmed from 30s so a dead/hanging provider fails fast and the
      // fallback executor can select a healthy provider within a few
      // seconds — keeps end clients (e.g. the pi agent) from timing out
      // while DMR-X smooths over provider failures.
      maxElapsedTime: 8000,
      // Hard cap of 2 total attempts (1 in-place retry). Without it the
      // backoff curve implies ~4 attempts (~7.5s of dead time per failing
      // provider before the router's fallback chain even gets a turn).
      // The chain IS the retry strategy here; in-place retries only exist
      // to absorb a single blip, so hand off fast.
      maxAttempts: 2,
    },
    retryConnectionErrors: true,
  };

  /**
   * Every credential the operator has stored for this provider, highest
   * priority first. Populated by `setKeys()`; empty for single-key providers.
   */
  protected keyPool: string[] = [];
  private keyPoolReplaced = false;
  private rateLimitTrackingEnabled = false;
  private readonly credentialResponses = new WeakMap<Response, CredentialResponseContext>();
  // Per returned rawFetch response, never the shared retry/credential budget.
  private readonly streamRequestBudgets = new WeakMap<Response, CredentialBudget>();

  async initialize(config: ProviderConfig): Promise<void> {
    this.config = config;
    this.keyPool = [];
    this.keyPoolReplaced = false;
    keyRotationService.registerKeys(this.providerId, config.apiKey ? [config.apiKey] : []);
    this.initialized = true;
    // Auto-enable rate limit tracking for adapters with API keys
    if (config.apiKey) {
      this.enableRateLimitTracking();
    }
    logger.info({ providerId: this.providerId }, 'Adapter initialized');
  }

  /**
   * Hand this adapter the full credential pool from the `provider_keys`
   * vault so requests can spread across keys instead of pinning to one.
   *
   * This lives on the base class because only the two generic adapters
   * implemented it. Every dedicated adapter — Cohere among them — silently
   * ignored the extra keys, so a provider with five free-tier keys got the
   * throughput of one and 429'd as soon as that single key's quota ran out.
   * The gateway feature-detects `setKeys`, so defining it here is what makes
   * the pool reach those adapters at all.
   */
  setKeys(keys: string[]): void {
    const deduped = [...new Set(keys.filter(Boolean))];
    this.keyPool = deduped;
    this.keyPoolReplaced = true;
    keyRotationService.registerKeys(this.providerId, deduped);
    this.config = { ...this.config, apiKey: deduped[0] ?? '', accessToken: undefined };
    if (deduped.length > 0) this.enableRateLimitTracking();
  }

  protected readonly credentialContext = new AsyncLocalStorage<Readonly<{
    key: string;
    budget: CredentialBudget;
    observation: { sent: boolean };
  }>>();

  /** The credential attempt scoped to the current async context, if any. */
  protected getActiveCredentialAttempt() {
    return this.credentialContext.getStore();
  }

  /**
   * The credential to use for the next outbound request.
   *
   * Pooled dispatches reuse their immutable attempt credential. Outside a
   * dispatch, single-key adapters keep their fallback and multi-key picks
   * are restricted to the configured pool. No ambient key can replace it.
   */
  protected nextKey(fallback: string, modelId?: string): string {
    const attempt = this.credentialContext.getStore();
    if (attempt) return attempt.key;
    if (this.keyPool.length <= 1) return this.keyPoolReplaced ? this.keyPool[0] ?? '' : fallback;
    const selected = keyRotationService.getNextKey(this.providerId, modelId);
    return selected && this.keyPool.includes(selected) ? selected : this.keyPool[0];
  }

  /**
   * Statuses that describe the CREDENTIAL rather than the request, and so are
   * worth retrying on a different key: revoked/unscoped (401/403), exhausted
   * billing on that key (402), model not enabled for that key's project
   * (404), and spent quota (429).
   */
  protected static readonly KEY_SCOPED_STATUSES: ReadonlySet<number> = new Set([401, 402, 403, 404, 429]);

  /** Auth failures are account-scoped, never proof that sibling accounts failed. */
  protected static readonly AUTH_STATUSES: ReadonlySet<number> = new Set([401, 403]);

  /**
   * Run `operation` against the key pool, advancing to the next key whenever
   * the failure is key-scoped.
   *
   * Adapters that hold several free-tier keys otherwise threw away most of
   * their capacity: rotation spread requests across keys, but a request that
   * happened to land on an exhausted key failed outright instead of trying a
   * sibling. With a pool of five where two are spent, that is a ~40% error
   * rate on traffic the pool could have served.
   *
   * With no pool this is one attempt, including failure evidence.
   */
  protected async withKeyRotation<T>(
    operation: () => Promise<T>, modelId?: string, options?: ExecuteOptions,
  ): Promise<T> {
    return this.withCredentialPool(this.keyPool, this.config.apiKey || '', operation, modelId, options);
  }

  /** Snapshot credentials once; each attempt keeps its identity across async hooks. */
  protected async withCredentialPool<T>(
    keys: readonly string[], fallback: string, operation: (key: string) => Promise<T>,
    modelId?: string, options?: ExecuteOptions,
  ): Promise<T> {
    const pool = [...new Set(keys.filter(Boolean))];
    if (!pool.length) pool.push(fallback);
    const selected = pool.length > 1 ? keyRotationService.getNextKey(this.providerId, modelId) : pool[0];
    const start = Math.max(0, pool.indexOf(selected ?? ''));
    const cancellation = new AbortController();
    const budget: CredentialBudget = {
      deadline: options?.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs,
      signal: options?.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal,
      cancel: () => cancellation.abort(),
    };
    const statuses: number[] = [];
    for (let i = 0; i < pool.length; i++) {
      try {
        this.assertCredentialBudget(budget);
      } catch (error) {
        throw attachCredentialPoolFailure(error, pool.length, statuses);
      }
      const key = pool[(start + i) % pool.length];
      const attempt = Object.freeze({ key, budget, observation: { sent: false } });
      try {
        const result = await this.credentialContext.run(attempt,
          () => this.withCredentialBudget(() => operation(key), budget));
        if (result instanceof Response) {
          this.credentialResponses.set(result, { budget, poolSize: pool.length, statuses: [...statuses] });
        }
        return result;
      } catch (error) {
        const status = (error as { statusCode?: number })?.statusCode;
        if (attempt.observation.sent) statuses.push(typeof status === 'number' ? status : 0);
        if (i === pool.length - 1 || !status || !BaseAdapter.KEY_SCOPED_STATUSES.has(status)) {
          throw attachCredentialPoolFailure(error, pool.length, statuses);
        }
        logger.warn(
          { providerId: this.providerId, status, attempt: i + 1, of: pool.length },
          'Key-scoped failure — retrying on the next distinct credential',
        );
      }
    }
    throw new Error('Credential traversal ended without a result');
  }

  private assertCredentialBudget(budget: CredentialBudget): void {
    if (budget.signal?.aborted || (budget.deadline !== undefined && Date.now() >= budget.deadline)) {
      throw new ProviderError(`${this.providerId}: Request timed out or cancelled`, this.providerId, 504);
    }
  }

  /** Enforce the same attempt budget after parsing/read-ahead, before delivery. */
  protected assertStreamBudget(response: Response): void {
    const attempt = this.credentialResponses.get(response);
    if (attempt) this.assertCredentialBudget(attempt.budget);
    const requestBudget = this.streamRequestBudgets.get(response);
    if (requestBudget) this.assertCredentialBudget(requestBudget);
  }

  protected boundCredentialStream(response: Response): Response {
    const attempt = this.credentialResponses.get(response);
    if (!attempt) return response;
    return boundCredentialResponse(response, attempt.budget, () => this.streamCredentialFailure(
      new ProviderError(`${this.providerId}: Request timed out or cancelled`, this.providerId, 504), response,
    ) as Error);
  }

  protected streamCredentialFailure(error: unknown, response: Response): unknown {
    const attempt = this.credentialResponses.get(response);
    if (!attempt) return error;
    const status = (error as { statusCode?: number })?.statusCode;
    return attachCredentialPoolFailure(error, attempt.poolSize,
      [...attempt.statuses, typeof status === 'number' ? status : 0]);
  }

  /** Bound hooks, body parsing and nested retry sleeps, not only fetch. */
  private async withCredentialBudget<T>(operation: () => Promise<T>, budget: CredentialBudget): Promise<T> {
    const pending = operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => {
        const expired = () => {
          reject(new ProviderError(
            `${this.providerId}: Request timed out or cancelled`, this.providerId, 504,
          ));
          budget.cancel?.();
        };
        if (budget.signal?.aborted) return expired();
        if (budget.deadline !== undefined) {
          timer = setTimeout(expired, Math.max(0, budget.deadline - Date.now()));
        }
        onAbort = expired;
        budget.signal?.addEventListener('abort', onAbort, { once: true });
      })]);
    } catch (error) {
      // Aborting the transport is not the same as finishing the dispatch.
      // Wait for the owned fetch/body/retry operation to observe cancellation
      // before releasing its caller's admission/settlement lifetime.
      if (budget.signal?.aborted) await pending.catch(() => {});
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) budget.signal?.removeEventListener('abort', onAbort);
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.initialized) {
      return { healthy: false, latencyMs: 0, error: 'Adapter not initialized' };
    }
    const start = Date.now();
    try {
      await this.checkHealth();
      return { healthy: true, latencyMs: Date.now() - start };
    } catch (error) {
      return {
        healthy: false,
        latencyMs: Date.now() - start,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  protected abstract checkHealth(): Promise<void>;

  abstract execute(request: UnifiedRequest, options?: ExecuteOptions): Promise<UnifiedResponse>;
  abstract executeStream(request: UnifiedRequest, options?: ExecuteOptions): AsyncIterable<StreamChunk>;
  abstract listModels(): Promise<ModelInfo[]>;

  async dispose(): Promise<void> {
    this.initialized = false;
    logger.info({ providerId: this.providerId }, 'Adapter disposed');
  }

  protected assertInitialized(): void {
    if (!this.initialized) {
      throw new Error(`Adapter ${this.providerId} not initialized`);
    }
  }

  /**
   * Standardized error handler for adapter execute methods.
   * Converts transport-level errors (connection, timeout, HTTP) into
   * ProviderError instances with appropriate status codes.
   *
   * Usage in subclass execute() methods:
   *   try { ... } catch (err) { throw this.handleAdapterError(err); }
   *
   * @param error - The caught error
   * @param context - Optional context string (e.g., "stream", "embedding") for error messages
   * @returns ProviderError for transport errors, or re-throws the original error
   */
  protected handleAdapterError(error: unknown, context?: string): ProviderError | never {
    if (error instanceof ProviderError) throw error;

    const prefix = context ? `${this.providerId} ${context}` : this.providerId;

    if (error instanceof HttpError) {
      const isValidationResponse = error.statusCode === 422;
      const validationIssues = isValidationResponse ? summarizeValidationIssues(error.data) : [];
      const providerError = new ProviderError(
        isValidationResponse
          ? `${prefix}: Upstream request validation failed${validationIssues.length ? `: ${validationIssues.map(issue => `${issue.path} (${issue.code})`).join('; ')}` : ''}`
          : `${prefix}: ${error.message}`,
        this.providerId,
        error.statusCode,
        RETRYABLE_PROVIDER_STATUSES.has(error.statusCode),
        isValidationResponse ? undefined : Object.fromEntries(error.headers.entries()),
      );
      if (isValidationResponse) {
        // Even malformed/empty evidence must not retain raw bodies or grant replay.
        // Display summaries are bounded; only complete raw evidence authorizes recovery.
        const fallbackCategory = validationRecoveryCategory(error.data);
        Object.assign(providerError.details!, {
          requestValidation: fallbackCategory === undefined,
          validationIssues,
          ...(fallbackCategory ? { fallbackCategory } : {}),
        });
      } else {
        (providerError as Error).cause = error;
      }
      throw providerError;
    }

    if (error instanceof ConnectionError || isConnectionError(error)) {
      throw new ProviderError(
        `${prefix}: Connection failed - ${error instanceof Error ? error.message : String(error)}`,
        this.providerId,
        502,
      );
    }

    if (error instanceof ClientTimeoutError || isTimeoutError(error) || isAbortError(error)) {
      throw new ProviderError(`${prefix}: Request timed out`, this.providerId, 504);
    }

    throw error;
  }

  /**
   * Register a hook to run before each HTTP request.
   * Use for adding headers, tracing, request IDs, etc.
   */
  onBeforeRequest(hook: BeforeRequestHook): void {
    this.hooks.registerBeforeRequest(hook);
  }

  /**
   * Register a hook to run after a successful HTTP response.
   * Use for logging, metrics, response transformation.
   */
  onAfterSuccess(hook: AfterSuccessHook): void {
    this.hooks.registerAfterSuccess(hook);
  }

  /**
   * Register a hook to run after an HTTP error.
   * Use for error logging, retry decisions, error transformation.
   */
  onAfterError(hook: AfterErrorHook): void {
    this.hooks.registerAfterError(hook);
  }

  /**
   * Key id attributed to usage/quota observations for the CURRENT request.
   *
   * The rotation loop serves retries from sibling keys, but the hooks below
   * used to record `config.apiKey` (the init/first key) for every request, so
   * per-key quota silently accumulated on one credential while others looked
   * idle. During a dispatch this resolves to its async-local attempt key;
   * otherwise to the configured key. Subclasses whose credential lives outside
   * `config.apiKey` (e.g. GenericOpenAI's own `apiKey` field) override this.
   */
  protected getTrackingKeyId(): string {
    const attempt = this.credentialContext.getStore();
    if (attempt) return attempt.key;
    return (this.config.apiKey as string) || '';
  }

  /**
   * Enable automatic rate limit tracking for this adapter.
   * Extracts X-RateLimit-* headers from successful responses and stores
   * them for smart key rotation and quota-aware routing.
   */
  enableRateLimitTracking(): void {
    if (this.rateLimitTrackingEnabled) return;
    if (!supportsRateLimitHeaders(this.providerId)) {
      logger.debug({ providerId: this.providerId }, 'Provider does not support rate limit headers');
      return;
    }
    this.rateLimitTrackingEnabled = true;

    this.hooks.registerAfterSuccess(async (ctx, response) => {
      // Only track for API key requests (not OAuth tokens)
      const trackingKey = this.getTrackingKeyId();
      if (trackingKey) {
        try {
          const tracker = getRateLimitTracker();
          tracker.trackResponse({
            keyId: trackingKey,
            providerId: this.providerId,
            response,
          });
        } catch (error) {
          // Non-critical, just log
          logger.debug({ error, providerId: this.providerId }, 'Failed to track rate limits');
        }
      }
      return response;
    });

    // Self-correcting per-key limits: when the provider rejects a request with
    // a limit hint in the error body (e.g. Groq "Limit 30000, Requested 33476"),
    // learn it against this adapter's own key. This is the per-key half of the
    // learning loop; the model-level half runs in the router's fallback
    // executor (which knows provider+model). model_id is omitted here because
    // the error context doesn't carry it — a key-level learned limit applies
    // to every model on the key, which is correct for credential-scoped caps.
    this.hooks.registerAfterError(async (ctx, response, error) => {
      const trackingKey = this.getTrackingKeyId();
      if (trackingKey) {
        try {
          const message = String((error as Error | undefined)?.message ?? '');
          const parsed = parseLimitFromError(message);
          if (parsed) {
            getRateLimitTracker().learnLimitFromError({
              keyId: trackingKey,
              providerId: this.providerId,
              limit: parsed.limit,
              axis: parsed.axis,
            });
          }
        } catch (error2) {
          // Non-critical, just log
          logger.debug({ error: error2, providerId: this.providerId }, 'Failed to learn limit from error');
        }
      }
      return { response, error };
    });

    logger.info({ providerId: this.providerId }, 'Rate limit tracking enabled');
  }

  /**
   * Get the underlying hooks instance for external registration.
   * Used by the gateway to inject telemetry hooks into adapters.
   */
  getHooks(): DefaultHttpHooks {
    return this.hooks;
  }

  /**
   * Declarative response matching with typed success/error extraction.
   * Use in adapter execute() methods for validated response parsing.
   */
  protected async matchResponse<T = unknown, E = unknown>(
    response: Response,
    request: Request,
    ...matchers: Parameters<typeof match>
  ): Promise<[Result<T, E>, Response]> {
    return match(...matchers)(response, request) as Promise<[Result<T, E>, Response]>;
  }

  /**
   * Raw HTTP fetch with timeout, hooks, and typed error handling.
   * Single attempt -- no retry logic. Used internally by fetchWithTimeout.
   *
   * Wraps the outgoing HTTP request in an `adapter.fetch` OTel span so
   * the parent gateway trace shows every upstream provider call as a
   * child span with timing, status code, and host attributes.
   *
   * Throws:
   * - HttpError subclasses (TooManyRequestsError, BadGatewayError, etc.) for HTTP errors
   * - ClientTimeoutError for request timeouts (AbortController)
   * - ConnectionError for network-level failures (TypeError from fetch)
   */
  private async rawFetch(
    url: string,
    options: RequestInit & { timeoutMs?: number } = {},
  ): Promise<Response> {
    const { timeoutMs: requestedTimeoutMs = 30000, signal: suppliedSignal, ...fetchOptions } = options;
    const attempt = this.credentialContext.getStore();
    const budget = attempt?.budget;
    if (budget) {
      budget.deadline ??= Date.now() + requestedTimeoutMs;
      budget.signal ??= suppliedSignal ?? undefined;
      this.assertCredentialBudget(budget);
    }
    const externalSignal = suppliedSignal && budget?.signal
      ? AbortSignal.any([suppliedSignal, budget.signal]) : suppliedSignal ?? budget?.signal;
    const timeoutMs = budget?.deadline === undefined ? requestedTimeoutMs
      : Math.min(requestedTimeoutMs, Math.max(0, budget.deadline - Date.now()));
    const requestDeadline = Date.now() + timeoutMs;
    // Hooks see semantic cancellation, never successful socket/body disposal.
    const controller = new AbortController();
    const transportController = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const requestBudget = {
      deadline: requestDeadline,
      signal: externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal,
    };
    const bodyBudget = { ...requestBudget };
    let responseFailure: Error | undefined;
    const expired = () => responseFailure ?? new ProviderError(`${this.providerId}: Request timed out or cancelled`, this.providerId, 504);
    const cancelTransport = () => transportController.abort();
    const failTransport = (error: unknown) => {
      if (error instanceof Error) responseFailure = error;
      cancelTransport();
    };
    const ownedResponses = new WeakMap<Response, Response>();
    const ownResponse = (response: Response): Response => {
      const existing = ownedResponses.get(response);
      if (existing) return existing;
      // Hook input disposal must not abort a healthy successor or its derived stream.
      const owned = boundCredentialResponse(response, bodyBudget, expired);
      ownedResponses.set(response, owned);
      ownedResponses.set(owned, owned);
      return owned;
    };

    // If the caller supplied an AbortSignal (e.g. from a client-disconnect
    // AbortController in the streaming routes), wire it to our internal
    // controller so the upstream fetch is cancelled when the caller aborts.
    // This semantic timeout controller is independent of successful transport
    // disposal. The sent Request composes it with transportController below.
    let externalAbortHandler: (() => void) | undefined;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalAbortHandler = () => controller.abort();
        externalSignal.addEventListener('abort', externalAbortHandler);
      }
    }

    // OTel span: one per upstream HTTP call. The propagator injects the
    // W3C `traceparent` header into the request so the provider can keep
    // the trace going (and so the trace UI shows provider-side spans
    // nested under our gateway span).
    const parsedUrl = (() => { try { return new URL(url); } catch { return null; } })();
    // Provider URLs can carry credentials in the query (e.g. Gemini ?key=).
    // Never put the raw URL in trace attributes or exception messages.
    const safeUrl = parsedUrl ? `${parsedUrl.origin}${parsedUrl.pathname}` : '[invalid URL]';
    return tracer.startActiveSpan(
      'adapter.fetch',
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'http.method': (fetchOptions.method || 'GET').toUpperCase(),
          'http.url': safeUrl,
          'url.full': safeUrl,
          'url.scheme': parsedUrl?.protocol.replace(':', '') ?? 'unknown',
          'url.host': parsedUrl?.host ?? 'unknown',
          'server.address': parsedUrl?.host ?? 'unknown',
          'adapter.provider': this.providerId,
        },
      },
      async (span) => {
        try {
          // Build the Request object. We start from `fetchOptions.headers`
          // (a plain object) so we can inject the W3C `traceparent` header
          // in-place — Request.headers is read-only.
          const headers = new Headers(fetchOptions.headers ?? {});
          // Inject W3C `traceparent` (and any other configured propagators
          // — e.g. baggage) into the request headers. No-op if the global
          // propagator isn't set yet, which is fine.
          propagation.inject(context.active(), headers);
          // Persist the (possibly augmented) headers into fetchOptions so
          // the Request below picks them up.
          fetchOptions.headers = headers;

          let request = new Request(url, {
            ...fetchOptions,
            signal: requestBudget.signal,
          });

          // Execute beforeRequest hooks
          const hookCtx = {
            url: new URL(url),
            method: fetchOptions.method || 'GET',
            providerId: this.providerId,
          };
          request = await this.hooks.executeBeforeRequest(hookCtx, request);
          // Retain final hook semantics BEFORE adding physical transport disposal.
          // Request clones/AbortSignal.any follow their inputs; identity is not ownership.
          requestBudget.signal = AbortSignal.any([requestBudget.signal, request.signal]);
          bodyBudget.signal = AbortSignal.any([transportController.signal, requestBudget.signal]);
          request = new Request(request, { signal: bodyBudget.signal });

          if (budget) this.assertCredentialBudget(budget);
          if (controller.signal.aborted) {
            throw new ClientTimeoutError(`${this.providerId}: Request timed out or cancelled`);
          }

          if (attempt) attempt.observation.sent = true;
          let response = ownResponse(await fetch(request));

          span.setAttribute('http.status_code', response.status);

          // Execute afterSuccess hooks for successful responses
          if (response.ok) {
            span.setStatus({ code: SpanStatusCode.OK });
            response = await this.hooks.executeAfterSuccess(
              { ...hookCtx, status: response.status },
              response,
              ownResponse,
            );
          } else {
            // Read error body for typed error creation (clone to keep original readable)
            const errorBody = await response.clone().text();

            // Create a typed HTTP error with full context instead of a plain Error.
            // This produces status-specific classes (TooManyRequestsError, BadGatewayError, etc.)
            // with statusCode, headers, body, and parsed data attached.
            const httpError = createHttpError(response.status, {
              response,
              request,
              body: errorBody,
            });

            // Execute afterError hooks with the typed error
            const result = await this.hooks.executeAfterError(
              { ...hookCtx, status: response.status, error: httpError },
              response,
              httpError,
              ownResponse,
            );

            if (result.response) {
              response = result.response;
            }

            // If hooks didn't recover the response (still not OK), throw the typed error
            if (!response.ok) {
              span.recordException(httpError);
              span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${response.status}` });
              throw httpError;
            }
            span.setStatus({ code: SpanStatusCode.OK });
          }

          const result = boundCredentialResponse(response, bodyBudget, expired, cancelTransport, cancelTransport, failTransport);
          this.streamRequestBudgets.set(result, requestBudget);
          return result;
        } catch (error) {
          cancelTransport();
          if (!(error instanceof HttpError)) {
            // HttpError is already recorded + status set above. Record + status
            // transport errors so the trace shows them distinctly.
            span.recordException(error as Error);
            span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
          }
          // Re-throw typed HTTP errors as-is (already an HttpError subclass)
          if (error instanceof HttpError) {
            throw error;
          }
          // Wrap transport-level errors in typed client errors
          if (error instanceof DOMException && error.name === 'AbortError') {
            throw new ClientTimeoutError(
              `Request to ${safeUrl} timed out after ${timeoutMs}ms`,
              { cause: error },
            );
          }
          if (error instanceof TypeError) {
            throw new ConnectionError(
              `Failed to connect to ${safeUrl}: ${error.message}`,
              { cause: error },
            );
          }
          throw error;
        } finally {
          clearTimeout(timeout);
          if (externalAbortHandler && externalSignal) {
            externalSignal.removeEventListener('abort', externalAbortHandler);
          }
          span.end();
        }
      },
    );
  }

  /**
   * HTTP fetch with automatic retry on transient failures.
   *
   * This is the primary HTTP method used by all adapters. It wraps the raw
   * fetch with exponential backoff retry logic so every adapter gets
   * resilience for free.
   *
   * Retryable (temporary) errors -- retried with backoff:
   * - HTTP 502 (Bad Gateway)
   * - HTTP 503 (Service Unavailable)
   * - HTTP 504 (Gateway Timeout)
   * - Connection errors (ECONNRESET, "fetch failed", etc.)
   * - Timeout errors
   *
   * Permanent errors -- thrown immediately, no retry:
   * - HTTP 429 (rate limited — the router fails over to another provider/key,
   *   which is the correct retry for a quota error)
   * - HTTP 4xx client errors (400, 401, 403, 404, etc.)
   * - HTTP 500/501/5xx not listed above
   * - Any other unexpected error
   *
   * Uses exponential backoff with jitter. Subclasses can override
   * `retryConfig` to customise.
   */
  protected async fetchWithTimeout(
    url: string,
    options: RequestInit & { timeoutMs?: number } = {},
  ): Promise<Response> {
    // Allow adapters to opt out of retry entirely
    if (this.retryConfig.strategy === 'none') {
      return this.rawFetch(url, options);
    }

    const budget = this.credentialContext.getStore()?.budget;
    const signal = options.signal && budget?.signal
      ? AbortSignal.any([options.signal, budget.signal]) : options.signal ?? budget?.signal;
    let attempt = 0;
    // Track the original typed HttpError so we can restore it when retries
    // are exhausted (instead of surfacing a generic TemporaryError).
    let lastRetryableHttpError: HttpError | undefined;

    try {
      return await withRetry(
        async () => {
          attempt++;

          if (attempt > 1) {
            logger.info(
              { providerId: this.providerId, attempt },
              'Retrying HTTP request after transient failure',
            );
          }

          try {
            return await this.rawFetch(url, options);
          } catch (error) {
            // --- Error classification for the retry loop ---

            // Retryable HTTP status codes: throw TemporaryError so withRetry
            // can parse the Retry-After header and schedule the next attempt.
            if (
              error instanceof HttpError &&
              RETRYABLE_PROVIDER_STATUSES.has(error.statusCode)
            ) {
              lastRetryableHttpError = error;
              throw new TemporaryError(
                `Retryable HTTP ${error.statusCode}: ${error.message}`,
                error.rawResponse,
              );
            }

            // Non-retryable HTTP errors (other 4xx/5xx): wrap in
            // PermanentError so withRetry stops immediately.  The original
            // HttpError is attached as `cause`.
            if (error instanceof HttpError) {
              throw new PermanentError(
                `Permanent HTTP ${error.statusCode}: ${error.message}`,
                { cause: error },
              );
            }

            // Connection and timeout errors (already wrapped by rawFetch as
            // ConnectionError / ClientTimeoutError): re-throw as-is so the
            // retryableErrors predicate can classify them.
            throw error;
          }
        },
        {
          config: this.retryConfig,
          signal: signal ?? undefined,
          deadline: budget?.deadline ?? Date.now() + (options.timeoutMs ?? 30000),
          retryableErrors: (err) => {
            // TemporaryError (retryable HTTP status code) -- retry.
            // withRetry will use parseRetryAfter for the delay.
            if (err instanceof TemporaryError) return true;

            // PermanentError (non-retryable HTTP client error) -- stop.
            if (err instanceof PermanentError) return false;

            // Wrapped connection errors from rawFetch
            if (err instanceof ConnectionError) return true;

            // Wrapped timeout errors from rawFetch
            if (err instanceof ClientTimeoutError) return true;

            // Raw connection errors (fallback for any that slipped through)
            if (isConnectionError(err)) return true;

            // Raw timeout errors (fallback)
            if (isTimeoutError(err)) return true;

            // Unknown errors -- do not retry
            return false;
          },
        },
      );
    } catch (error) {
      // --- Error restoration for backward compatibility ---
      //
      // When retries are exhausted for a retryable HTTP error (e.g. 429),
      // withRetry throws the last TemporaryError.  We convert it back to
      // the original typed HttpError (TooManyRequestsError, etc.) so that
      // callers see the same error type they would without retry.
      if (error instanceof TemporaryError && lastRetryableHttpError) {
        throw lastRetryableHttpError;
      }

      // When withRetry throws a PermanentError, unwrap it so callers get
      // the original typed HttpError (BadRequestError, UnauthorizedError, etc.)
      if (error instanceof PermanentError && error.cause instanceof HttpError) {
        throw error.cause;
      }

      throw error;
    }
  }

  /**
   * Fetch with explicit retry semantics.
   * Functionally identical to fetchWithTimeout -- provided for call-site
   * clarity when an adapter wants to signal that retry behaviour is
   * intentional rather than inherited.
   */
  protected async fetchWithRetry(
    url: string,
    options: RequestInit & { timeoutMs?: number } = {},
  ): Promise<Response> {
    return this.fetchWithTimeout(url, options);
  }
}
