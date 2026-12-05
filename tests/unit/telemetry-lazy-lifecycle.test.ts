import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sdkConfigs: [] as Array<Record<string, unknown>>,
  sdkStart: vi.fn(), sdkShutdown: vi.fn(async () => {}),
  promShutdown: vi.fn(async () => {}), promStart: vi.fn(async () => {}),
  traceShutdown: vi.fn(async () => {}),
  promConstruct: vi.fn(), traceConstruct: vi.fn(),
}));
vi.mock('@opentelemetry/sdk-node', () => ({ NodeSDK: class {
  constructor(config: Record<string, unknown>) { state.sdkConfigs.push(config); }
  start() { return state.sdkStart(); }
  shutdown() { return state.sdkShutdown(); }
} }));
vi.mock('@opentelemetry/resources', () => ({ resourceFromAttributes: (a: unknown) => a }));
vi.mock('@opentelemetry/exporter-prometheus', () => ({ PrometheusExporter: class {
  constructor() { state.promConstruct(); }
  startServer() { return state.promStart(); }
  shutdown() { return state.promShutdown(); }
} }));
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({ OTLPTraceExporter: class {
  constructor() { state.traceConstruct(); }
  shutdown() { return state.traceShutdown(); }
} }));
import { TelemetryService } from '../../services/telemetry/src/telemetry.service.js';

beforeEach(() => {
  vi.resetAllMocks(); state.sdkConfigs.length = 0;
  state.sdkShutdown.mockResolvedValue(undefined);
  state.promShutdown.mockResolvedValue(undefined); state.promStart.mockResolvedValue(undefined);
  state.traceShutdown.mockResolvedValue(undefined);
});
describe('lazy telemetry lifecycle', () => {
  it('joins shutdown while the lazy SDK import itself is pending', async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const sdkModule = () => ({ NodeSDK: class {
      constructor(config: Record<string, unknown>) { state.sdkConfigs.push(config); }
      start() { return state.sdkStart(); }
      shutdown() { return state.sdkShutdown(); }
    } });
    vi.resetModules();
    vi.doMock('@opentelemetry/sdk-node', async () => { entered(); await pending; return sdkModule(); });
    const service = new TelemetryService({ enableMetrics: true, enableTracing: false });
    try {
      const start = service.start(), duplicate = service.start();
      await reached;
      const stop = service.shutdown(), duplicateStop = service.shutdown();
      expect(state.sdkConfigs).toHaveLength(0);
      release();
      await Promise.all([start, duplicate, stop, duplicateStop]);
      expect(state.sdkConfigs).toHaveLength(1);
      expect(state.sdkShutdown).toHaveBeenCalledTimes(1);
      expect(service.isStarted()).toBe(false);
    } finally {
      release(); await service.shutdown();
      vi.resetModules(); vi.doMock('@opentelemetry/sdk-node', sdkModule);
    }
  });
  it('shares exporter cleanup with SDK-owned shutdown exactly once', async () => {
    const service = new TelemetryService({ enableMetrics: true, enableTracing: true });
    await service.start();
    const config = state.sdkConfigs[0] as { metricReaders: Array<{ shutdown(): Promise<void> }>; traceExporter: { shutdown(): Promise<void> } };
    state.sdkShutdown.mockImplementationOnce(async () => {
      await Promise.all([config.metricReaders[0].shutdown(), config.traceExporter.shutdown()]);
    });
    await Promise.all([service.shutdown(), service.shutdown()]);
    expect(state.sdkShutdown).toHaveBeenCalledTimes(1);
    expect(state.promShutdown).toHaveBeenCalledTimes(1);
    expect(state.traceShutdown).toHaveBeenCalledTimes(1);
  });
  it('deduplicates starts and joins shutdown during pending initialization', async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    state.promStart.mockImplementation(async () => { entered(); await pending; });
    const service = new TelemetryService({ enableMetrics: true, enableTracing: false });
    const start = service.start(), duplicate = service.start();
    await reached;
    let stopped = false;
    const stop = service.shutdown().then(() => { stopped = true; });
    const duplicateStop = service.shutdown();
    await Promise.resolve(); expect(stopped).toBe(false);
    release();
    await Promise.all([start, duplicate, stop, duplicateStop]);
    expect(state.sdkConfigs).toHaveLength(1);
    expect(state.sdkShutdown).toHaveBeenCalledTimes(1);
    expect(state.promShutdown).toHaveBeenCalledTimes(1);
    expect(service.isStarted()).toBe(false);
  });
  it('queues a start during stop and supports another shutdown after restart', async () => {
    const service = new TelemetryService({ enableMetrics: true, enableTracing: true });
    await service.start();
    let release!: () => void;
    state.sdkShutdown.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const stop = service.shutdown(), stopAgain = service.shutdown();
    const restarted = service.start(), restartedAgain = service.start();
    while (!release) await Promise.resolve();
    expect(state.sdkConfigs).toHaveLength(1);
    release(); await Promise.all([stop, stopAgain, restarted, restartedAgain]);
    expect(service.isStarted()).toBe(true);
    expect(state.sdkConfigs).toHaveLength(2);
    await service.shutdown(); await service.shutdown();
    expect(state.sdkShutdown).toHaveBeenCalledTimes(2);
    expect(state.promShutdown).toHaveBeenCalledTimes(2);
    expect(state.traceShutdown).toHaveBeenCalledTimes(2);
  });
  it('rolls back partial exporters if a later exporter constructor fails', async () => {
    const failure = new Error('owned trace construction failure');
    state.traceConstruct.mockImplementationOnce(() => { throw failure; });
    const service = new TelemetryService({ enableMetrics: true, enableTracing: true });
    await expect(service.start()).rejects.toBe(failure);
    expect(service.isStarted()).toBe(false);
    expect(state.promShutdown).toHaveBeenCalledTimes(1);
    expect(state.sdkConfigs).toHaveLength(0);
    await service.shutdown();
    await service.start(); await service.shutdown();
    expect(state.promShutdown).toHaveBeenCalledTimes(2);
  });
  it('preserves SDK start failure, cleans both exporters even if SDK cleanup fails', async () => {
    const failure = new Error('owned SDK start failure');
    state.sdkStart.mockImplementationOnce(() => { throw failure; });
    state.sdkShutdown.mockRejectedValueOnce(new Error('owned SDK cleanup failure'));
    const service = new TelemetryService({ enableMetrics: true, enableTracing: true });
    const start = service.start(); const stop = service.shutdown();
    await expect(start).rejects.toBe(failure); await stop;
    expect(service.isStarted()).toBe(false);
    expect(state.sdkShutdown).toHaveBeenCalledTimes(1);
    expect(state.promShutdown).toHaveBeenCalledTimes(1);
    expect(state.traceShutdown).toHaveBeenCalledTimes(1);
    await service.start(); await service.shutdown();
    expect(state.sdkConfigs).toHaveLength(2);
  });
  it('rolls back a Prometheus bind failure and permits retry', async () => {
    const failure = new Error('owned listener failure');
    state.promStart.mockRejectedValueOnce(failure);
    const service = new TelemetryService({ enableMetrics: true, enableTracing: false });
    await expect(service.start()).rejects.toBe(failure);
    expect(service.isStarted()).toBe(false);
    expect(state.sdkShutdown).toHaveBeenCalledTimes(1);
    expect(state.promShutdown).toHaveBeenCalledTimes(1);
    await service.start(); await service.shutdown();
    expect(state.sdkShutdown).toHaveBeenCalledTimes(2);
  });
  it('joins concurrent failed shutdowns and clears ownership for a retry', async () => {
    const failure = new Error('owned shutdown failure');
    const service = new TelemetryService({ enableMetrics: true, enableTracing: true });
    await service.start(); state.sdkShutdown.mockRejectedValueOnce(failure);
    const results = await Promise.allSettled([service.shutdown(), service.shutdown()]);
    expect(results).toEqual([{ status: 'rejected', reason: failure }, { status: 'rejected', reason: failure }]);
    expect(state.sdkShutdown).toHaveBeenCalledTimes(1);
    expect(state.promShutdown).toHaveBeenCalledTimes(1);
    expect(state.traceShutdown).toHaveBeenCalledTimes(1);
    expect(service.isStarted()).toBe(false);
    await service.start(); await service.shutdown();
  });
  it.each([[true, false], [false, true], [true, true]])('keeps explicit signal selection metrics=%s traces=%s', async (enableMetrics, enableTracing) => {
    const service = new TelemetryService({ enableMetrics, enableTracing });
    await service.start();
    expect(state.sdkConfigs).toHaveLength(1);
    const config = state.sdkConfigs[0];
    expect(config.metricReaders).toHaveLength(enableMetrics ? 1 : 0);
    if (!enableTracing) expect(config.spanProcessors).toEqual([]);
    expect(config.logRecordProcessors).toEqual([]);
    expect(state.promConstruct).toHaveBeenCalledTimes(enableMetrics ? 1 : 0);
    expect(state.traceConstruct).toHaveBeenCalledTimes(enableTracing ? 1 : 0);
    await service.shutdown();
  });

  it('keeps disabled start/record/shutdown/restart API without constructing any SDK', async () => {
    const service = new TelemetryService({ enableMetrics: false, enableTracing: false });
    await Promise.all([service.start(), service.start()]);
    expect(service.isStarted()).toBe(true);
    service.recordRequest({ providerId: 'owned', modelId: 'owned', modality: 'text', statusCode: 200 });
    service.recordHealth({ providerId: 'owned', healthy: true });
    expect(service.getHealthResponse().providers.healthy).toBeGreaterThan(0);
    await Promise.all([service.shutdown(), service.shutdown()]);
    expect(service.isStarted()).toBe(false);
    await service.start(); await service.shutdown();
    expect(state.sdkConfigs).toEqual([]);
    expect(state.promConstruct).not.toHaveBeenCalled();
    expect(state.traceConstruct).not.toHaveBeenCalled();
  });
});
