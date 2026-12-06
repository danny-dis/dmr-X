import type { UnifiedRequest, CandidateSet } from '@dmr-x/core';

import type { ThompsonSampler } from './bandit/thompson-sampler.js';
import type { ClassifyOptions } from './classifier/task-classifier.js';
import type { AdapterExecutor } from './adapter-executor-types.js';
import type { RouterConfig } from './router-types.js';

/**
 * The slice of the Router service the sticky handler actually calls.
 * Declared structurally here (instead of importing the Router class from
 * router.service.ts) so this types module — and therefore
 * sticky-session-handler.ts — does not import router.service.ts, which
 * imports handleStickySession back. A Router instance satisfies this.
 */
export interface StickySessionHandlerRouter {
  getEffectiveCostFilter(model: string, override?: 'free' | 'all'): 'free' | 'all';
}

export interface StickySessionHandlerParams {
  request: UnifiedRequest;
  options: ClassifyOptions & { requestId?: string };
  candidates: CandidateSet;
  adapterExecutor: AdapterExecutor | null;
  config: RouterConfig;
  thompsonSampler: ThompsonSampler;
  router: StickySessionHandlerRouter;
  conversationHash: string | undefined;
  modelTarget: { providerName?: string; modelId: string };
  /** Pre-computed estimated tokens for the request (avoids re-computing in the handler) */
  estimatedTokens?: number;
}
