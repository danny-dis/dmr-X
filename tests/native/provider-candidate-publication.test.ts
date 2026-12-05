import { expect, test } from 'bun:test';
import { createCandidatePublisher } from '../../apps/gateway/src/lib/candidate-publication.js';
import { createProviderRuntimeReconciler } from '../../apps/gateway/src/lib/provider-runtime-reconcile.js';

for (const stage of ['load', 'prepare', 'install'] as const) {
  test(`candidate ${stage} failure rejects, clears stale candidates, and cannot report ready`, async () => {
    let installed = ['stale-denied-provider'];
    const publish = createCandidatePublisher<string>({
      load: async () => {
        if (stage === 'load') throw new Error('private registry failure');
        return ['new-provider'];
      },
      prepare: () => { if (stage === 'prepare') throw new Error('private rate-limit failure'); },
      install: candidates => {
        if (stage === 'install' && candidates.length) throw new Error('private router failure');
        installed = candidates;
      },
      onFailure: () => { throw new Error('private observer failure'); },
    });
    const reconcile = createProviderRuntimeReconciler({
      load: async () => ({ adapter: { setKeys() {} }, initialize: async () => {}, keys: ['fixture'], requiresCredential: true }),
      publish,
    });
    expect(await reconcile('fixture-provider')).toEqual({ ready: false, keyCount: 1, stage: 'publish' });
    expect(installed).toEqual([]);
    await expect(publish()).rejects.toThrow('Candidate publication failed');
  });
}

test('candidate publication serializes refreshes and recovers after failure', async () => {
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const installed: string[][] = [];
  const publish = createCandidatePublisher<string>({
    load: async () => {
      reads++;
      if (reads === 1) { await gate; throw new Error('private read failure'); }
      return ['allowed-provider'];
    },
    prepare: () => {},
    install: candidates => { installed.push(candidates); },
  });
  const first = publish();
  const observedFailure = first.catch(() => undefined);
  const second = publish();
  await Promise.resolve();
  await Promise.resolve();
  expect(reads).toBe(1);
  release();
  await observedFailure;
  await second;
  expect(installed).toEqual([[], ['allowed-provider']]);
});

test('candidate publication accepts synchronous snapshots and prepares before installation', async () => {
  const snapshot = [{ providerId: 'fixture-provider', modelId: 'fixture-model' }];
  const events: string[] = [];
  const publish = createCandidatePublisher({
    load: () => { events.push('load'); return snapshot; },
    prepare: candidates => {
      expect(candidates[0].providerId).toBe('fixture-provider');
      events.push('prepare');
    },
    install: candidates => {
      expect(candidates).toBe(snapshot);
      events.push('install');
    },
  });
  await publish();
  expect(events).toEqual(['load', 'prepare', 'install']);
});
