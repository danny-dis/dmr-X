import type { UnifiedResponse } from '@dmr-x/core';

/**
 * Result of executing one decomposed sub-task. Shared by
 * composite-executor.ts (which aggregates them) and worker-pool-fanout.ts
 * (which produces them) so neither imports the other for this type.
 * composite-executor.ts re-exports it for compatibility.
 */
export interface SubTaskResult {
  subTaskId: string;
  response: UnifiedResponse;
  modelId: string;
  providerId: string;
  executionTimeMs: number;
  success: boolean;
  error?: string;
}
