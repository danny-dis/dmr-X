// Shared state bridge for the OTEL lifecycle stubs aliased in vitest.config.ts.
// The telemetry service lazy-imports @opentelemetry/*; Vitest 5 does not
// intercept those nested dynamic imports with vi.mock in this repo's forks
// setup, so the unit lane aliases the packages to these controllable stubs.
// Tests assign their vi.fn()-backed state object to the global key below.
export interface OtelLifecycleState {
  sdkConfigs: Array<Record<string, unknown>>;
  sdkStart: () => unknown;
  sdkShutdown: () => Promise<void>;
  promStart: () => Promise<void>;
  promShutdown: () => Promise<void>;
  traceShutdown: () => Promise<void>;
  promConstruct: (config?: unknown) => void;
  traceConstruct: (config?: unknown) => void;
}

const KEY = '__dmrxOtelLifecycleState';

export function otelState(): OtelLifecycleState {
  const g = globalThis as unknown as Record<string, unknown>;
  let state = g[KEY] as OtelLifecycleState | undefined;
  if (!state) {
    state = {
      sdkConfigs: [],
      sdkStart: () => {},
      sdkShutdown: async () => {},
      promStart: async () => {},
      promShutdown: async () => {},
      traceShutdown: async () => {},
      promConstruct: () => {},
      traceConstruct: () => {},
    };
    g[KEY] = state;
  }
  return state;
}
