import { describe, expect, it } from 'vitest';
import { mergeDiscoveryMetadata, readDiscoveryPricing } from '../../apps/gateway/src/lib/provider-discovery-reconcile.js';

describe('provider discovery reconciliation metadata', () => {
  it('unions catalog capabilities with partial discovery capabilities', () => {
    const merged = mergeDiscoveryMetadata({ modelId: 'mercury3', capabilities: ['streaming'] }, {
      capabilities: ['tool_use', 'streaming'], contextWindow: 1_000_000, inputCostPer1M: 0,
    });
    expect(merged.capabilities).toEqual(['streaming', 'tool_use']);
    expect(merged.contextWindow).toBe(1_000_000);
    expect(merged.inputCostPer1M).toBe(0);
    expect(merged.outputCostPer1M).toBeNull();
  });

  it('preserves explicit zero, but never treats missing or invalid prices as free', () => {
    expect(readDiscoveryPricing({})).toEqual({ inputCostPer1M: null, outputCostPer1M: null, costPerImage: null });
    expect(readDiscoveryPricing({ pricing: { prompt: '0', completion: '0.000002', image: '-1' } }))
      .toEqual({ inputCostPer1M: 0, outputCostPer1M: 2, costPerImage: null });
    for (const value of ['', '   ', 'garbage', -1, Infinity, null, false]) {
      expect(readDiscoveryPricing({ pricing: { input_per_1m: value } }).inputCostPer1M).toBeNull();
    }
    expect(mergeDiscoveryMetadata({ modelId: 'new' }).inputCostPer1M).toBeNull();
  });

  it('does not overwrite curation, revive disabled models, or reset operator flags', () => {
    const existing = { modelId: 'mercury2', displayName: 'Retired', contextWindow: 99, capabilities: ['tool_use'],
      inputCostPer1M: 7, is_active: 0, operator_disabled: 1, quality_score: 0.9 };
    const merged = mergeDiscoveryMetadata({ modelId: 'mercury2', displayName: 'New name', contextWindow: 1_000_000,
      capabilities: ['streaming'], inputCostPer1M: 0 }, undefined, existing);
    expect(merged).toMatchObject({ displayName: 'Retired', contextWindow: 99, inputCostPer1M: 7,
      is_active: 0, operator_disabled: 1, quality_score: 0.9, capabilities: ['tool_use', 'streaming'] });
    expect(mergeDiscoveryMetadata({ modelId: 'mercury2.5' }, undefined, { modelId: 'mercury2.5', is_active: 0 }).is_active).toBe(0);
    expect(mergeDiscoveryMetadata({ modelId: 'mercury3' }).is_active).toBe(1);
    expect(mergeDiscoveryMetadata({ modelId: 'decide' }, undefined,
      { modelId: 'decide', is_active: 1, operator_disabled: 1 }).is_active).toBe(0);
  });

  it('rejects metadata from another model and does not mutate inputs', () => {
    const discovered = { modelId: 'mercury3', capabilities: ['streaming'] };
    expect(() => mergeDiscoveryMetadata(discovered, undefined, { modelId: 'mercury2' })).toThrow();
    mergeDiscoveryMetadata(discovered, { capabilities: ['tool_use'] });
    expect(discovered.capabilities).toEqual(['streaming']);
  });
});
