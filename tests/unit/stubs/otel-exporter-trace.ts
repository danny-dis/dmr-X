import { otelState } from './otel-lifecycle-state.js';

export class OTLPTraceExporter {
  constructor(config?: unknown) {
    otelState().traceConstruct(config);
  }
  shutdown(): Promise<void> {
    return otelState().traceShutdown();
  }
}
