import { afterAll, afterEach, expect, test } from 'bun:test';
import { setImmediate as drainedTurn } from 'node:timers/promises';
import { appFixture, catalog, db, key, reset, state, wrapper } from './fixtures/boot-admin-fixture-v2.js';
import { compileBootClosures, barrier, bounded } from './fixtures/boot-source-closures-v2.js';
import { createCandidatePublisher } from '../../apps/gateway/src/lib/candidate-publication.js';
import { createProviderRuntimeReconciler } from '../../apps/gateway/src/lib/provider-runtime-reconcile.js';
// This existing module is also used by the registered actual admin routes.
const { loadAllActiveProviderKeys, loadActiveProviderCredential } = await import('../../apps/gateway/src/routes/admin.routes.js');

// Run this selection in its OWN Bun process: the existing admin fixture installs
// module mocks. No outbound adapter, discovery, timers, DB singleton or listener.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
afterAll(() => db.close());

async function fixture() {
  reset();
  key('default', 'revoked-A'); key('other', 'current-B');
  db.exec("UPDATE providers SET api_key_ref='INCEPTION_API_KEY',is_healthy=0,consecutive_failures=7 WHERE id='p1'");
  const app = await appFixture();
  const registry = (app as any).adapterRegistry;
  // These cases isolate ownership, not serving-breaker policy. Boot baseline
  // must reach its actual initialization body rather than being hidden by get().
  registry.get = registry.peek;
  state.pool = ['revoked-A', 'current-B'];
  const adapter = registry.peek('inception');
  const bootBeforeProviders = barrier();
  const publications: string[][] = [];
  const boot = compileBootClosures({
    db: wrapper, adapterRegistry: registry, PROVIDER_CATALOG: catalog,
    process: { env: {} }, createCandidatePublisher,
    encrypt: (value: string) => `fixture:${value}`,
    decrypt: (value: string) => value.replace(/^fixture:/, ''),
    decryptConfigApiKey: (config: any) => { if (typeof config.apiKey === 'string') config.apiKey = config.apiKey.replace(/^fixture:/, ''); },
    loadAllActiveProviderKeys, loadActiveProviderCredential,
    registryService: { getCandidates: () => [{ providerId:'p1', modelId:'fixture-model',freeTierMetadata:{rateLimits:{rpm:1}} }] },
    router: { setCandidates: () => { publications.push([...state.pool]); } },
    getRateLimitService: () => ({ setConfig: () => {}, mergeLearnedLimits: () => {} }),
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    autoRegisterProviders: async () => [], syncClassifications: () => {}, classifyFreeProviderModels: () => {},
    discoverMissingModels: async () => 0, enrichExistingModels: async () => 0,
    repairModelProfiles: async () => { bootBeforeProviders.resolve(); return 0; },
    setInterval: () => 0,
  });
  // Admin calls the same actual canonical publisher closure as boot.
  (app as any).refreshCandidates = boot.refreshCandidates;
  const restore = wrapper.prepare;
  const persisted = barrier();
  wrapper.prepare = (sql: string) => {
    const statement = restore(sql);
    if (!sql.startsWith('UPDATE provider_keys SET')) return statement;
    return new Proxy(statement, { get(target, property) {
      const member = Reflect.get(target, property, target);
      if (property === 'run') return (...args: any[]) => {
        const result = member.apply(target, args);
        persisted.resolve(); // after the REAL production route's durable SQL.
        return result;
      };
      return typeof member === 'function' ? member.bind(target) : member;
    } });
  };
  const outstanding: Promise<unknown>[] = [];
  cleanup.push(async () => {
    await Promise.allSettled(outstanding); await boot.drain();
    wrapper.prepare = restore; await app.close();
  });
  function disable() {
    const response = Promise.resolve(app.inject({ method:'PUT',url:'/admin/providers/p1/keys/default',payload:{is_active:false} }));
    outstanding.push(response); return response;
  }
  return { app, registry, adapter, boot, publications, persisted, bootBeforeProviders, outstanding, disable };
}

for (const result of ['success', 'mutate-then-reject'] as const) {
  test(`boot-first/${result}: completed admin disable cannot be undone by a late boot continuation`, async () => {
    const f = await fixture();
    const entered = barrier(); const release = barrier();
    let initializes = 0; let adminCompleted = false;
    f.registry.initialize = async (_name: string, config: {apiKey?: string}) => {
      const call = ++initializes;
      if (call === 1) {
        entered.resolve(); await release.promise;
        // GENUINE late mutation: this happens AFTER the admin SQL commit (and,
        // on an unowned baseline, AFTER admin response). Rejection is post-mutate.
        state.pool = [config.apiKey || 'ambient-from-boot'];
        if (result === 'mutate-then-reject') throw new Error('fixture private partial initialization');
      } else state.pool = config.apiKey ? [config.apiKey] : [];
    };
    const background = f.boot.run(); f.outstanding.push(background);
    let admin: ReturnType<typeof f.disable> | undefined;
    let completedWhileBootHeld = false;
    try {
      await bounded(entered.promise);
      admin = f.disable().then(response => { adminCompleted = true; return response; });
      await bounded(f.persisted.promise);
      expect(db.query("SELECT is_active FROM provider_keys WHERE id='default'").get()).toEqual({is_active:0});
      // Explicit event-loop drain: all admin fixture operations other than the
      // owned init gate are already-resolved promises/local SQL, with no timers.
      // This is not a forty-microtask guess or a time-based sleep/poll.
      await drainedTurn();
      completedWhileBootHeld = adminCompleted;
    } finally {
      release.resolve();
      await Promise.allSettled([background, ...(admin ? [admin] : [])]);
    }
    await background;
    const response = await admin!;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({persisted:true,runtime:{ready:true,keyCount:1}});
    // Both observations matter: exclusion of overlapping reconciliation AND
    // final serving state after ALL actual boot/admin promises have drained.
    expect(completedWhileBootHeld).toBe(false);
    expect(initializes).toBe(2);
    expect(state.pool).toEqual(['current-B']);
    expect(f.publications.length).toBeGreaterThan(0);
    expect(f.publications.at(-1)).toEqual(['current-B']);
  });
}

test('admin-first: boot waits before reading credentials/resolving its current adapter', async () => {
  const f = await fixture();
  const entered = barrier(); const release = barrier();
  let initializes = 0; let overlapped = false;
  let held = true;
  f.registry.initialize = async (_name: string, config: {apiKey?: string}) => {
    if (++initializes === 1) { entered.resolve(); await release.promise; }
    else if (held) overlapped = true;
    state.pool = config.apiKey ? [config.apiKey] : [];
  };
  const admin = f.disable();
  let background: Promise<unknown> | undefined;
  try {
    await bounded(entered.promise);
    background = f.boot.run(); f.outstanding.push(background);
    await bounded(f.bootBeforeProviders.promise);
    await drainedTurn();
  } finally {
    held = false; release.resolve();
    await Promise.allSettled([admin, ...(background ? [background] : [])]);
  }
  await admin; await background;
  expect(overlapped).toBe(false);
  expect(initializes).toBe(2);
  expect(state.pool).toEqual(['current-B']);
});

test('a current adapter installed by admin while boot is queued is the one boot reconciles', async () => {
  const f = await fixture();
  const entered = barrier(); const release = barrier();
  let current = f.adapter;
  let obsoleteWrites = 0;
  let newWrites = 0;
  const next = { setKeys: (keys: string[]) => { newWrites++; state.pool = [...keys]; } };
  const oldSet = current.setKeys;
  current.setKeys = (keys: string[]) => { if (current !== f.adapter) obsoleteWrites++; oldSet(keys); };
  f.registry.peek = () => current;
  f.registry.get = () => current;
  let calls = 0;
  f.registry.initialize = async (_name: string, config: {apiKey?: string}) => {
    if (++calls === 1) { entered.resolve(); await release.promise; }
    state.pool = config.apiKey ? [config.apiKey] : [];
  };
  const admin = f.disable();
  let background: Promise<unknown> | undefined;
  try {
    await bounded(entered.promise);
    background = f.boot.run(); f.outstanding.push(background);
    await bounded(f.bootBeforeProviders.promise); await drainedTurn();
    // Replacement occurs under the currently held admin ownership, before boot
    // may enter. No real network/discovery/lifecycle ownership claim is implied.
    current = next;
  } finally {
    release.resolve(); await Promise.allSettled([admin, ...(background ? [background] : [])]);
  }
  await admin; await background;
  // The admin snapshot may finish its own old-adapter restoration once. Boot
  // must NOT have captured or mutated that instance before ownership acquisition.
  expect(obsoleteWrites).toBe(1);
  expect(newWrites).toBe(2);
  expect(state.pool).toEqual(['current-B']);
});

test('actual reconciler ownership is shared across factories but isolated by provider and registry', async () => {
  const scope = {}; const otherScope = {};
  const entered = barrier(); const release = barrier();
  let secondEntered = false;
  const pool: string[] = [];
  const adapter = { setKeys: (keys: string[]) => { pool.splice(0,pool.length,...keys); } };
  const first = createProviderRuntimeReconciler({
    ...{ ownershipScope: scope },
    load: async () => { entered.resolve(); await release.promise; return { adapter,keys:['A'],requiresCredential:true,initialize:async()=>{} }; },
    publish: async () => {},
  });
  const second = createProviderRuntimeReconciler({
    ...{ ownershipScope: scope },
    load: async (id) => {
      if (id === 'p1') secondEntered=true;
      return {adapter:id === 'p1' ? adapter : {setKeys:()=>{}},keys:['B'],requiresCredential:true,initialize:async()=>{}};
    },
    publish: async () => {},
  });
  const independent = createProviderRuntimeReconciler({
    ...{ ownershipScope: otherScope },
    load: async () => ({adapter:{setKeys:()=>{}},keys:[],requiresCredential:false,initialize:async()=>{}}),
    publish: async () => {},
  });
  const a = first('p1'); let b: ReturnType<typeof second> | undefined;
  const operations: Promise<unknown>[] = [a];
  let overlap = false;
  try {
    await bounded(entered.promise); b=second('p1'); operations.push(b);
    // If the queue was accidentally global rather than provider+registry-scoped,
    // these controls could not complete while p1 is held.
    const otherProvider = second('p2'); operations.push(otherProvider);
    expect((await bounded(otherProvider)).ready).toBe(true);
    const otherRegistry = independent('p1'); operations.push(otherRegistry);
    expect((await bounded(otherRegistry)).ready).toBe(true);
    await drainedTurn(); overlap=secondEntered;
  } finally { release.resolve(); await Promise.allSettled(operations); }
  await a; await b;
  expect(overlap).toBe(false); expect(pool).toEqual(['B']);
});
