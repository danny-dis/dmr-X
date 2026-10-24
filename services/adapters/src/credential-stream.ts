export interface StreamBudget {
  deadline?: number;
  signal?: AbortSignal;
}

/** Keep cancellation/deadline ownership until the body ends, not only headers. */
export function boundCredentialResponse(
  response: Response,
  budget: StreamBudget,
  expired: () => Error,
  onCancel?: () => void,
  onComplete?: () => void,
  onError?: (error: unknown) => void,
): Response {
  if (!response.body) {
    onComplete?.();
    return response;
  }
  const reader = response.body.getReader();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) budget.signal?.removeEventListener('abort', onAbort);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const stop = () => {
        if (stopped) return;
        stopped = true;
        cleanup();
        const error = expired();
        controller.error(error);
        onCancel?.();
        void reader.cancel(error).catch(() => {}).finally(() => reader.releaseLock());
      };
      onAbort = stop;
      if (budget.signal?.aborted || (budget.deadline !== undefined && Date.now() >= budget.deadline)) {
        stop();
        return;
      }
      budget.signal?.addEventListener('abort', stop, { once: true });
      if (budget.deadline !== undefined) timer = setTimeout(stop, Math.max(0, budget.deadline - Date.now()));
    },
    async pull(controller) {
      try {
        const item = await reader.read();
        if (stopped) return;
        if (item.done) {
          stopped = true;
          cleanup();
          reader.releaseLock();
          controller.close();
          onComplete?.();
        } else controller.enqueue(item.value);
      } catch (error) {
        if (stopped) return;
        stopped = true;
        cleanup();
        reader.releaseLock();
        controller.error(error);
        onError?.(error);
      }
    },
    async cancel(reason) {
      if (stopped) return;
      stopped = true;
      cleanup();
      try {
        const pending = reader.cancel(reason);
        onCancel?.();
        await pending;
      } finally { reader.releaseLock(); }
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
