export type ReconcileStage = 'credentials' | 'initialize' | 'discovery' | 'publish';

export interface RuntimePoolAdapter {
  /** Replace (not append) the authoritative pool, including singleton/empty. */
  setKeys(keys: string[]): void;
}

export interface ProviderRuntimeSnapshot {
  adapter: RuntimePoolAdapter;
  initialize(): Promise<void>;
  keys: string[];
  requiresCredential: boolean;
  hasAccessToken?: boolean;
}

export interface ProviderRuntimeDependencies {
  /** Stable adapter-registry identity shared by boot and admin for this server. */
  ownershipScope?: object;
  load(providerId: string): Promise<ProviderRuntimeSnapshot>;
  publish(): Promise<void>;
  discover?(providerId: string): Promise<void>;
  attachHooks?(adapter: RuntimePoolAdapter): void;
  onFailure?(providerId: string, stage: ReconcileStage): void;
}

export interface ProviderRuntimeResult {
  /** Local reconciliation completed; this is not proof of upstream health. */
  ready: boolean;
  keyCount: number;
  stage?: ReconcileStage;
}

// Each server/registry owns its own queues; no cross-server or global-ID lock.
const runtimeOwnership = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Serialize the whole read/initialize/restore operation, not only publication. */
export function withProviderRuntimeOwnership<T>(
  scope: object, providerId: string, work: () => Promise<T>,
): Promise<T> {
  let pending = runtimeOwnership.get(scope);
  if (!pending) {
    pending = new Map();
    runtimeOwnership.set(scope, pending);
  }
  const queue = pending;
  const previous = queue.get(providerId);
  const next = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(work);
  queue.set(providerId, next);
  void next.finally(() => {
    if (queue.get(providerId) === next) queue.delete(providerId);
  }).catch(() => undefined);
  return next;
}

export function createProviderRuntimeReconciler(deps: ProviderRuntimeDependencies) {
  const pending = new Map<string, Promise<ProviderRuntimeResult>>();
  const hooked = new WeakSet<RuntimePoolAdapter>();

  function reportFailure(providerId: string, stage: ReconcileStage): void {
    try { deps.onFailure?.(providerId, stage); }
    catch { /* Failure observers must not leak private exception details. */ }
  }

  async function run(providerId: string): Promise<ProviderRuntimeResult> {
    return withProviderRuntimeOwnership(deps.ownershipScope ?? pending, providerId, async () => {
      let stage: ReconcileStage = 'credentials';
      let keyCount = 0;
      try {
        const snapshot = await deps.load(providerId);
        const keys = [...new Set(snapshot.keys.filter(Boolean))];
        keyCount = keys.length;
        stage = 'initialize';
        await snapshot.initialize();
        // initialize may rebuild a singleton or ambient pool: the vault wins last.
        snapshot.adapter.setKeys(keys);
        if (!hooked.has(snapshot.adapter)) {
          deps.attachHooks?.(snapshot.adapter);
          hooked.add(snapshot.adapter);
        }
        if (snapshot.requiresCredential && !keys.length && !snapshot.hasAccessToken) {
          stage = 'publish';
          await deps.publish();
          reportFailure(providerId, 'credentials');
          return { ready: false, keyCount, stage: 'credentials' };
        }
        stage = 'discovery';
        try {
          await deps.discover?.(providerId);
        } catch {
          // Discovery is optional evidence, not serving health: a listing
          // failure must not suppress republication of the unchanged,
          // previously serving candidates, and a republication failure
          // must not mask the discovery stage.
          try { await deps.publish(); } catch { /* discovery stage preserved below */ }
          reportFailure(providerId, 'discovery');
          return { ready: false, keyCount, stage: 'discovery' };
        }
        stage = 'publish';
        await deps.publish();
        return { ready: true, keyCount };
      } catch {
        // Never propagate upstream errors that may contain credential material.
        reportFailure(providerId, stage);
        return { ready: false, keyCount, stage };
      }
    });
  }

  return function reconcile(providerId: string): Promise<ProviderRuntimeResult> {
    const previous = pending.get(providerId);
    const next = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(() => run(providerId));
    pending.set(providerId, next);
    void next.finally(() => {
      if (pending.get(providerId) === next) pending.delete(providerId);
    }).catch(() => undefined);
    return next;
  };
}
