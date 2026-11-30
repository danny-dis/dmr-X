import type { StreamChunk, TokenStreamChunk, UnifiedRequest } from '@dmr-x/core';

import { waitForStreamingWork } from './streaming-lifecycle.js';

interface PlannedCandidate {
  providerId: string;
  modelId: string;
}

interface StreamingAdapter {
  executeStream(request: UnifiedRequest, options: { signal: AbortSignal }): AsyncIterable<StreamChunk>;
}

interface PlannedStreamOptions {
  request: UnifiedRequest;
  candidates: readonly PlannedCandidate[];
  resolveAdapter: (providerId: string) => StreamingAdapter | undefined;
  signal: AbortSignal;
  deadline?: number;
}

export async function* streamPlannedAnthropicProviders({
  request, candidates, resolveAdapter, signal, deadline = Date.now() + 60_000,
}: PlannedStreamOptions): AsyncGenerator<{ modelId: string; chunk: StreamChunk }> {
  for (const candidate of candidates) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('Anthropic stream deadline exceeded');
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let iterator: AsyncIterator<StreamChunk> | undefined;
    let committed = false;
    const buffered: StreamChunk[] = [];
    try {
      const adapter = resolveAdapter(candidate.providerId);
      if (!adapter) throw new Error('Anthropic stream adapter unavailable');
      iterator = adapter.executeStream({ ...request, model: candidate.modelId }, { signal: controller.signal })[Symbol.asyncIterator]();
      while (true) {
        const next = await waitForStreamingWork(iterator.next(), deadline, controller.signal);
        if (next.done) throw new Error('Anthropic provider ended without a terminal chunk');
        if (next.value.type === 'error') throw new Error('Anthropic provider stream failed');
        const chunk = next.value;
        const data = chunk.type === 'token' ? (chunk as TokenStreamChunk).data : undefined;
        const semantic = (typeof data?.content === 'string' && data.content.length > 0)
          || (Array.isArray(data?.tool_calls) && data.tool_calls.length > 0);
        if (!committed && !semantic && chunk.type !== 'done') {
          buffered.push(chunk);
          continue;
        }
        committed = true;
        for (const metadata of buffered) yield { modelId: candidate.modelId, chunk: metadata };
        buffered.length = 0;
        yield { modelId: candidate.modelId, chunk };
        if (chunk.type === 'done') return;
      }
    } catch (error) {
      if (signal.aborted || committed || Date.now() >= deadline) throw error;
    } finally {
      controller.abort();
      signal.removeEventListener('abort', onAbort);
      // A provider may ignore abort; never wait for return() behind its pending read.
      try { void Promise.resolve(iterator?.return?.()).catch(() => {}); }
      catch { /* Cleanup must not prevent the next planned attempt. */ }
    }
  }
  throw new Error('Anthropic planned providers failed');
}
