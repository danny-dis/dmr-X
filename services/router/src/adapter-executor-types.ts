import type { UnifiedRequest, UnifiedResponse } from '@dmr-x/core';

/**
 * The adapter-executor contract, shared by fallback-executor.ts (the
 * fallback chain) and inference-accounting.ts (the accounted wrapper) so
 * neither imports the other for this type. fallback-executor.ts
 * re-exports it for compatibility.
 */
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
