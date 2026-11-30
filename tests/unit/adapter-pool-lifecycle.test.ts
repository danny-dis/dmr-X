import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedRequest } from '@dmr-x/core';

const quota = vi.hoisted(() => ({ pick: vi.fn(), register: vi.fn(), track: vi.fn(), learn: vi.fn(), loaded: [] as string[] }));
vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: quota.pick, registerKeys: quota.register, loadKeys: () => quota.loaded },
  supportsRateLimitHeaders: () => true,
  getRateLimitTracker: () => ({ trackResponse: quota.track, learnLimitFromError: quota.learn }),
  parseLimitFromError: () => ({ limit: 12, axis: 'requests' }),
}));
vi.mock('../../services/quota/src/rate-limit-tracker.js', () => ({ getRateLimitTracker: () => ({ getKeysWithQuota: () => [] }) }));
import { CohereAdapter } from '../../services/adapters/src/cohere/cohere.adapter.js';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { KeyRotationService } from '../../services/quota/src/key-rotation.service.js';

const A = 'fixture-account-A';
const B = 'fixture-account-B';
const C = 'fixture-account-C';
const request: UnifiedRequest = { modality: 'llm', model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }], metadata: {} };
function intercept(cohere: boolean, status = 200) {
  const seen: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (req: Request) => {
    seen.push(req.headers.get('Authorization') ?? '');
    return new Response(JSON.stringify(status === 200 ? cohere
      ? { message: { content: [{ type: 'text', text: 'ok' }] } }
      : { choices: [{ message: { role: 'assistant', content: 'ok' } }] } : { error: 'fixture rejection' }), { status });
  }));
  return seen;
}
beforeEach(() => { quota.pick.mockReturnValue(A); quota.loaded = []; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

for (const cohere of [true, false]) {
  describe(cohere ? 'Cohere pool lifecycle' : 'Generic pool lifecycle', () => {
    const create = () => cohere ? new CohereAdapter() : new GenericOpenAIAdapter('fixture-provider');
    it.each([{ pool: [C] }, { pool: [] as string[] }, { pool: [C, C, '', B] }])('replacement synchronizes outbound credentials and config: $pool', async ({ pool }) => {
      const adapter = create();
      await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: A });
      adapter.setKeys([A, B]);
      adapter.setKeys(pool);
      const seen = intercept(cohere);
      await adapter.execute(request);
      const expected = pool[0] ?? '';
      expect(seen).toEqual([expected ? `Bearer ${expected}` : '']);
      expect((adapter as any).config.apiKey).toBe(expected);
      expect(quota.register).toHaveBeenLastCalledWith(adapter.providerId, [...new Set(pool.filter(Boolean))]);
      expect((adapter as any).configuredKey).toBe(expected);
      if (!cohere) {
        expect((adapter as any).apiKey).toBe(expected);
        expect((adapter as any).apiKeys).toEqual([...new Set(pool.filter(Boolean))]);
      }
    });
    it('reinitialization discards the previous pool', async () => {
      const adapter = create();
      await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: A });
      adapter.setKeys([A, B]);
      await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: C });
      const seen = intercept(cohere);
      await adapter.execute(request);
      expect(seen).toEqual([`Bearer ${C}`]);
    });
    it('repeated initialization and pool replacement install quota hooks once', async () => {
      const adapter = create();
      await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: A });
      adapter.setKeys([A, B]);
      adapter.setKeys([A, B]);
      adapter.enableRateLimitTracking();
      await adapter.initialize({ baseUrl: 'https://offline.invalid/v2', apiKey: C });
      intercept(cohere);
      await adapter.execute(request);
      expect(quota.track).toHaveBeenCalledTimes(1);
      expect(quota.track.mock.calls[0][0].keyId).toBe(C);
      intercept(cohere, 400);
      await expect(adapter.execute(request)).rejects.toBeInstanceOf(Error);
      expect(quota.learn).toHaveBeenCalledTimes(1);
      expect(quota.learn.mock.calls[0][0].keyId).toBe(C);
    });
  });
}

describe('rotation registration lifecycle', () => {
  it('empty replacement clears keys, cursor, metadata and historical selections', () => {
    const service = new KeyRotationService();
    service.setStrategy('round-robin');
    service.registerKeys('fixture-provider', [A, B]);
    service.getNextKey('fixture-provider');
    service.registerKeys('fixture-provider', []);
    expect(service.getAllKeys('fixture-provider')).toEqual([]);
    expect(service.getNextKey('fixture-provider')).toBeNull();
    expect((service as any).keyMetadata.has('fixture-provider')).toBe(false);
    expect((service as any).currentIndex.has('fixture-provider')).toBe(false);
    expect((service as any).selectionCounts.has('fixture-provider')).toBe(false);
  });
  it('changed pools replace metadata and statistics but identical pools preserve the cursor', () => {
    const service = new KeyRotationService();
    service.setStrategy('round-robin');
    service.registerKeys('fixture-provider', [A, A, '', B]);
    expect(service.getNextKey('fixture-provider')).toBe(A);
    service.registerKeys('fixture-provider', [A, B]);
    expect(service.getNextKey('fixture-provider')).toBe(B);
    service.registerKeys('fixture-provider', [A]);
    expect(service.getRotationStats()[0].selections[0].count).toBe(0);
    expect((service as any).keyMetadata.get('fixture-provider')).toHaveLength(1);
  });
});
