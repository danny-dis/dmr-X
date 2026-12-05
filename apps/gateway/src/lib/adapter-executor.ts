import { ProviderError, ProviderUnavailableError, type UnifiedRequest } from '@dmr-x/core';
import type { ProviderAdapter } from '@dmr-x/adapters';
import type { AdapterExecutor } from '@dmr-x/router';

/**
 * The same selected-adapter boundary is used by serving and HTTP regressions.
 * Resolve limits on EVERY dispatch (including fallback and tool continuation),
 * using the actual provider/model pair, never the incoming alias or context size.
 * Missing metadata remains unknown: retain the caller budget rather than claim
 * a universal safe maximum or disable otherwise legitimate unknown models.
 */
export function createGatewayAdapterExecutor(
  getAdapter: (providerId: string) => ProviderAdapter | undefined,
  getModelOutputLimit: (providerId: string, modelId: string) => unknown = () => undefined,
): AdapterExecutor {
  const prepare = (providerId: string, modelId: string, request: UnifiedRequest): UnifiedRequest => {
    request.signal?.throwIfAborted();
    // Shallow copies retain the trusted metadata identity and caller-owned signal.
    const outbound = modelId ? { ...request, model: modelId } : { ...request };
    if (request.modality === 'llm') {
      const limit = getModelOutputLimit(providerId, modelId);
      if (limit != null) {
        if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) {
          const error = new ProviderError('Invalid selected-model max_output_tokens metadata', providerId, 422, false);
          // Existing router terminal guard: no replay, paid fallback or health penalty.
          error.details!.requestValidation = true;
          throw error;
        }
        // Existing gateway/MCP per-turn omission policy, NOT a model maximum.
        // Once prepared for admission, a later catalog update may only reduce it.
        outbound.max_tokens = Math.min(request.max_tokens ?? 4096, limit);
      }
    }
    return outbound;
  };
  return {
    prepare,
    async execute(providerId, modelId, request: UnifiedRequest) {
      const outbound = prepare(providerId, modelId, request);
      const adapter = getAdapter(providerId);
      if (!adapter) throw new ProviderUnavailableError([providerId], 5);
      return adapter.execute(outbound, { signal: request.signal });
    },
  };
}
