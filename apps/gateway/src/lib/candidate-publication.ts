export interface CandidatePublicationDependencies<T> {
  load(): T[] | Promise<T[]>;
  prepare(candidates: T[]): void | Promise<void>;
  install(candidates: T[]): void;
  onFailure?(): void;
}

/** Serialize publication and fail closed instead of retaining stale authorization. */
export function createCandidatePublisher<T>(deps: CandidatePublicationDependencies<T>) {
  let pending: Promise<void> = Promise.resolve();
  const publish = async (): Promise<void> => {
    try {
      const candidates = await deps.load();
      await deps.prepare(candidates);
      deps.install(candidates);
    } catch {
      try { deps.install([]); }
      catch { /* Still reject if the router itself cannot clear candidates. */ }
      try { deps.onFailure?.(); }
      catch { /* Observers cannot hide publication failure. */ }
      throw new Error('Candidate publication failed');
    }
  };
  return (): Promise<void> => {
    const next = pending.catch(() => undefined).then(publish);
    pending = next;
    return next;
  };
}
