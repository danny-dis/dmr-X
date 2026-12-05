import type { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import type { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { NodeSDK } from '@opentelemetry/sdk-node';
// ATTR_SERVICE_NAME was added in semantic-conventions 1.27+;
// fall back to the literal string for older versions.
const ATTR_SERVICE_NAME = 'service.name' as const;
import { createLogger } from '@dmr-x/utils';

import {
  requestCount,
  requestLatency,
  ttftLatency,
  tokenUsage,
  costEstimate,
  errorCount,
  setProviderHealthStatus,
  getAllProviderHealth,
  cacheHitCount,
  cacheMissCount,
  cacheLatency,
  routingDecisionCount,
  fallbackCount,
  fallbackSuccessCount,
  rateLimitHitCount,
  incrementInFlight,
  decrementInFlight,
  tenantRequestCount,
  tenantCostTotal,
  keyRequestCount,
  keyCostTotal,
  teamRequestCount,
  teamCostTotal,
  type RequestLabels,
  type ErrorLabels,
  type TokenLabels,
  type CostLabels,
} from './metrics.js';
import { requestLogger, type RequestLogContext } from './request-logger.js';
import { auditLogger } from './audit-logger.js';
import { loggingIntegrations, type LogEvent } from './logging-integrations.js';

const logger = createLogger('telemetry');

// ─── Configuration ──────────────────────────────────────────────────────────

export interface TelemetryConfig {
  /** Service name for resource attribution */
  serviceName?: string;
  /** Prometheus metrics endpoint port (default: 9464) */
  metricsPort?: number;
  /** Prometheus metrics endpoint path (default: /metrics) */
  metricsPath?: string;
  /** OTLP trace collector endpoint (default: http://localhost:4318/v1/traces) */
  otlpEndpoint?: string;
  /** Whether to enable trace export (default: true) */
  enableTracing?: boolean;
  /** Whether to enable Prometheus metrics (default: true) */
  enableMetrics?: boolean;
}

// ─── Telemetry Service ──────────────────────────────────────────────────────

export class TelemetryService {
  private sdk: NodeSDK | null = null;
  private prometheusExporter: PrometheusExporter | null = null;
  private traceExporter: OTLPTraceExporter | null = null;
  private startOperation: Promise<void> | null = null;
  private stopOperation: Promise<void> | null = null;
  private readonly config: Required<TelemetryConfig>;
  private started = false;

  constructor(config: TelemetryConfig = {}) {
    this.config = {
      serviceName: config.serviceName ?? 'dmr-x',
      metricsPort: config.metricsPort ?? 9464,
      metricsPath: config.metricsPath ?? '/metrics',
      otlpEndpoint: config.otlpEndpoint ?? 'http://localhost:4318/v1/traces',
      enableTracing: config.enableTracing ?? true,
      enableMetrics: config.enableMetrics ?? true,
    };
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────

  /**
   * Initialize and start the OpenTelemetry SDK with Prometheus metrics
   * exporter and OTLP trace exporter. The PrometheusExporter starts its
   * own HTTP server exposing /metrics for scraping.
   */
  async start(): Promise<void> {
    // Own lifecycle operations before the first import/await. A start during
    // shutdown belongs to the next generation, not the retiring SDK.
    if (this.stopOperation) {
      await this.stopOperation;
      return this.start();
    }
    if (this.startOperation) return this.startOperation;
    if (this.started) return;

    this.startOperation = Promise.resolve().then(async () => {
      if (!this.config.enableMetrics && !this.config.enableTracing) {
        // Keep the started/record/shutdown API contract without loading an SDK.
        this.started = true;
        return;
      }
      // Resolve all dependencies before allocating any resources.
      const [{ NodeSDK }, { resourceFromAttributes }, prometheus, otlp] = await Promise.all([
        import('@opentelemetry/sdk-node'),
        import('@opentelemetry/resources'),
        this.config.enableMetrics ? import('@opentelemetry/exporter-prometheus') : undefined,
        this.config.enableTracing ? import('@opentelemetry/exporter-trace-otlp-http') : undefined,
      ]);
      // SDK cleanup and partial-initialization rollback share each exporter's
      // actual shutdown, including its rejection. Never dispose one twice.
      const own = <T extends { shutdown(): Promise<void> }>(exporter: T): T => {
        const shutdown = exporter.shutdown.bind(exporter);
        let pending: Promise<void> | undefined;
        exporter.shutdown = () => pending ??= Promise.resolve().then(shutdown);
        return exporter;
      };
      try {
        if (prometheus) {
          this.prometheusExporter = own(new prometheus.PrometheusExporter({
            port: this.config.metricsPort,
            endpoint: this.config.metricsPath,
            preventServerStart: true,
          }));
        }
        if (otlp) {
          this.traceExporter = own(new otlp.OTLPTraceExporter({ url: this.config.otlpEndpoint }));
        }
        this.sdk = new NodeSDK({
          resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: this.config.serviceName }),
          // Undefined invokes SDK environment/default exporters. Empty arrays
          // explicitly suppress disabled signals and unconfigured OTLP logs.
          metricReaders: this.prometheusExporter ? [this.prometheusExporter] : [],
          ...(this.traceExporter ? { traceExporter: this.traceExporter } : { spanProcessors: [] }),
          logRecordProcessors: [],
        });
        this.sdk.start();
        // Bind failures are initialization failures; shutdown must join bind.
        await this.prometheusExporter?.startServer();
        this.started = true;
        logger.info('TelemetryService started');
      } catch (error) {
        try { await this.releaseResources(); }
        catch (cleanupError) { logger.warn({ err: cleanupError }, 'Telemetry initialization rollback failed'); }
        throw error;
      }
    }).finally(() => { this.startOperation = null; });
    return this.startOperation;
  }

  /**
   * Gracefully shut down the telemetry service, flushing all pending
   * metrics and traces.
   */
  async shutdown(): Promise<void> {
    if (this.stopOperation) return this.stopOperation;
    this.stopOperation = Promise.resolve().then(async () => {
      // Preserve the start caller's original failure; rollback owns cleanup.
      try { await this.startOperation; } catch { /* initialization rolled back */ }
      await this.releaseResources();
    }).finally(() => { this.stopOperation = null; });
    return this.stopOperation;
  }

  private async releaseResources(): Promise<void> {
    const sdk = this.sdk, prometheus = this.prometheusExporter, trace = this.traceExporter;
    this.sdk = null;
    this.prometheusExporter = null;
    this.traceExporter = null;
    this.started = false;
    const results: PromiseSettledResult<void>[] = [];
    // Flush through the SDK first, then close resources it did not acquire.
    // One failed provider must not abandon the remaining exporters/listeners.
    if (sdk) results.push(...await Promise.allSettled([Promise.resolve().then(() => sdk.shutdown())]));
    results.push(...await Promise.allSettled([
      Promise.resolve().then(() => prometheus?.shutdown()),
      Promise.resolve().then(() => trace?.shutdown()),
    ]));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  /**
   * Whether the service has been started.
   */
  isStarted(): boolean {
    return this.started;
  }

  // ─── Recording Methods ──────────────────────────────────────────────────

  /**
   * Record a completed request. Increments the request counter with
   * provider, model, modality, and status code labels.
   */
  recordRequest(params: {
    providerId: string;
    modelId: string;
    modality: string;
    statusCode: number;
  }): void {
    const labels: RequestLabels = {
      provider_id: params.providerId,
      model_id: params.modelId,
      modality: params.modality,
    };
    requestCount.add(1, {
      ...labels,
      status_code: String(params.statusCode),
    });
    logger.debug({ ...labels, statusCode: params.statusCode }, 'Request recorded');
  }

  /**
   * Record request latency in milliseconds. Also optionally records
   * time-to-first-token for streaming requests.
   */
  recordLatency(params: {
    providerId: string;
    modelId: string;
    modality: string;
    latencyMs: number;
    ttftMs?: number;
  }): void {
    const labels: RequestLabels = {
      provider_id: params.providerId,
      model_id: params.modelId,
      modality: params.modality,
    };
    requestLatency.record(params.latencyMs, labels);

    if (params.ttftMs !== undefined) {
      ttftLatency.record(params.ttftMs, labels);
    }

    logger.debug(
      { ...labels, latencyMs: params.latencyMs, ttftMs: params.ttftMs },
      'Latency recorded'
    );
  }

  /**
   * Record token usage (prompt, completion, total) and estimated USD cost.
   */
  recordTokens(params: {
    providerId: string;
    modelId: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costUsd?: number;
  }): void {
    const tokenBase: Omit<TokenLabels, 'token_type'> = {
      provider_id: params.providerId,
      model_id: params.modelId,
    };

    tokenUsage.add(params.promptTokens, { ...tokenBase, token_type: 'prompt' });
    tokenUsage.add(params.completionTokens, { ...tokenBase, token_type: 'completion' });
    tokenUsage.add(params.totalTokens, { ...tokenBase, token_type: 'total' });

    if (params.costUsd !== undefined && params.costUsd > 0) {
      const costLabels: CostLabels = {
        provider_id: params.providerId,
        model_id: params.modelId,
      };
      costEstimate.add(params.costUsd, costLabels);
    }

    logger.debug(
      {
        provider_id: params.providerId,
        model_id: params.modelId,
        promptTokens: params.promptTokens,
        completionTokens: params.completionTokens,
        totalTokens: params.totalTokens,
        costUsd: params.costUsd,
      },
      'Token usage recorded'
    );
  }

  /**
   * Record an error. Increments the error counter with provider, model,
   * error code, and modality labels.
   */
  recordError(params: {
    providerId: string;
    modelId: string;
    modality: string;
    errorCode: string;
  }): void {
    const labels: ErrorLabels = {
      provider_id: params.providerId,
      model_id: params.modelId,
      error_code: params.errorCode,
      modality: params.modality,
    };
    errorCount.add(1, labels);
    logger.debug({ ...labels }, 'Error recorded');
  }

  /**
   * Record a provider's health status. This updates the async gauge
   * that is scraped by Prometheus.
   */
  recordHealth(params: {
    providerId: string;
    healthy: boolean;
  }): void {
    setProviderHealthStatus(params.providerId, params.healthy);
    logger.debug(
      { provider_id: params.providerId, healthy: params.healthy },
      'Provider health updated'
    );
  }

  // ─── Cache Metrics ───────────────────────────────────────────────────────

  recordCacheHit(params: { providerId: string; modelId: string; hitType: 'exact' | 'semantic' }): void {
    cacheHitCount.add(1, {
      provider_id: params.providerId,
      model_id: params.modelId,
      hit_type: params.hitType,
    });
  }

  recordCacheMiss(params: { providerId: string; modelId: string }): void {
    cacheMissCount.add(1, {
      provider_id: params.providerId,
      model_id: params.modelId,
    });
  }

  recordCacheLatency(params: { latencyMs: number }): void {
    cacheLatency.record(params.latencyMs);
  }

  // ─── Routing Metrics ─────────────────────────────────────────────────────

  recordRoutingDecision(params: {
    strategy: string;
    providerId: string;
    modelId: string;
  }): void {
    routingDecisionCount.add(1, {
      strategy: params.strategy,
      provider_id: params.providerId,
      model_id: params.modelId,
    });
  }

  recordFallback(params: {
    fromProvider: string;
    fromModel: string;
    toProvider: string;
    toModel: string;
    trigger: string;
    success: boolean;
  }): void {
    fallbackCount.add(1, {
      from_provider: params.fromProvider,
      to_provider: params.toProvider,
      trigger: params.trigger,
    });
    if (params.success) {
      fallbackSuccessCount.add(1, {
        from_provider: params.fromProvider,
        to_provider: params.toProvider,
        trigger: params.trigger,
      });
    }
  }

  recordRateLimitHit(params: {
    providerId: string;
    modelId: string;
  }): void {
    rateLimitHitCount.add(1, {
      provider_id: params.providerId,
      model_id: params.modelId,
    });
  }

  // ─── In-Flight Metrics ──────────────────────────────────────────────────

  recordInFlightStart(params: { providerId: string }): void {
    incrementInFlight(params.providerId);
  }

  recordInFlightEnd(params: { providerId: string }): void {
    decrementInFlight(params.providerId);
  }

  // ─── Tenant/Key/Team Metrics ────────────────────────────────────────────

  recordTenantUsage(params: {
    tenantId: string;
    providerId: string;
    modelId: string;
    tokens: number;
    costUsd: number;
  }): void {
    tenantRequestCount.add(1, {
      tenant_id: params.tenantId,
      provider_id: params.providerId,
      model_id: params.modelId,
    });
    if (params.costUsd > 0) {
      tenantCostTotal.add(params.costUsd, {
        tenant_id: params.tenantId,
        provider_id: params.providerId,
        model_id: params.modelId,
      });
    }
  }

  recordKeyUsage(params: {
    keyId: string;
    providerId: string;
    modelId: string;
    tokens: number;
    costUsd: number;
  }): void {
    keyRequestCount.add(1, {
      key_id: params.keyId,
      provider_id: params.providerId,
      model_id: params.modelId,
    });
    if (params.costUsd > 0) {
      keyCostTotal.add(params.costUsd, {
        key_id: params.keyId,
        provider_id: params.providerId,
        model_id: params.modelId,
      });
    }
  }

  recordTeamUsage(params: {
    teamId: string;
    providerId: string;
    modelId: string;
    tokens: number;
    costUsd: number;
  }): void {
    teamRequestCount.add(1, {
      team_id: params.teamId,
      provider_id: params.providerId,
      model_id: params.modelId,
    });
    if (params.costUsd > 0) {
      teamCostTotal.add(params.costUsd, {
        team_id: params.teamId,
        provider_id: params.providerId,
        model_id: params.modelId,
      });
    }
  }

  // ─── Structured Request Logging ─────────────────────────────────────────

  /**
   * Log a completed request with full structured context.
   * Integrates with request logger, audit logger, and external integrations.
   */
  logRequest(ctx: RequestLogContext): void {
    // Structured request log
    requestLogger.log(ctx);

    // External integrations (Langfuse, Helicone, webhook)
    const logEvent: LogEvent = {
      requestId: ctx.requestId,
      timestamp: new Date().toISOString(),
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      modality: ctx.modality,
      statusCode: ctx.statusCode,
      latencyMs: ctx.latencyMs,
      promptTokens: ctx.promptTokens,
      completionTokens: ctx.completionTokens,
      totalTokens: ctx.totalTokens,
      costCents: ctx.costCents,
      error: ctx.error,
      metadata: {
        tenantId: ctx.tenantId,
        teamId: ctx.teamId,
        keyId: ctx.keyId,
        routingStrategy: ctx.routingStrategy,
        cached: ctx.cached,
      },
    };
    loggingIntegrations.log(logEvent).catch(() => {});
  }

  /**
   * Log a routing decision.
   */
  logRoutingDecision(params: {
    requestId: string;
    strategy: string;
    selectedProvider: string;
    selectedModel: string;
    candidateCount: number;
    fallbackCount: number;
  }): void {
    requestLogger.logRoutingDecision(params);
    this.recordRoutingDecision({
      strategy: params.strategy,
      providerId: params.selectedProvider,
      modelId: params.selectedModel,
    });
  }

  /**
   * Log a fallback event.
   */
  logFallback(params: {
    requestId: string;
    fromProvider: string;
    fromModel: string;
    toProvider: string;
    toModel: string;
    trigger: string;
    error?: string;
  }): void {
    requestLogger.logFallback(params);
    this.recordFallback({
      fromProvider: params.fromProvider,
      fromModel: params.fromModel,
      toProvider: params.toProvider,
      toModel: params.toModel,
      trigger: params.trigger,
      success: true,
    });
  }

  /**
   * Log an admin action for audit trail.
   */
  logAdminAction(params: {
    action: string;
    actorId?: string;
    tenantId?: string;
    targetType: string;
    targetId?: string;
    details?: Record<string, unknown>;
  }): void {
    auditLogger.log({ ...params, details: params.details || {} });
    requestLogger.logAdminAction(params);
  }

  // ─── Health Endpoint Helper ─────────────────────────────────────────────

  /**
   * Build a JSON-serializable health response. Integrate this into your
   * app server to expose a /health endpoint alongside the Prometheus
   * /metrics endpoint.
   *
   * Example (Express):
   *   app.get('/health', (_req, res) => {
   *     res.json(telemetry.getHealthResponse());
   *   });
   */
  getHealthResponse(): {
    status: string;
    uptime: number;
    providers: { total: number; healthy: number; unhealthy: number };
  } {
    const health = getAllProviderHealth();
    const healthyCount = [...health.values()].filter((v) => v === 1).length;
    const unhealthyCount = [...health.values()].filter((v) => v === 0).length;

    return {
      status: 'ok',
      uptime: process.uptime(),
      providers: {
        total: health.size,
        healthy: healthyCount,
        unhealthy: unhealthyCount,
      },
    };
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────────

let instance: TelemetryService | null = null;

/**
 * Get or create the singleton TelemetryService instance.
 */
export function getTelemetryService(config?: TelemetryConfig): TelemetryService {
  if (!instance) {
    instance = new TelemetryService(config);
  }
  return instance;
}

/**
 * Reset the singleton (useful for tests).
 */
export function resetTelemetryService(): void {
  instance = null;
}
