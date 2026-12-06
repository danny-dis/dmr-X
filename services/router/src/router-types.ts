import type { FreeTierStrategy } from '@dmr-x/core';
import type { PolicyService } from '@dmr-x/policy';
import type { RateLimitService, QuotaService } from '@dmr-x/quota';

import type { SummarizationExecutor } from './handover/handover-summarizer.js';

/**
 * Router configuration. Lives here (rather than in router.service.ts) so
 * sticky-session-types.ts can reference it without importing the Router
 * service module; router.service.ts re-exports it for compatibility.
 */
export interface RouterConfig {
  epsilon?: number;
  defaultQualityTarget?: 'frontier' | 'balanced' | 'economy';
  enableDecomposition?: boolean; // Enable task decomposition for complex prompts
  decompositionThreshold?: number; // Min prompt length to trigger decomposition
  enablePlanner?: boolean; // Enable STAY vs SWITCH planner (borrowed from workweave/router)
  enableHandover?: boolean; // Enable handover summarization on model switches
  rateLimitService?: RateLimitService;
  quotaService?: QuotaService;
  policyService?: PolicyService;
  freeTierStrategy?: FreeTierStrategy;
  /** Default cost filter for meta-model aliases ('all' or 'free'). Overridden by per-request x-cost-filter header. */
  metaModelCostFilter?: 'free' | 'all';
  onProviderSuccess?: (providerId: string) => void;
  onProviderFailure?: (providerId: string) => void;
  /** Executor for handover summarization (provides the LLM call) */
  summarizationExecutor?: SummarizationExecutor;
}
