export interface DiscoveryMetadata {
  modelId: string;
  displayName?: string;
  modality?: string;
  capabilities?: readonly string[];
  specializations?: readonly string[];
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  inputCostPer1M?: number | null;
  outputCostPer1M?: number | null;
  costPerImage?: number | null;
  is_active?: number;
  operator_disabled?: number;
}

function price(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Read raw discovery pricing before legacy normalizers can erase unknowns. */
export function readDiscoveryPricing(raw: unknown) {
  const model = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const source = model.pricing ?? model.effective_pricing;
  const p = source && typeof source === 'object' ? source as Record<string, unknown> : {};
  const perMillion = (direct: unknown, perToken: unknown): number | null => {
    if (direct !== undefined) return price(direct);
    const n = price(perToken);
    return n === null ? null : price(n * 1_000_000);
  };
  return {
    inputCostPer1M: perMillion(p.input_per_1m ?? p.prompt_per_1m, p.input ?? p.prompt),
    outputCostPer1M: perMillion(p.output_per_1m ?? p.completion_per_1m, p.output ?? p.completion),
    costPerImage: price(p.image ?? p.per_image),
  };
}

export function mergeDiscoveryMetadata<T extends DiscoveryMetadata = DiscoveryMetadata>(
  discovered: DiscoveryMetadata,
  catalog?: Partial<DiscoveryMetadata>,
  existing?: T,
) {
  if (!discovered.modelId || (existing && existing.modelId !== discovered.modelId)
    || (catalog?.modelId && catalog.modelId !== discovered.modelId)) {
    throw new Error('Discovery metadata must refer to the same model');
  }
  const mergedPrice = (field: 'inputCostPer1M' | 'outputCostPer1M' | 'costPerImage') =>
    price(existing?.[field]) ?? price(discovered[field]) ?? price(catalog?.[field]);
  return {
    ...discovered,
    ...existing,
    displayName: existing?.displayName ?? discovered.displayName ?? catalog?.displayName ?? discovered.modelId,
    modality: existing?.modality ?? discovered.modality ?? catalog?.modality ?? 'llm',
    capabilities: [...new Set([
      ...existing?.capabilities ?? [], ...discovered.capabilities ?? [], ...catalog?.capabilities ?? [],
    ])],
    specializations: [...new Set([
      ...existing?.specializations ?? [], ...discovered.specializations ?? [], ...catalog?.specializations ?? [],
    ])],
    contextWindow: existing?.contextWindow ?? discovered.contextWindow ?? catalog?.contextWindow ?? null,
    maxOutputTokens: existing?.maxOutputTokens ?? discovered.maxOutputTokens ?? catalog?.maxOutputTokens ?? null,
    inputCostPer1M: mergedPrice('inputCostPer1M'),
    outputCostPer1M: mergedPrice('outputCostPer1M'),
    costPerImage: mergedPrice('costPerImage'),
    operator_disabled: existing?.operator_disabled ?? 0,
    is_active: existing?.operator_disabled ? 0 : existing?.is_active ?? 1,
  };
}
