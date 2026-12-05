import type { RoutingPlan, UnifiedRequest, UnifiedResponse, ModelBinding } from '@dmr-x/core';
import { AllProvidersFailedError, FallbackDeadlineExceededError, ProviderError, ProviderUnavailableError, QuotaExhaustedError, getCredentialPoolFailure } from '@dmr-x/core';
import type { RateLimitService, QuotaService, KeyRotationService } from '@dmr-x/quota';
import { assertValidOutput, validateOutputContract } from '../output-validation.js';
import { logger } from '@dmr-x/utils';
import {
  isAccountedExecutor,
  isInferenceAdmissionError,
  isInferenceSettlementError,
  isLLMRequest,
} from '../inference-accounting.js';
import { getMetaModel } from '../meta-models.js';
import { credentialCooldownScope } from './credential-cooldown-policy.js';

// Model error tracking: temporarily skip models that returned 404/410
// TTL: a 404 "model not found" means the model was removed upstream and will
// NOT come back on its own â€” skipping it for a year (effectively permanent)
// prevents the router from re-selecting a dead model and burning a fallback
// slot every hour. `auth_error` (bad/expired key) may recover, so 24h. Others 5m.
/**
 * How long a provider/model pair stays on cooldown after a failure.
 *
 * These are recovery windows, not verdicts. The cache is in-memory, so a
 * long TTL is effectively permanent for the lifetime of the process, and
 * both of the long ones were reachable from a single transient failure:
 *
 *   model_not_found â€” was ~1 year. A 404 does not reliably mean "the model
 *     was removed". Measured on Google's free tier, five keys list the same
 *     57 models but only some can actually call a given one, so one unlucky
 *     key 404'd `gemini-2.5-flash` and the model was gone for the process's
 *     whole life even though four other keys served it. Cohere's working
 *     `command-r-plus` was blacklisted for a year the same way. Six hours is
 *     long enough to stop wasting retries on a genuinely dead model and
 *     short enough that a wrong call self-heals.
 *
 *   auth_error â€” was 24 hours. The usual cause is a mis-set key, and the
 *     usual fix is the operator correcting it within minutes; blinding the
 *     router to that model for a day afterwards turns a two-minute config
 *     error into a day-long outage.
 */
const MODEL_ERROR_TTL: Record<string, number> = {
  'model_not_found': 6 * 60 * 60_000, // 6 hours
  'auth_error': 15 * 60_000,          // 15 minutes
  'provider_overloaded': 5 * 60_000,  // 5 minutes
  // 429 is usually transient (upstream throttling window), so a SHORT cooldown
  // keeps the model out of the next few picks without locking it out for long.
  'rate_limit': 2 * 60_000,           // 2 minutes
};
const modelErrorCache = new Map<string, { category: string; expiresAt: number }>();

/**
 * Failure categories that are a property of the *credential*, not the model.
 * A 401 or an exhausted account quota fails identically on every model the
 * provider serves, so cooling one model down leaves the rest to burn fallback
 * slots one at a time. Measured against a dead OpenRouter key: it serves six
 * meta-models, each got tried and cooled separately, and because a request
 * only gets a couple of fallback attempts the router surfaced intermittent
 * "All providers failed" while healthy free candidates sat further down the
 * chain. These categories cool the whole provider instead.
 */
const PROVIDER_WIDE_CATEGORIES = new Set(['auth_error', 'quota', 'insufficient_quota']);
const providerErrorCache = new Map<string, { category: string; expiresAt: number }>();

/** Reset the model error cache. Exported for testing only. */
export function resetModelErrorCache(): void {
  modelErrorCache.clear();
  providerErrorCache.clear();
}

export function resetProviderErrorCache(providerId: string): void {
  providerErrorCache.delete(providerId);
  const prefix = `${providerId}:`;
  for (const key of modelErrorCache.keys()) {
    if (key.startsWith(prefix)) modelErrorCache.delete(key);
  }
}

export interface AdapterExecutor {
  /**
   * Optional synchronous, side-effect-free per-attempt normalization BEFORE
   * accounting admission. Preserve caller ownership, metadata and signal;
   * execute must never increase the prepared output bound. Legacy executors
   * without this seam retain their existing request identity and behavior.
   */
  prepare?(providerId: string, modelId: string, request: UnifiedRequest): UnifiedRequest;
  execute(
    providerId: string,
    modelId: string,
    request: UnifiedRequest
  ): Promise<UnifiedResponse>;
}

export interface FallbackStepConfig {
  /** Trigger: when to use this fallback */
  trigger: 'error' | 'timeout' | 'rate_limit' | 'context_window' | 'content_policy';
  /** Provider/model to fallback to */
  providerId: string;
  modelId: string;
  /** Delay before trying this fallback (ms) */
  waitMs?: number;
}

export interface FallbackOptions {
  /** Effective router policy, including its configured default. */
  freeOnly?: boolean;
  rateLimitService?: RateLimitService;
  quotaService?: QuotaService;
  tenantId?: string;
  requestId?: string;
  onSuccess?: (providerId: string) => void;
  onFailure?: (providerId: string) => void;
  /** Optional configured fallback chain (from config.yaml) */
  configuredFallbacks?: FallbackStepConfig[];
  /** Key rotation service for same-provider key retry */
  keyRotationService?: KeyRotationService;
  /**
   * Global timeout in ms for the entire fallback chain. When the timer fires
   * the request fails with terminal FallbackDeadlineExceededError, not a quota
   * reset hint. Default: plan timeout capped at 30s (12s if absent). 0 disables.
   */
  globalTimeoutMs?: number;
  /** Internal absolute budget shared across hedged retries. */
  deadlineAt?: number;
}

/** A candidate was intentionally not dispatched, so it is not an upstream failure. */
class LocalAdmissionError extends Error {}

/** Caller-global failures must precede health bookkeeping and any replay. */
function isTerminalRoutingError(error: unknown): boolean {
  return (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) ||
    isInferenceSettlementError(error) || error instanceof FallbackDeadlineExceededError ||
    (error instanceof ProviderError && error.statusCode === 422 && error.details?.requestValidation === true);
}

function isRateLimitError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.statusCode === 429;
  }
  return false;
}

function isPaymentRequiredError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.statusCode === 402;
  }
  return false;
}

function isForbiddenError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.statusCode === 403;
  }
  return false;
}

function isProviderOverloadedError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.statusCode === 529 || error.statusCode === 530;
  }
  return false;
}


function isModelNotFoundError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) {
    // Some adapters surface model-not-found as a plain Error/NotFoundError
    // without a ProviderError wrapper. Catch the well-known Google/OpenAI
    // "The requested resource does not exist" / "model not found" phrasing
    // so broken model IDs get evicted from the candidate pool instead of
    // being retried on every turn (which exhausts the fallback chain and
    // makes `auto` report "All providers currently unavailable").
    const msg = String((error as any)?.message ?? '').toLowerCase();
    return (
      msg.includes('requested resource does not exist') ||
      msg.includes('model not found') ||
      msg.includes('model_not_found') ||
      msg.includes('model does not exist') ||
      msg.includes('unknown model') ||
      msg.includes('the model') && msg.includes('does not exist')
    );
  }
  if (error.statusCode === 404 || error.statusCode === 410) return true;
  if (error.statusCode === 400) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes('model not found') ||
      msg.includes('model_not_found') ||
      msg.includes('model not supported') ||
      msg.includes('model_required') ||
      msg.includes('unknown model') ||
      msg.includes('model does not exist') ||
      msg.includes('requested resource does not exist')
    );
  }
  return false;
}

function isAuthError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.statusCode === 401;
  }
  return false;
}

function isInsufficientQuotaError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('insufficient_quota') ||
    msg.includes('insufficient_user_quota') ||
    msg.includes('insufficient user quota') ||
    msg.includes('insufficient quota') ||
    msg.includes('quota_exhausted') ||
    msg.includes('out of credits') ||
    msg.includes('payment_required') ||
    // Billing exhaustion is phrased differently by every gateway, and each
    // phrasing below was observed on this deployment failing EVERY model the
    // provider serves. Classifying them as generic 'error' cooled one model
    // at a time, so a provider with no balance burned a fallback slot per
    // model and surfaced "All providers failed" while payable candidates sat
    // further down the chain:
    //   gitlawb      -> "Insufficient credits â€” top up your balance at ..."
    //   opencode-zen -> "No payment method. Add a payment method here: ..."
    //   tokenrouter  -> "User's credit limit is insufficient, remaining ..."
    msg.includes('insufficient credits') ||
    msg.includes('no payment method') ||
    msg.includes('credit limit is insufficient') ||
    msg.includes('top up your balance') ||
    msg.includes('add a payment method')
  );
}

function isQuotaError(error: unknown): boolean {
  return error instanceof QuotaExhaustedError;
}

/**
 * Failures that LOOK permanent but were observed to succeed on an immediate
 * retry of the same provider+model.
 *
 * Deliberately narrow. A 400 usually means the request really is malformed and
 * retrying is waste â€” so this only matches the two generic phrasings seen
 * flapping on this deployment, and explicitly defers to the specific
 * classifiers first: a context-window overflow, a content-policy block or a
 * model-not-found 400 is a real verdict and must NOT be retried, because the
 * second attempt would fail identically.
 */
function isAmbiguousTransientError(error: unknown, jsonMode = false): boolean {
  if (!(error instanceof ProviderError)) return false;
  if (jsonMode && error.statusCode === 502 &&
      error.message === 'Gemini chat: upstream returned invalid JSON object') {
    return true;
  }
  if (isContextWindowError(error) || isContentPolicyError(error) || isModelNotFoundError(error)) {
    return false;
  }
  const msg = error.message.toLowerCase();
  // "200 with empty content" â€” the upstream accepted the request and returned
  // a well-formed but empty completion. Never a property of the request.
  if (msg.includes('empty content') || msg.includes('empty_output') || msg.includes('without a usable completion')) {
    return true;
  }
  // Generic, detail-free 400. A provider that genuinely dislikes the payload
  // says which field; this phrasing carries no field at all and flaps.
  if (error.statusCode === 400 && msg.includes('invalid request parameters')) {
    return true;
  }
  return false;
}

/**
 * Detect context-window errors (input too long).
 * Providers return 400/413/422 with messages about context length, max tokens, etc.
 */
function isContextWindowError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  if (error.statusCode !== 400 && error.statusCode !== 413 && error.statusCode !== 422) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('context_length') ||
    msg.includes('context window') ||
    msg.includes('maximum context') ||
    msg.includes('token limit') ||
    msg.includes('too many tokens') ||
    msg.includes('input is too long') ||
    msg.includes('max_tokens') ||
    msg.includes('request too large') ||
    msg.includes('payload too large')
  );
}

/**
 * Detect content-policy / moderation errors.
 * Providers return 400/422 with messages about content filtering.
 */
function isContentPolicyError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false;
  if (error.statusCode !== 400 && error.statusCode !== 422) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('content_policy') ||
    msg.includes('content policy') ||
    msg.includes('safety') ||
    msg.includes('blocked') ||
    msg.includes('content filter') ||
    msg.includes('moderation') ||
    msg.includes('flagged') ||
    msg.includes('harmful') ||
    msg.includes('violates')
  );
}

/**
 * Determine the error category for fallback routing.
 */
function classifyError(error: unknown): 'rate_limit' | 'context_window' | 'provider_constraint' | 'content_policy' | 'quota' | 'model_not_found' | 'auth_error' | 'provider_overloaded' | 'insufficient_quota' | 'error' {
  if (error instanceof ProviderError && error.statusCode === 422 &&
      (error.details?.fallbackCategory === 'context_window' || error.details?.fallbackCategory === 'provider_constraint')) {
    return error.details.fallbackCategory;
  }
  if (isPaymentRequiredError(error) || isInsufficientQuotaError(error)) return 'insufficient_quota';
  if (isRateLimitError(error)) return 'rate_limit';
  if (isContextWindowError(error)) return 'context_window';
  if (isContentPolicyError(error)) return 'content_policy';
  if (isQuotaError(error)) return 'quota';
  if (isModelNotFoundError(error)) return 'model_not_found';
  if (isAuthError(error)) return 'auth_error';
  if (isProviderOverloadedError(error)) return 'provider_overloaded';
  return 'error';
}

/**
 * Extract Retry-After header value in milliseconds from a ProviderError.
 * Returns null if no valid Retry-After header is present.
 */
export function extractRetryAfterMs(error: unknown): number | null {
  if (!(error instanceof ProviderError)) return null;
  const headers = error.headers;
  if (!headers) return null;
  const retryAfter = headers['retry-after'] ?? headers['Retry-After'];
  if (!retryAfter) return null;
  const maxRetryAfterMs = 24 * 60 * 60_000;
  const value = retryAfter.trim();
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    const ms = seconds * 1000;
    return Number.isSafeInteger(ms) && ms > 0 && ms <= maxRetryAfterMs ? ms : null;
  }
  const date = new Date(value);
  const ms = date.getTime() - Date.now();
  return Number.isFinite(ms) && ms > 0 && ms <= maxRetryAfterMs ? ms : null;
}

function trackModelError(providerId: string, modelId: string, category: string, retryAfterMs: number | null = null, error?: unknown): void {
  const scope = credentialCooldownScope(error, category);
  if (scope === 'none') return;
  const ttl = category === 'rate_limit' && retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? retryAfterMs
    : MODEL_ERROR_TTL[category] || 5 * 60_000;
  const key = `${providerId}:${modelId}`;
  modelErrorCache.set(key, { category, expiresAt: Date.now() + ttl });
  logger.warn({ providerId, modelId, category, ttl }, 'Tracked model error â€” will skip for cooldown period');

  if (scope === 'provider' && PROVIDER_WIDE_CATEGORIES.has(category)) {
    providerErrorCache.set(providerId, { category, expiresAt: Date.now() + ttl });
    logger.warn({ providerId, category, ttl }, 'Tracked provider-wide error â€” skipping every model on this provider for the cooldown period');
  }
}

/**
 * Shared failure bookkeeping for a failed provider/model step: 429 â†’ penalty +
 * escalating cooldown + usage(0); 402 â†’ 24h payment cooldown; 403 â†’ 24h
 * forbidden cooldown; 529/530 â†’ 5m overload cooldown.
 *
 * Used by BOTH the sequential fallback loop and the parallel-probe rejection
 * path. Before this helper existed, a step probed concurrently that lost the
 * race to a sibling only got its model error tracked â€” never a penalty or
 * cooldown â€” so it was re-selected hot on the next request even though it had
 * 429'd/402'd moments earlier.
 */
async function applyFailurePenalties(
  rls: RateLimitService | undefined,
  providerId: string,
  modelId: string,
  error: unknown,
): Promise<void> {
  if (credentialCooldownScope(error, classifyError(error)) === 'none') return;
  // On 429, add penalty and record usage
  if (rls && isRateLimitError(error)) {
    rls.addPenalty(providerId, modelId);
    // Escalating cooldown (2m -> 10m -> 1h -> 24h) so a repeatedly 429'd
    // provider/model backs off progressively instead of being retried hot.
    rls.recordRateLimitHit?.(providerId, modelId, extractRetryAfterMs(error) ?? undefined);
    // Self-correcting limits: parse the provider's reported ceiling from the
    // error message and push it into the live config (only ever lowers).
    try {
      rls.learnLimitFromError?.(providerId, modelId, error instanceof Error ? error : { message: String(error) });
    } catch (learnErr) {
      logger.warn({ err: learnErr, provider: providerId }, 'Failed to learn limit from error');
    }
    try {
      await rls.recordUsage(providerId, modelId, 0);
    } catch (usageErr) {
      logger.warn({ err: usageErr, provider: providerId }, 'Failed to record rate limit usage');
    }
  }
  // On 402 (Payment Required), apply 24h cooldown â€” model needs credit to work
  if (rls && isPaymentRequiredError(error)) {
    rls.setPaymentRequiredCooldown(providerId, modelId);
    logger.warn(
      { provider: providerId, modelId: modelId },
      'Payment required (402) on fallback â€” applying 24h cooldown'
    );
  }
  // On 403 (Forbidden), apply 24h cooldown â€” model is not accessible
  if (rls && isForbiddenError(error) && !isInsufficientQuotaError(error)) {
    rls.setModelForbiddenCooldown(providerId, modelId);
    logger.warn(
      { provider: providerId, modelId: modelId },
      'Model forbidden (403) on fallback â€” applying 24h cooldown'
    );
  }
  // On 529/530 (Provider Overloaded), apply 5-minute cooldown
  if (rls && isProviderOverloadedError(error)) {
    rls.setCooldown(providerId, modelId, 5 * 60_000);
    logger.warn(
      { provider: providerId, statusCode: error instanceof ProviderError ? error.statusCode : 'unknown' },
      'Provider overloaded â€” applying 5-minute cooldown'
    );
  }
}

/**
 * Whether a provider/model is currently on an error cooldown (404/410, bad
 * auth, overload). Exported so callers that build chain-less plans â€” notably
 * the sticky-session fast path â€” can avoid re-calling a model already known
 * to be dead, which would otherwise fail with no fallback available.
 */
export function isModelOnErrorCooldown(providerId: string, modelId: string): boolean {
  const providerEntry = providerErrorCache.get(providerId);
  if (providerEntry) {
    if (Date.now() > providerEntry.expiresAt) {
      providerErrorCache.delete(providerId);
    } else {
      return true;
    }
  }

  const key = `${providerId}:${modelId}`;
  const entry = modelErrorCache.get(key);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    modelErrorCache.delete(key);
    return false;
  }
  return true;
}

async function executeAndValidate(
  executor: AdapterExecutor,
  providerId: string,
  modelId: string,
  request: UnifiedRequest,
): Promise<UnifiedResponse> {
  request.signal?.throwIfAborted();
  let response: UnifiedResponse;
  try {
    response = await executor.execute(providerId, modelId, request);
  } catch (error) {
    if (isInferenceSettlementError(error)) throw error;
    request.signal?.throwIfAborted();
    throw error;
  }
  try {
    assertValidOutput(request, response);
  } catch {
    // Deliberately discard provider output details; this is an upstream fault,
    // eligible for normal bounded fallback recovery.
    throw new ProviderError('Upstream returned invalid output', providerId, 502, true);
  }
  return response;
}

export async function executeWithFallback(
  plan: RoutingPlan,
  request: UnifiedRequest,
  executor: AdapterExecutor,
  options?: FallbackOptions
): Promise<UnifiedResponse> {
  // Caller-supplied contracts are rejected before any provider dispatch.
  validateOutputContract(request.metadata?.outputContract);
  const tried: string[] = [];
  const triedErrors: { provider: string; status?: number; message: string }[] = [];
  const rateLimitResetAt = new Map<string, { providerId: string; modelId: string; resetAt: number }>();

  // Global timeout: bound the entire fallback chain so a string of slow-failing
  // providers can't stall the request past the client's patience. When the
  // timer fires we fail with FallbackDeadlineExceededError (terminal) instead
  // of walking every dead candidate sequentially.
  // Use the router's request budget rather than an unrelated 12-second
  // default; callers may still set a tighter explicit fallback deadline.
  const globalTimeoutMs = options?.globalTimeoutMs ?? Math.min(plan.timeoutMs ?? 12_000, 30_000);
  const globalDeadline = options?.deadlineAt ?? (globalTimeoutMs > 0 ? Date.now() + globalTimeoutMs : 0);
  const ownsTransport = request.signal !== undefined;
  const transportAbort = new AbortController();
  if (request.signal) request = { ...request, signal: AbortSignal.any([request.signal, transportAbort.signal]) };
  const freeOnly = options?.freeOnly || request.metadata?.costFilter === 'free' ||
    request.metadata?.freeTierStrategy === 'free_only' ||
    getMetaModel(request.model ?? '')?.costFilter === 'free';

  async function withinDeadline<T>(
    operation: () => Promise<T>,
    awaitCleanup = false,
    signal = request.signal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const remainingMs = globalDeadline ? globalDeadline - Date.now() : 0;
    if (globalDeadline && remainingMs <= 0) {
      const error = new FallbackDeadlineExceededError(tried, globalTimeoutMs);
      if (ownsTransport) transportAbort.abort(error);
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const pending = operation();
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          if (globalDeadline) timer = setTimeout(() => {
            const error = new FallbackDeadlineExceededError(tried, globalTimeoutMs);
            if (ownsTransport) transportAbort.abort(error);
            reject(error);
          }, remainingMs);
          onAbort = () => reject(signal?.reason);
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (error) {
      // Only dispatched work owns cleanup. Quota/admission and owned delays
      // must not retain admission behind an uncooperative, unstarted promise.
      // Signal-less legacy executors retain their wait-only deadline API.
      if (ownsTransport && awaitCleanup && signal?.aborted) await pending.catch(() => {});
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  // Pool health check: if the vast majority of candidates are on cooldown,
  // fail fast instead of probing them one by one. This turns a 30s sequential
  // walk into a 1-2s fast-fail when the pool is genuinely unhealthy.
  const totalChainLength = 1 + plan.chain.length; // primary + fallbacks
  const deadChainMembers = plan.chain.filter(step =>
    isModelOnErrorCooldown(step.provider.providerId, step.provider.modelId)
  ).length;
  const primaryDead = isModelOnErrorCooldown(plan.primary.providerId, plan.primary.modelId) ? 1 : 0;
  const deadRatio = totalChainLength > 0 ? (primaryDead + deadChainMembers) / totalChainLength : 0;
  if (primaryDead + deadChainMembers === totalChainLength && totalChainLength >= 2) {
    logger.warn(
      { requestId: options?.requestId, deadRatio, totalChainLength },
      'Pool unhealthy: all candidates on cooldown â€” failing fast'
    );
    const readyAt = Math.min(...[plan.primary, ...plan.chain.map(s => s.provider)].map(p =>
      Math.max(providerErrorCache.get(p.providerId)?.expiresAt ?? 0,
        modelErrorCache.get(`${p.providerId}:${p.modelId}`)?.expiresAt ?? 0)));
    throw new ProviderUnavailableError(
      [plan.primary.providerId, ...plan.chain.map(s => s.provider.providerId)],
      Math.max(1, Math.ceil((readyAt - Date.now()) / 1000))
    );
  }

  // Diagnostics dedupe by provider; independent reset windows do not.
  function recordTriedError(providerId: string, modelId: string, error: unknown): void {
    if (isRateLimitError(error)) {
      const key = JSON.stringify([providerId, modelId]);
      rateLimitResetAt.set(key, { providerId, modelId, resetAt: Math.max(
        rateLimitResetAt.get(key)?.resetAt ?? 0,
        Date.now() + (extractRetryAfterMs(error) ?? 5000),
      ) });
    }
    if (triedErrors.some((e) => e.provider === providerId)) return;
    if (error instanceof ProviderError) {
      triedErrors.push({ provider: providerId, status: error.statusCode, message: error.message });
    } else if (error instanceof Error) {
      triedErrors.push({ provider: providerId, message: error.message });
    } else {
      triedErrors.push({ provider: providerId, message: String(error) });
    }
  }
  const rls = options?.rateLimitService;
  function recordProviderFailure(providerId: string, error: unknown): void {
    const failure = getCredentialPoolFailure(error);
    // Partial credential rejection is not evidence against the whole provider.
    // Non-credential failures still count, even if they carry pool metadata.
    if (failure && !failure.allKeysAttempted && error instanceof ProviderError &&
        [401, 402, 403, 404, 429].includes(error.statusCode ?? 0)) return;
    try { options?.onFailure?.(providerId); } catch (cbErr) { logger.warn({ err: cbErr }, 'onFailure callback error'); }
  }
  const qs = options?.quotaService;
  const tenantId = options?.tenantId;
  let anyNonRateLimitError = false;
  let primaryErrorRaw: unknown = null;
  const requestId = options?.requestId || crypto.randomUUID();

  // Canonical inference accounting (begin/settle inside the accounted executor)
  // owns the tenant debit for LLM dispatches. The legacy `recordUsage(..., 0)` +
  // `recordProviderBudgetUsage` below would debit the SAME tokens a second time.
  // Unwrapped executors (legacy direct-executor unit tests, fake quota classes)
  // and non-LLM modalities keep the legacy bookkeeping unchanged.
  const tenantUsageAccounted = isAccountedExecutor(executor) && isLLMRequest(request);
  // A lease that was settled (or refused) AFTER a dispatch already produced a
  // result must abort the whole chain: re-dispatching would burn a second
  // generation and mis-blame a healthy provider.
  let settlementFailure: unknown = null;
  function trackSettlement(error: unknown): boolean {
    if (!isInferenceSettlementError(error)) return false;
    if (settlementFailure === null) settlementFailure = error;
    return true;
  }

  // Helper: acquire concurrency slot for a provider, release on completion via finally
  async function withConcurrencySlot<T>(
    providerId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const slotId = `${providerId}:${requestId}`;
    if (rls) {
      rls.acquireConcurrencySlot(providerId, slotId);
    }
    try {
      return await fn();
    } finally {
      if (rls) {
        rls.releaseConcurrencySlot(providerId, slotId);
      }
    }
  }

  // Try primary
  try {
    const hasReadyFallback = plan.chain.some(step =>
      !isModelOnErrorCooldown(step.provider.providerId, step.provider.modelId)
    );
    if (hasReadyFallback && isModelOnErrorCooldown(plan.primary.providerId, plan.primary.modelId)) {
      logger.info({ provider: plan.primary.providerId, model: plan.primary.modelId }, 'Skipping primary model on error cooldown');
      throw new LocalAdmissionError('on cooldown');
    }
    // Check rate limit before executing
    if (rls) {
      const limitCheck = rls.checkLimit(plan.primary.providerId, plan.primary.modelId, 0);
      if (!limitCheck.allowed) {
        logger.info({ provider: plan.primary.providerId, retryAfterMs: limitCheck.retryAfterMs }, 'Primary provider rate-limited, skipping');
        tried.push(plan.primary.providerId);
        throw new LocalAdmissionError(`Rate limited: ${limitCheck.reason}`);
      }
    }

    // Check quota before executing
    if (qs && tenantId) {
      try {
        await withinDeadline(() => qs.checkQuota(tenantId, plan.primary.providerId, 0, 0));
      } catch (error) {
        if (isTerminalRoutingError(error) || error instanceof ProviderUnavailableError) throw error;
        throw new LocalAdmissionError(error instanceof Error ? error.message : String(error));
      }
    }
    request.signal?.throwIfAborted();
    tried.push(plan.primary.providerId);
    // Some upstreams intermittently reject a request they will accept on the
    // very next attempt. Measured on this deployment: the SAME google model,
    // the same trivial prompt, six serial attempts -> FAIL/OK/OK/OK/FAIL/FAIL,
    // alternating between HTTP 400 "Invalid request parameters" and "HTTP 200
    // with empty content". Both look like hard, request-shaped errors, so the
    // model was cooled down and the caller got a 502 for a model that works.
    // One immediate in-place retry converts that class of flake into a success
    // without consuming a cross-provider fallback slot.
    const response = await withinDeadline(() => withConcurrencySlot(plan.primary.providerId, async () => {
      try {
        return await executeAndValidate(executor, plan.primary.providerId, plan.primary.modelId, request);
      } catch (err) {
        if (!isAmbiguousTransientError(err, request.response_format?.type === 'json_object')) throw err;
        logger.warn(
          { provider: plan.primary.providerId, modelId: plan.primary.modelId, err },
          'Primary provider returned an ambiguous transient failure â€” retrying the same model once'
        );
        return await executeAndValidate(executor, plan.primary.providerId, plan.primary.modelId, request);
      }
    }), true);
    // Record circuit breaker success (wrapped in try/catch)
    try { options?.onSuccess?.(plan.primary.providerId); } catch (cbErr) { logger.warn({ err: cbErr }, 'onSuccess callback error'); }
    // Usage failures are nonfatal, but a hung usage backend must respect the request deadline.
    try {
      await withinDeadline(async () => {
        if (rls) await rls.recordUsage(plan.primary.providerId, plan.primary.modelId, response.usage?.total_tokens || 0);
        if (qs && tenantId && !tenantUsageAccounted) {
          const tokens = response.usage?.total_tokens || 0;
          await qs.recordUsage(tenantId, plan.primary.providerId, tokens, 0);
          await qs.recordProviderBudgetUsage(tenantId, plan.primary.providerId, tokens);
        }
      });
    } catch (usageErr) {
      if (globalDeadline && Date.now() >= globalDeadline) throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
      logger.warn({ err: usageErr, provider: plan.primary.providerId, requestId: options?.requestId }, 'Failed to record usage for primary provider');
    }
    return response;
  } catch (error) {
    // Post-dispatch settlement failure: the result already exists upstream.
    // Never fail over to another provider, never penalise this one.
    if (trackSettlement(error)) throw error;
    if (isTerminalRoutingError(error)) throw error;
    if (globalDeadline && Date.now() >= globalDeadline) {
      throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
    }
    primaryErrorRaw = error;
    if (error instanceof LocalAdmissionError || isInferenceAdmissionError(error)) {
      logger.info(
        { provider: plan.primary.providerId, reason: error instanceof Error ? error.message : String(error) },
        'Primary provider admission rejected, skipping',
      );
    } else {
    recordTriedError(plan.primary.providerId, plan.primary.modelId, error);
    // Record circuit breaker failure (wrapped in try/catch to prevent callback errors from breaking fallback chain)
    recordProviderFailure(plan.primary.providerId, error);
    if (!isRateLimitError(error)) {
      anyNonRateLimitError = true;
    }
    if (isQuotaError(error)) {
      logger.warn({ provider: plan.primary.providerId, requestId: options?.requestId }, 'Primary provider quota exhausted');
    } else {
      logger.warn({ err: error, provider: plan.primary.providerId, requestId: options?.requestId }, 'Primary provider failed');
    }
    await withinDeadline(() => applyFailurePenalties(rls, plan.primary.providerId, plan.primary.modelId, error));
    }
  }

  // Same-provider key retry: if primary failed with rate limit, try next key on same provider
  if (isRateLimitError(primaryErrorRaw) && options?.keyRotationService) {
    const nextKey = options.keyRotationService.getNextKey(plan.primary.providerId, plan.primary.modelId);
    if (nextKey) {
      try {
        logger.info({ provider: plan.primary.providerId }, 'Trying next key on same provider');
        const response = await withinDeadline(() => withConcurrencySlot(plan.primary.providerId, () =>
                  executeAndValidate(executor, plan.primary.providerId, plan.primary.modelId, request)
                ), true);
        try { options?.onSuccess?.(plan.primary.providerId); } catch (cbErr) { logger.warn({ err: cbErr }, 'onSuccess callback error'); }
        try {
          await withinDeadline(async () => {
          if (rls) {
            const tokens = response.usage?.total_tokens || 0;
            await rls.recordUsage(plan.primary.providerId, plan.primary.modelId, tokens);
          }
          if (qs && tenantId && !tenantUsageAccounted) {
            const tokens = response.usage?.total_tokens || 0;
            await qs.recordUsage(tenantId, plan.primary.providerId, tokens, 0);
            // The retry succeeded on a DIFFERENT key than the primary attempt â€”
            // record it against that key's own free-tier bucket, because
            // provider free tiers are granted per credential and a shared pool
            // would both over-restrict (capped at one key's budget) and mask
            // an exhausted key. keyRotationService.hashKey() gives the same
            // stable per-key identifier used for quota lookups.
            await qs.recordProviderBudgetUsage(
              tenantId,
              plan.primary.providerId,
              tokens,
              options.keyRotationService!.hashKey(nextKey)
            );
          }
          });
        } catch (usageErr) {
          if (globalDeadline && Date.now() >= globalDeadline) throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
          logger.warn({ err: usageErr, provider: plan.primary.providerId }, 'Failed to record usage for key retry');
        }
        return response;
      } catch (keyRetryError) {
        if (isTerminalRoutingError(keyRetryError)) throw keyRetryError;
        if (trackSettlement(keyRetryError)) throw keyRetryError;
        if (globalDeadline && Date.now() >= globalDeadline) throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
        logger.warn({ err: keyRetryError, provider: plan.primary.providerId }, 'Key retry also failed, falling through to cross-provider fallback');
        recordTriedError(plan.primary.providerId, plan.primary.modelId, keyRetryError);
        // The rotated key hit a limit too â€” learn from it like any other 429.
        if (rls && isRateLimitError(keyRetryError)) {
          try {
            rls.learnLimitFromError?.(plan.primary.providerId, plan.primary.modelId, keyRetryError instanceof Error ? keyRetryError : { message: String(keyRetryError) });
          } catch (learnErr) {
            logger.warn({ err: learnErr, provider: plan.primary.providerId }, 'Failed to learn limit from key retry error');
          }
        }
        recordProviderFailure(plan.primary.providerId, keyRetryError);
      }
    }
  }

  // Classify the primary error for smart fallback selection
  const errorCategory = classifyError(primaryErrorRaw);
  // Extract Retry-After from the primary error to honor provider's cooldown
  const retryAfterMs = extractRetryAfterMs(primaryErrorRaw);
  // Track model-level errors so we skip them on subsequent attempts.
  // Previously only model_not_found / auth_error were tracked; a provider
  // returning a generic transient error (5xx, timeout, connection reset â€” e.g.
  // a temporarily dead candidate like gemini-2.5-flash) was retried on EVERY
  // turn, burning a fallback slot and surfacing "All providers failed" even
  // when healthy candidates existed. Now we also track provider_overloaded and
  // generic 'error' with a short cooldown (default 5m) so the meta-router
  // self-heals by skipping the dead candidate instead of re-hitting it.
  // `rate_limit` (429) is tracked too: a 429'd model was previously left fully
  // selectable, so the pre-selection filter kept re-picking it until its own
  // rate-limit penalty decayed. Note 429 is model-scoped, NOT provider-wide â€”
  // another model on the same provider may still answer.
  if (!(primaryErrorRaw instanceof LocalAdmissionError) && !isInferenceAdmissionError(primaryErrorRaw) &&
      (errorCategory === 'model_not_found' || errorCategory === 'auth_error' ||
      errorCategory === 'provider_overloaded' || errorCategory === 'error' ||
      errorCategory === 'rate_limit' || errorCategory === 'insufficient_quota')) {
    trackModelError(plan.primary.providerId, plan.primary.modelId, errorCategory, retryAfterMs, primaryErrorRaw);
  }

  // Try configured fallbacks first (from config.yaml), then built-in chain
  const configuredSteps = options?.configuredFallbacks || [];
  // The router's plan is drawn from its free-verified candidate pool. An
  // operator-configured fallback is not; allow it only if the same binding is
  // independently present in that verified plan.
  const allowedBindings = new Set([plan.primary, ...plan.chain.map(s => s.provider)]
    .map(p => `${p.providerId}\u0000${p.modelId}`));
  const allFallbackSteps = [
    // Configured fallbacks filtered by error category
    ...configuredSteps
      .filter(f => (f.trigger === errorCategory || f.trigger === 'error') &&
        (!freeOnly || allowedBindings.has(`${f.providerId}\u0000${f.modelId}`)))
      .map(f => ({
        provider: { providerId: f.providerId, modelId: f.modelId, adapterType: '', score: 0 },
        trigger: f.trigger as any,
        waitMs: f.waitMs || 0,
      })),
    // Built-in fallback chain
    ...plan.chain,
  ];

  // Deduplicate by providerId:modelId
  const seen = new Set<string>();
  const deduplicated = allFallbackSteps.filter(step => {
    const key = `${step.provider.providerId}:${step.provider.modelId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Parallel probe: race the first N immediate (waitMs=0) fallbacks concurrently.
  // Cuts fallback latency from ~Nx to ~1x when the leading candidates are dead.
  // On failure, errors are tracked so the main loop skips them.
  // Raised 2 â†’ 3 to match the wider chain (see buildFallbackChain maxFallbacks):
  // with one upstream dominating the top scores, racing only 2 meant both probes
  // routinely hit the SAME dead provider.
  const immediateSteps = deduplicated.filter(s => !s.waitMs || s.waitMs === 0).slice(0, 3);
  if (immediateSteps.length > 1) {
    let terminalFailure: unknown = null;
    let probesClosed = false;
    const probeAborts = immediateSteps.map(() => new AbortController());
    const started: Promise<UnifiedResponse>[] = [];
    let rejectTerminal!: (error: unknown) => void;
    const terminal = new Promise<never>((_, reject) => { rejectTerminal = reject; });
    const probePromises = immediateSteps.map((step, i) =>
      (async (): Promise<{ step: typeof immediateSteps[0]; response: UnifiedResponse }> => {
        // Keep metadata identity; a losing abort must not poison the winner.
        const probeRequest = ownsTransport
          ? { ...request, signal: AbortSignal.any([request.signal!, probeAborts[i].signal]) }
          : request;
        if (isModelOnErrorCooldown(step.provider.providerId, step.provider.modelId)) {
          throw new LocalAdmissionError('on cooldown');
        }
        if (rls) {
          const limitCheck = rls.checkLimit(step.provider.providerId, step.provider.modelId, 0);
          if (!limitCheck.allowed) throw new LocalAdmissionError('rate-limited');
        }
        if (qs && tenantId) {
          try {
            await withinDeadline(() => qs.checkQuota(tenantId, step.provider.providerId, 0, 0), false, probeRequest.signal);
          } catch (error) {
            if (isTerminalRoutingError(error) || error instanceof ProviderUnavailableError) throw error;
            throw new LocalAdmissionError(error instanceof Error ? error.message : String(error));
          }
        }
        if (terminalFailure !== null) throw terminalFailure;
        if (probesClosed) throw new LocalAdmissionError('parallel probe ended');
        probeRequest.signal?.throwIfAborted();
        tried.push(step.provider.providerId);
        // Race each probe against the global deadline so a slow provider
        // can't hold back the entire chain past the timeout.
        const response = await withinDeadline(() => {
          const pending = withConcurrencySlot(step.provider.providerId, () =>
            executeAndValidate(executor, step.provider.providerId, step.provider.modelId, probeRequest));
          started.push(pending);
          return pending;
        }, true, probeRequest.signal);
        return { step, response };
      })()
    );

    let winner: { step: typeof immediateSteps[0]; response: UnifiedResponse } | null = null;
    try {
      // Return the first success rather than waiting for every probe to settle.
      winner = await Promise.race([terminal, Promise.any(probePromises.map((probe, i) => probe.catch(async error => {
        const step = immediateSteps[i];
        if (probesClosed && error === probeAborts[i].signal.reason) throw error;
        if (isTerminalRoutingError(error)) {
          terminalFailure ??= error;
          rejectTerminal(terminalFailure);
          throw error;
        }
        if (error instanceof LocalAdmissionError) throw error;
        // A settled lease (or a refused reservation) is not a provider fault:
        // no penalty, no cooldown, no mis-attributed root cause.
        if (trackSettlement(error)) throw error;
        if (isInferenceAdmissionError(error)) throw error;
        const category = classifyError(error);
        // Apply the same penalty/cooldown bookkeeping as the sequential loop:
        // a probed step that loses the race to a sibling must still be demoted
        // (429 penalty + escalating cooldown, 402/403/529 cooldowns) â€” otherwise
        // it is re-selected hot on the next request.
        await withinDeadline(() => applyFailurePenalties(rls, step.provider.providerId, step.provider.modelId, error));
        if (category !== 'context_window' && category !== 'provider_constraint') {
          trackModelError(step.provider.providerId, step.provider.modelId, category, extractRetryAfterMs(error), error);
        }
        recordTriedError(step.provider.providerId, step.provider.modelId, error);
        throw error;
      })))]);
    } catch {
      if (terminalFailure !== null) throw terminalFailure;
      // Every probe rejected: a post-dispatch settlement failure aborts the
      // chain outright instead of re-dispatching the same provider below.
      if (settlementFailure !== null) throw settlementFailure;
      if (globalDeadline && Date.now() >= globalDeadline) {
        throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
      }
    } finally {
      probesClosed = true;
      if (ownsTransport) {
        for (const [i, abort] of probeAborts.entries()) {
          if (immediateSteps[i] !== winner?.step) abort.abort(new DOMException('Parallel probe ended', 'AbortError'));
        }
        // Join started transports, never an uncooperative undispatched quota.
        // Slots remain held until each executor finally has actually finished.
        const outcomes = await Promise.allSettled(started);
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') trackSettlement(outcome.reason);
        }
      }
    }

    if (winner) {
      if (terminalFailure !== null) throw terminalFailure;
      if (settlementFailure !== null) throw settlementFailure;
      try { options?.onSuccess?.(winner.step.provider.providerId); } catch (cbErr) { logger.warn({ err: cbErr }, 'onSuccess callback error'); }
      try {
        await withinDeadline(async () => {
          if (rls) await rls.recordUsage(winner.step.provider.providerId, winner.step.provider.modelId, winner.response.usage?.total_tokens || 0);
          if (qs && tenantId && !tenantUsageAccounted) {
            const tokens = winner.response.usage?.total_tokens || 0;
            await qs.recordUsage(tenantId, winner.step.provider.providerId, tokens, 0);
            await qs.recordProviderBudgetUsage(tenantId, winner.step.provider.providerId, tokens);
          }
        });
      } catch (usageErr) {
        if (globalDeadline && Date.now() >= globalDeadline) throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
        logger.warn({ err: usageErr, provider: winner.step.provider.providerId }, 'Failed to record usage for parallel fallback');
      }
      winner.response.fallback = {
        fromProviderId: plan.primary.providerId,
        fromModelId: plan.primary.modelId,
        attempts: tried.length,
        reason: errorCategory,
        errors: [...triedErrors],
      };
      return winner.response;
    }
  }

  for (const step of deduplicated) {
    try {
      // Skip models on error cooldown (deprecated, auth errors, etc.)
      if (isModelOnErrorCooldown(step.provider.providerId, step.provider.modelId)) {
        logger.info({ provider: step.provider.providerId, model: step.provider.modelId }, 'Skipping model on error cooldown');
        continue;
      }

      // Global timeout check: if the deadline has passed, fail fast instead
      // of trying another slow provider. This bounds the total fallback chain
      // latency so the client gets a timely error (or a timely success from
      // the parallel probe above) instead of a 30s+ sequential walk.
      if (globalDeadline > 0 && Date.now() >= globalDeadline) {
        logger.warn(
          { requestId: options?.requestId, globalTimeoutMs, tried },
          'Global fallback timeout reached â€” failing fast'
        );
        throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
      }

      // Re-check rate limit before executing fallback
      if (rls) {
        const limitCheck = rls.checkLimit(step.provider.providerId, step.provider.modelId, 0);
        if (!limitCheck.allowed) {
          logger.info({ provider: step.provider.providerId, retryAfterMs: limitCheck.retryAfterMs }, 'Fallback provider rate-limited, skipping');
          continue;
        }
      }

      // Retry-After belongs to the failed primary provider, not a different
      // provider's independent quota window. Preserve explicit step waits.
      const stepWaitMs = step.waitMs ?? 0;
      const waitMs = retryAfterMs && step.provider.providerId === plan.primary.providerId
        ? Math.max(stepWaitMs, retryAfterMs)
        : stepWaitMs;
      if (waitMs > 0) {
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await withinDeadline(() => new Promise<void>(resolve => { waitTimer = setTimeout(resolve, waitMs); }));
        } finally { if (waitTimer !== undefined) clearTimeout(waitTimer); }
      }

      // Check quota before executing fallback
      if (qs && tenantId) {
        try {
          await withinDeadline(() => qs.checkQuota(tenantId, step.provider.providerId, 0, 0));
        } catch (error) {
          if (isTerminalRoutingError(error) || error instanceof ProviderUnavailableError) throw error;
          logger.info({ provider: step.provider.providerId, err: error }, 'Fallback provider quota admission rejected, skipping');
          continue;
        }
      }
      request.signal?.throwIfAborted();
      tried.push(step.provider.providerId);
      const response = await withinDeadline(() => withConcurrencySlot(step.provider.providerId, () =>
              executeAndValidate(executor, step.provider.providerId, step.provider.modelId, request)
            ), true);
      // Record circuit breaker success (wrapped in try/catch)
      try { options?.onSuccess?.(step.provider.providerId); } catch (cbErr) { logger.warn({ err: cbErr }, 'onSuccess callback error'); }
      // Usage failures are nonfatal, but a hung usage backend must respect the deadline.
      try {
        await withinDeadline(async () => {
          if (rls) await rls.recordUsage(step.provider.providerId, step.provider.modelId, response.usage?.total_tokens || 0);
          if (qs && tenantId && !tenantUsageAccounted) {
            const tokens = response.usage?.total_tokens || 0;
            await qs.recordUsage(tenantId, step.provider.providerId, tokens, 0);
            await qs.recordProviderBudgetUsage(tenantId, step.provider.providerId, tokens);
          }
        });
      } catch (usageErr) {
        if (globalDeadline && Date.now() >= globalDeadline) throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
        logger.warn({ err: usageErr, provider: step.provider.providerId, requestId: options?.requestId }, 'Failed to record usage for fallback provider');
      }
      logger.info(
        { provider: step.provider.providerId, modelId: step.provider.modelId, errorCategory, trigger: step.trigger },
        'Fallback succeeded'
      );
      // Tell the caller this was not the model they were first routed to.
      // Without it the switch is invisible: a different model answers, with
      // different latency and cost, and nothing in the response says so.
      response.fallback = {
        fromProviderId: plan.primary.providerId,
        fromModelId: plan.primary.modelId,
        attempts: tried.length,
        reason: errorCategory,
        errors: [...triedErrors],
      };
      return response;
    } catch (error) {
      // A lease settled (or refused) after dispatch is not a provider failure:
      // abort the chain rather than re-dispatching a model that already answered,
      // and never book a penalty/cooldown against it.
      if (trackSettlement(error)) {
        throw error;
      }
      if (isInferenceAdmissionError(error)) {
        logger.info(
          { provider: step.provider.providerId, reason: error instanceof Error ? error.message : String(error) },
          'Fallback reservation rejected, skipping candidate',
        );
        continue;
      }
      // If this is a global timeout, re-throw immediately â€” do NOT continue
      // to the next provider. The timeout means we've exhausted our latency
      // budget and the client needs a timely error, not more attempts.
      if (isTerminalRoutingError(error) || error instanceof ProviderUnavailableError) {
        throw error;
      }
      // Record circuit breaker failure (wrapped in try/catch)
      recordProviderFailure(step.provider.providerId, error);
      recordTriedError(step.provider.providerId, step.provider.modelId, error);
      if (!isRateLimitError(error)) {
        anyNonRateLimitError = true;
      }
      if (isQuotaError(error)) {
        logger.warn({ provider: step.provider.providerId, requestId: options?.requestId }, 'Fallback provider quota exhausted');
      } else {
        logger.warn(
          { err: error, provider: step.provider.providerId, requestId: options?.requestId },
          'Fallback provider failed'
        );
      }
      // On 429/402/403/529, apply the shared penalty + cooldown bookkeeping
      // (429 â†’ penalty + escalating cooldown + usage, 402 â†’ 24h payment
      // cooldown, 403 â†’ 24h forbidden cooldown, 529/530 â†’ 5m overload cooldown).
      await withinDeadline(() => applyFailurePenalties(rls, step.provider.providerId, step.provider.modelId, error));
      // Track model-level errors so we skip them on subsequent attempts.
      // Mirror the primary-provider handling: also track provider_overloaded
      // and generic transient 'error' (not just model_not_found / auth_error)
      // so a dead candidate is skipped instead of retried every turn.
      // `rate_limit` joins the tracked set for the same reason as the primary
      // path â€” a 429'd fallback model should sit out the cooldown window.
      const fallbackErrorCategory = classifyError(error);
      if (fallbackErrorCategory === 'model_not_found' || fallbackErrorCategory === 'auth_error' ||
          fallbackErrorCategory === 'provider_overloaded' || fallbackErrorCategory === 'error' ||
          fallbackErrorCategory === 'rate_limit' || fallbackErrorCategory === 'insufficient_quota') {
        trackModelError(step.provider.providerId, step.provider.modelId, fallbackErrorCategory, extractRetryAfterMs(error), error);
      }
    }
  }

  // Graceful degradation: before failing entirely, try a last-resort model
  // that trades quality for availability. This keeps the request alive when
  // the pool is temporarily unhealthy â€” better a degraded answer than a 503.
  // Only triggers when we haven't already tried the degraded model.
  // The configured degraded target bypasses the candidate pool, so it cannot
  // be verified against free-only pricing or capability requirements here.
  const degradedModel = freeOnly ? undefined : process.env.DMRX_DEGRADED_MODEL;
  if (degradedModel && !tried.some(id => id.includes('degraded'))) {
    try {
      const [degradedProviderId, degradedModelId] = degradedModel.includes('/')
        ? degradedModel.split('/')
        : ['openrouter-free', degradedModel];
      logger.warn(
        { requestId: options?.requestId, degradedModel, degradedProviderId, degradedModelId },
        'All providers failed â€” attempting graceful degradation'
      );
      const response = await withinDeadline(() => executeAndValidate(executor, degradedProviderId, degradedModelId, request), true);
      response.fallback = {
        fromProviderId: plan.primary.providerId,
        fromModelId: plan.primary.modelId,
        attempts: tried.length,
        reason: 'graceful_degradation',
        errors: [...triedErrors, { provider: 'all', message: 'All primary and fallback providers failed; degraded model used' }],
      };
      return response;
    } catch (degradedErr) {
      if (isTerminalRoutingError(degradedErr)) throw degradedErr;
      if (trackSettlement(degradedErr)) throw degradedErr;
      if (globalDeadline && Date.now() >= globalDeadline) throw new FallbackDeadlineExceededError(tried, globalTimeoutMs);
      logger.warn({ requestId: options?.requestId, err: degradedErr }, 'Graceful degradation also failed');
    }
  }

  if (!anyNonRateLimitError && tried.length > 0) {
    // A model's own reset cannot override a known shared provider cooldown.
    // No credential identity participates in this eligibility calculation.
    const readyAt = rateLimitResetAt.size ? Math.min(...[...rateLimitResetAt.values()].map(binding =>
      Math.max(binding.resetAt, providerErrorCache.get(binding.providerId)?.expiresAt ?? 0))) : Date.now() + 5000;
    throw new ProviderUnavailableError(tried, Math.max(1, Math.ceil((readyAt - Date.now()) / 1000)));
  }
  throw new AllProvidersFailedError(tried, triedErrors);
}

/**
 * Request hedging: fire the top alternate IN PARALLEL once the primary runs
 * past a latency threshold, and take whichever answers first.
 *
 * Scope guards (each one exists because hedging burns real tokens):
 * - Non-streaming LLM requests only. Streaming responses can't be raced
 *   cleanly and diffusion/video/music jobs are too expensive to duplicate.
 * - The hedge target must be a DIFFERENT provider than the primary â€” racing
 *   the same pool against itself doubles key/quota burn for little gain.
 *   (The chain's same-model-first ordering still applies; we just skip any
 *   same-provider entries.)
 * - Global credit bucket caps how many hedges can fire per minute (default 6)
 *   so a slow upstream period can't fan every request into two calls.
 *
 * The threshold is a fixed delay rather than a measured p95: candidates carry
 * `latencyPercentiles` in the type system but nothing populates them today,
 * and hedging off an invented number would be worse than a blunt constant.
 * Tune with DMRX_HEDGE_DELAY_MS (0 disables), cap with DMRX_HEDGE_MAX_PER_MIN.
 *
 * When the hedge loses the race its result is discarded (the call completes
 * upstream regardless â€” that waste is inherent to hedging and why the credit
 * bucket exists); when it wins, the abandoned primary attempt is left to finish
 * unobserved and the winner is tagged with `fallback.reason = 'hedge'` so the
 * switch stays visible to callers.
 */

/** Reset hedge bookkeeping. Exported for testing only. */
export function resetHedgeState(): void {
  hedgeWindowStart = 0;
  hedgeCount = 0;
}

let hedgeWindowStart = 0;
let hedgeCount = 0;

function tryAcquireHedgeCredit(maxPerMin: number): boolean {
  const now = Date.now();
  if (now - hedgeWindowStart >= 60_000) {
    hedgeWindowStart = now;
    hedgeCount = 0;
  }
  if (hedgeCount >= maxPerMin) return false;
  hedgeCount += 1;
  return true;
}

interface HedgeConfig {
  enabled: boolean;
  delayMs: number;
  maxPerMinute: number;
}

function getHedgeConfig(): HedgeConfig {
  const delayMs = Number.parseInt(process.env.DMRX_HEDGE_DELAY_MS ?? '', 10);
  const maxPerMinute = Number.parseInt(process.env.DMRX_HEDGE_MAX_PER_MIN ?? '', 10);
  return {
    // DMRX_HEDGE_DELAY_MS=0 disables hedging entirely.
    enabled: Number.isNaN(delayMs) ? true : delayMs > 0,
    delayMs: Number.isNaN(delayMs) ? 5000 : delayMs,
    maxPerMinute: Number.isNaN(maxPerMinute) ? 6 : Math.max(1, maxPerMinute),
  };
}

function selectHedgeStep(
  plan: RoutingPlan,
  rls: RateLimitService | undefined,
): { providerId: string; modelId: string } | null {
  for (const step of plan.chain) {
    if (step.provider.providerId === plan.primary.providerId) continue;
    if (step.waitMs && step.waitMs > 0) continue;
    if (isModelOnErrorCooldown(step.provider.providerId, step.provider.modelId)) continue;
    if (rls) {
      const check = rls.checkLimit(step.provider.providerId, step.provider.modelId, 0);
      if (!check.allowed) continue;
    }
    return { providerId: step.provider.providerId, modelId: step.provider.modelId };
  }
  return null;
}

export async function executeWithHedging(
  plan: RoutingPlan,
  request: UnifiedRequest,
  executor: AdapterExecutor,
  options?: FallbackOptions
): Promise<UnifiedResponse> {
  validateOutputContract(request.metadata?.outputContract);
  const hedge = getHedgeConfig();
  const ownsTransport = request.signal !== undefined;
  const ownedAbort = new AbortController();
  if (request.signal) request = { ...request, signal: AbortSignal.any([request.signal, ownedAbort.signal]) };
  const rls = options?.rateLimitService;
  // Same canonical-accounting rule as executeWithFallback: the accounted
  // executor already settled this dispatch, so the legacy tenant debit below
  // would be a duplicate.
  const tenantUsageAccounted = isAccountedExecutor(executor) && isLLMRequest(request);
  const budgetMs = options?.globalTimeoutMs ?? Math.min(plan.timeoutMs ?? 12_000, 30_000);
  const deadlineAt = options?.deadlineAt ?? (budgetMs > 0 ? Date.now() + budgetMs : 0);
  const sharedOptions = { ...options, deadlineAt };
  const deadlineError = () => new FallbackDeadlineExceededError([plan.primary.providerId], budgetMs);
  async function bounded<T>(operation: () => Promise<T>, waitForCleanup = true): Promise<T> {
    request.signal?.throwIfAborted();
    if (!deadlineAt) return operation();
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw deadlineError();
    let timer: ReturnType<typeof setTimeout>;
    let onAbort: (() => void) | undefined;
    const pending = operation();
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = deadlineError();
          if (ownsTransport) ownedAbort.abort(error);
          reject(error);
        }, remaining);
        onAbort = () => reject(request.signal?.reason);
        if (request.signal?.aborted) onAbort();
        else request.signal?.addEventListener('abort', onAbort, { once: true });
      })]);
    } catch (error) {
      if (ownsTransport && waitForCleanup && request.signal?.aborted) await pending.catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer!);
      if (onAbort) request.signal?.removeEventListener('abort', onAbort);
    }
  }

  const hedgeable =
    hedge.enabled &&
    !request.stream &&
    (request.modality || 'llm') === 'llm' &&
    plan.chain.length > 0;

  if (!hedgeable) {
    return executeWithFallback(plan, request, executor, sharedOptions);
  }

  const hedgeStep = selectHedgeStep(plan, rls);
  if (!hedgeStep || !tryAcquireHedgeCredit(hedge.maxPerMinute)) {
    return executeWithFallback(plan, request, executor, sharedOptions);
  }

  const requestId = options?.requestId || crypto.randomUUID();
  logger.info(
    { primary: `${plan.primary.providerId}:${plan.primary.modelId}`, hedge: `${hedgeStep.providerId}:${hedgeStep.modelId}`, delayMs: hedge.delayMs },
    'Request hedging armed â€” alternate fires if primary exceeds delay'
  );

  // Primary attempt WITHOUT its chain: if it fails fast (before the hedge even
  // fires) we want the full sequential fallback path, not a race between the
  // chain and a hedge duplicate. Chain-based recovery happens below when the
  // primary attempt itself rejects.
  const primaryOnlyPlan: RoutingPlan = { ...plan, chain: [] };

  type Outcome =
    | { kind: 'primary'; response: UnifiedResponse }
    | { kind: 'primary-failed'; error: unknown }
    | { kind: 'hedge'; response: UnifiedResponse }
    | { kind: 'hedge-failed'; error: unknown; executorEntered: boolean };

  let primarySettled = false;

  const primaryAttempt: Promise<Outcome> = executeWithFallback(
    primaryOnlyPlan,
    request,
    executor,
    sharedOptions,
  ).then(
    (response): Outcome => {
      primarySettled = true;
      return { kind: 'primary', response };
    },
    (error): Outcome => {
      primarySettled = true;
      // Post-dispatch settlement failure must not start the chain over: the
      // provider already produced a result and its lease could not be settled.
      if (isInferenceSettlementError(error)) throw error;
      return { kind: 'primary-failed', error };
    },
  );

  const hedgeAttempt: Promise<Outcome> = (async (): Promise<Outcome> => {
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await bounded(() => Promise.race([
        new Promise<void>(resolve => { hedgeTimer = setTimeout(resolve, hedge.delayMs); }),
        primaryAttempt,
      ]), false);
    } catch (error) { return { kind: 'hedge-failed', error, executorEntered: false }; }
    finally { if (hedgeTimer !== undefined) clearTimeout(hedgeTimer); }
    if (primarySettled) {
      // Primary finished inside the threshold â€” never fire the duplicate.
      return primaryAttempt; // settled outcome; never leave an owned pending task
    }
    logger.info(
      { provider: hedgeStep.providerId, modelId: hedgeStep.modelId },
      'Primary exceeded hedge delay â€” firing alternate'
    );
    let executorEntered = false;
    const slotId = `${hedgeStep.providerId}:${requestId}:hedge`;
    if (rls) rls.acquireConcurrencySlot(hedgeStep.providerId, slotId);
    try {
      if (options?.quotaService && options?.tenantId) {
        // Admission is not dispatched inference. Stop waiting (and free the
        // owned slot/timer) when the primary settles, even if quota never does.
        await bounded(() => Promise.race([
          options.quotaService!.checkQuota(options.tenantId!, hedgeStep.providerId, 0, 0),
          primaryAttempt,
        ]), false);
      }
      // Primary may settle during async quota admission. Recheck immediately
      // before executor entry; late quota release must never dispatch a duplicate.
      if (primarySettled) return primaryAttempt;
      const response = await bounded(() => {
        executorEntered = true;
        return executeAndValidate(executor, hedgeStep.providerId, hedgeStep.modelId, request);
      });
      return { kind: 'hedge', response };
    } catch (error) {
      return { kind: 'hedge-failed', error, executorEntered };
    } finally {
      if (rls) rls.releaseConcurrencySlot(hedgeStep.providerId, slotId);
    }
  })();

  try {
  const winner = await bounded(() => Promise.race([primaryAttempt, hedgeAttempt]));

  if (winner.kind === 'primary') {
    return winner.response;
  }

  if (winner.kind === 'primary-failed') {
    if (isTerminalRoutingError(winner.error)) throw winner.error;
    // Primary died before the hedge fired (or while racing). Full chain takes
    // over from here; the hedge attempt, if in flight, resolves unobserved.
    void hedgeAttempt.catch(() => {});
    return await executeWithFallback(plan, request, executor, sharedOptions);
  }

  if (winner.kind === 'hedge') {
    // Leave the abandoned primary attempt to finish unobserved; never let its
    // rejection surface as an unhandledRejection.
    void primaryAttempt.catch(() => {});
    try { options?.onSuccess?.(hedgeStep.providerId); } catch (cbErr) { logger.warn({ err: cbErr }, 'onSuccess callback error'); }
    try {
      if (rls) {
        const tokens = winner.response.usage?.total_tokens || 0;
        await bounded(async () => { await rls.recordUsage(hedgeStep.providerId, hedgeStep.modelId, tokens); });
      }
      if (options?.quotaService && options?.tenantId && !tenantUsageAccounted) {
        const tokens = winner.response.usage?.total_tokens || 0;
        await bounded(() => options.quotaService!.recordUsage(options.tenantId!, hedgeStep.providerId, tokens, 0));
        await bounded(() => options.quotaService!.recordProviderBudgetUsage(options.tenantId!, hedgeStep.providerId, tokens));
      }
    } catch (usageErr) {
      if (deadlineAt && Date.now() >= deadlineAt) throw deadlineError();
      logger.warn({ err: usageErr, provider: hedgeStep.providerId }, 'Failed to record usage for hedge winner');
    }
    winner.response.fallback = {
      fromProviderId: plan.primary.providerId,
      fromModelId: plan.primary.modelId,
      attempts: 2,
      reason: 'hedge',
      errors: [],
    };
    logger.info(
      { provider: hedgeStep.providerId, modelId: hedgeStep.modelId },
      'Hedge won the race'
    );
    return winner.response;
  }

  // Hedge fired and failed: apply the standard failure bookkeeping so the
  // losing alternate is demoted like any other failed candidate, then let the
  // (already-running) primary outcome decide. A settled-but-unsettleable lease
  // is not a failure of the alternate â€” surface it instead of demoting it.
  if (isTerminalRoutingError(winner.error)) throw winner.error;
  // Tenant admission is not evidence about shared upstream readiness. The
  // canonical wrapper can also refuse admission after executor entry.
  if (winner.executorEntered && !isInferenceAdmissionError(winner.error)) {
    await bounded(() => applyFailurePenalties(rls, hedgeStep.providerId, hedgeStep.modelId, winner.error));
    const category = classifyError(winner.error);
    if (category !== 'context_window' && category !== 'provider_constraint') {
      trackModelError(hedgeStep.providerId, hedgeStep.modelId, category, extractRetryAfterMs(winner.error), winner.error);
    }
  }
  return await bounded(() => primaryAttempt.then((outcome) => {
    if (outcome.kind === 'primary') return outcome.response;
    if (outcome.kind === 'primary-failed' && isTerminalRoutingError(outcome.error)) throw outcome.error;
    // Primary ALSO failed â€” hand the whole thing to the sequential chain.
    return executeWithFallback(plan, request, executor, sharedOptions);
  }));
  } finally {
    if (ownsTransport) {
      // A cancellation/deadline/winner cannot detach an already-started loser.
      // Abort transport, cancel a still-pending hedge timer, then retain the
      // caller's admission lifetime until every owned attempt has cleaned up.
      ownedAbort.abort(new DOMException('Hedged request ended', 'AbortError'));
      await Promise.allSettled([primaryAttempt, hedgeAttempt]);
    }
  }
}

/**
 * Execute a request with cross-binding multi-binding failover support.
 *
 * Tries each binding (primary + fallbacks) in order. For each binding,
 * the standard fallback chain is attempted. When all retries on the
 * current binding are exhausted and crossBindingFailover is enabled,
 * the next binding is tried instead of failing immediately.
 */
export async function executeWithMultiBindingFallback(
  plan: RoutingPlan,
  request: UnifiedRequest,
  executor: AdapterExecutor,
  bindings: ModelBinding | undefined,
  options?: FallbackOptions,
): Promise<UnifiedResponse> {
  // Every binding consumes the same caller-owned budget, including fast failures.
  const budgetMs = options?.globalTimeoutMs ?? Math.min(plan.timeoutMs ?? 12_000, 30_000);
  const deadlineAt = options?.deadlineAt ?? (budgetMs > 0 ? Date.now() + budgetMs : 0);
  const sharedOptions = { ...options, deadlineAt };
  // No multi-binding config â€” delegate to standard fallback
  if (!bindings || !bindings.crossBindingFailover) {
    return executeWithFallback(plan, request, executor, sharedOptions);
  }

  const allBindings = [bindings.primary, ...bindings.fallbacks];
  const triedProviders: string[] = [];

  for (const entry of allBindings) {
    const bindingPlan: RoutingPlan = {
      ...plan,
      primary: {
        ...plan.primary,
        providerId: entry.providerId,
        modelId: entry.modelId,
      },
    };

    try {
      return await executeWithFallback(bindingPlan, request, executor, {
        ...sharedOptions,
        onFailure: (providerId: string) => {
          triedProviders.push(providerId);
          options?.onFailure?.(providerId);
        },
      });
    } catch (error) {
      // A post-dispatch settlement failure is terminal: trying the next binding
      // would dispatch a second generation after one already succeeded.
      if (isTerminalRoutingError(error)) throw error;
      logger.warn(
        { providerId: entry.providerId, modelId: entry.modelId },
        'Binding exhausted, trying next binding',
      );
    }
  }

  logger.error(
    { bindingsTried: triedProviders },
    'All bindings exhausted, no more fallbacks available',
  );
  throw new AllProvidersFailedError(triedProviders);
}
