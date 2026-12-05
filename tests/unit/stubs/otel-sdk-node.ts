import { otelState } from './otel-lifecycle-state.js';

// Optional import gate used by the lazy-lifecycle test to hold the dynamic
// import pending while shutdown joins.
const g = globalThis as unknown as Record<string, unknown>;
const gate = g.__dmrxOtelSdkImportGate as Promise<void> | undefined;
if (gate) {
  (g.__dmrxOtelSdkImportEntered as (() => void) | undefined)?.();
  await gate;
}

export class NodeSDK {
  constructor(config: Record<string, unknown>) {
    otelState().sdkConfigs.push(config);
  }
  start(): unknown {
    return otelState().sdkStart();
  }
  shutdown(): Promise<void> {
    return otelState().sdkShutdown();
  }
}
