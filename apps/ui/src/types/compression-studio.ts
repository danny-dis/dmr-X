export type CompressionEngineKind = 'headroom' | 'rtk' | 'caveman' | 'comment-strip' | 'auto';
export interface CompressionStage {
  name: string;
  engine: Exclude<CompressionEngineKind, 'auto' | 'headroom'>;
  tokensIn: number;
  tokensOut: number;
  dropped: number;
  kept: number;
  outputSnippet: string;
  applied: boolean;
}
export interface CompressionPreview {
  engine: CompressionEngineKind;
  resolvedEngines: CompressionStage['engine'][];
  stages: CompressionStage[];
  input: string;
  output: string;
  originalTokens: number;
  compressedTokens: number;
  saved: number;
  ratio: number;
  tokenBasis: 'characters-divided-by-four';
  skipped: 'below-threshold' | null;
}
export interface CompressionPreviewInput {
  text: string;
  engine?: CompressionEngineKind;
  minTokensToCompress?: number;
  rtkOptions?: { maxRepeated?: number; maxItems?: number; trimWhitespace?: boolean; collapseBlankLines?: boolean };
  cavemanOptions?: { allowLossy?: boolean; preserveTechnical?: boolean; aggressiveness?: number; maxLineLength?: number };
  commentStripOptions?: { removeSingleLine?: boolean; removeMultiLine?: boolean; removeDocblocks?: boolean; language?: string };
}
export interface BudgetMeasurement {
  id: string;
  providerId: string;
  unit: string;
  scope: string;
  remaining: number | null;
  limit: number | null;
  resetAtMs: number | null;
  observedAtMs: number;
  state: string;
  modelCount: number;
  source: 'quota-vector' | 'response-headers';
}
export interface BudgetProvider {
  id: string;
  name: string;
  healthy: boolean;
  modelCount: number;
  freeTier: 'catalog-listed' | 'not-listed' | 'unknown';
  monthlyTokenEstimate: number | null;
  budgetBasis: 'largest-model-estimate-not-additive' | 'unknown';
  pooling: 'explicit-quota-pools' | 'unknown';
  termsRisk: 'unverified';
}
export interface BudgetPresentation {
  generatedAtMs: number;
  monthlyEntitlementTokens: null;
  providers: BudgetProvider[];
  pools: BudgetMeasurement[];
  unpooledObservations: BudgetMeasurement[];
  truncated: boolean;
}
