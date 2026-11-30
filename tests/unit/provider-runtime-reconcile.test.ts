import { describe, expect, it, vi } from 'vitest';
import { createProviderRuntimeReconciler } from '../../apps/gateway/src/lib/provider-runtime-reconcile.js';

function fixture() {
  let vault = ['first', 'second'];
  let pool = ['stale'];
  const adapter = { setKeys: (keys: string[]) => { pool = [...keys]; } };
  const initialize = vi.fn(async () => { pool = [vault[0] ?? '']; });
  const publish = vi.fn(async () => {});
  const attachHooks = vi.fn();
  const load = vi.fn(async () => ({ adapter, initialize, keys: [...vault], requiresCredential: true }));
  return { adapter, initialize, publish, attachHooks, load,
    setVault: (keys: string[]) => { vault = keys; }, pool: () => pool };
}

describe('provider runtime reconciliation', () => {
  it('replaces the complete pool after initialize on add, edit, delete and singleton', async () => {
    const f = fixture();
    const reconcile = createProviderRuntimeReconciler(f);
    for (const keys of [['first', 'second'], ['first', 'second', 'third'], ['edited', 'second'], ['second']]) {
      f.setVault(keys);
      expect(await reconcile('p')).toEqual({ ready: true, keyCount: keys.length });
      expect(f.pool()).toEqual(keys);
    }
    expect(f.attachHooks).toHaveBeenCalledTimes(1);
  });

  it('clears an empty vault and does not claim a keyed provider is ready', async () => {
    const f = fixture();
    const reconcile = createProviderRuntimeReconciler(f);
    await reconcile('p');
    f.setVault([]);
    expect(await reconcile('p')).toEqual({ ready: false, keyCount: 0, stage: 'credentials' });
    expect(f.pool()).toEqual([]);
    expect(f.publish).toHaveBeenCalledTimes(2);
  });

  it('allows explicitly keyless and OAuth providers without inventing an API key', async () => {
    for (const metadata of [{ requiresCredential: false }, { requiresCredential: true, hasAccessToken: true }]) {
      const f = fixture();
      f.setVault([]);
      const load = async () => ({ ...await f.load(), ...metadata });
      expect(await createProviderRuntimeReconciler({ ...f, load })('p')).toEqual({ ready: true, keyCount: 0 });
      expect(f.pool()).toEqual([]);
    }
  });

  it('reports initialization failure truthfully without publishing readiness or leaking errors', async () => {
    const f = fixture();
    f.initialize.mockRejectedValue(new Error('secret upstream credential'));
    const onFailure = vi.fn();
    const result = await createProviderRuntimeReconciler({ ...f, onFailure })('p');
    expect(result).toEqual({ ready: false, keyCount: 2, stage: 'initialize' });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.attachHooks).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith('p', 'initialize');
  });

  it('publishes only after delayed discovery completes', async () => {
    const f = fixture();
    let finish!: () => void;
    const discovered = new Promise<void>((resolve) => { finish = resolve; });
    const discover = vi.fn(() => discovered);
    const pending = createProviderRuntimeReconciler({ ...f, discover })('p');
    await vi.waitFor(() => expect(discover).toHaveBeenCalledWith('p'));
    expect(f.publish).not.toHaveBeenCalled();
    finish();
    expect((await pending).ready).toBe(true);
    expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it('serializes same-provider mutations and reads the vault inside the queue', async () => {
    const f = fixture();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const discover = vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(undefined);
    const reconcile = createProviderRuntimeReconciler({ ...f, discover });
    const first = reconcile('p');
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    f.setVault(['replacement']);
    const second = reconcile('p');
    expect(f.load).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, second]);
    expect(f.pool()).toEqual(['replacement']);
  });

  it('does not leak an observer exception from a failed reconciliation', async () => {
    const f = fixture();
    f.initialize.mockRejectedValue(new Error('failed'));
    const reconcile = createProviderRuntimeReconciler({ ...f, onFailure: () => { throw new Error('private observer detail'); } });
    await expect(reconcile('p')).resolves.toEqual({ ready: false, keyCount: 2, stage: 'initialize' });
  });

  it('deduplicates full vault pools without mutating their source snapshot', async () => {
    const f = fixture();
    f.setVault(['first', 'first', '', 'second']);
    expect(await createProviderRuntimeReconciler(f)('p')).toEqual({ ready: true, keyCount: 2 });
    expect(f.pool()).toEqual(['first', 'second']);
  });

  it.each(['load', 'discovery', 'publish'] as const)('reports %s failures and permits a later retry', async (stage) => {
    const f = fixture();
    const discover = vi.fn(async () => {});
    if (stage === 'load') f.load.mockRejectedValueOnce(new Error('failed'));
    if (stage === 'discovery') discover.mockRejectedValueOnce(new Error('failed'));
    if (stage === 'publish') f.publish.mockRejectedValueOnce(new Error('failed'));
    const reconcile = createProviderRuntimeReconciler({ ...f, discover });
    expect(await reconcile('p')).toMatchObject({ ready: false, stage: stage === 'load' ? 'credentials' : stage });
    expect((await reconcile('p')).ready).toBe(true);
  });
});
