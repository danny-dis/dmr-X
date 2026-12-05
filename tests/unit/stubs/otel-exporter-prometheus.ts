import { otelState } from './otel-lifecycle-state.js';

export class PrometheusExporter {
  constructor(config?: unknown) {
    otelState().promConstruct(config);
  }
  startServer(): Promise<void> {
    return otelState().promStart();
  }
  shutdown(): Promise<void> {
    return otelState().promShutdown();
  }
}
