import { ProviderUnavailableError, type UnifiedRequest } from '@dmr-x/core';
import type { ProviderAdapter } from '@dmr-x/adapters';
import type { AdapterExecutor } from '@dmr-x/router';

/** The same selected-adapter boundary is used by serving and HTTP regressions. */
export function createGatewayAdapterExecutor(getAdapter: (providerId: string) => ProviderAdapter | undefined): AdapterExecutor {
  return {
    async execute(providerId, modelId, request: UnifiedRequest) {
      request.signal?.throwIfAborted();
      const adapter = getAdapter(providerId);
      if (!adapter) throw new ProviderUnavailableError([providerId], 5);
      // Forward the router-selected bare id, not the incoming alias/prefix.
      const outbound = modelId ? { ...request, model: modelId } : request;
      return adapter.execute(outbound, { signal: request.signal });
    },
  };
}
