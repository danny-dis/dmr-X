import { compressRTK, type RTKOptions } from './engines/rtk.js';
import { compressCaveman, type CavemanOptions } from './engines/caveman.js';
import { stripComments, type CommentStripOptions } from './engines/comment-stripper.js';

export type PreviewEngine = 'auto' | 'rtk' | 'caveman' | 'comment-strip' | 'headroom';
type LocalEngine = Exclude<PreviewEngine, 'auto' | 'headroom'>;
export interface PreviewOptions {
  engine?: PreviewEngine;
  minTokensToCompress?: number;
  rtkOptions?: RTKOptions;
  cavemanOptions?: CavemanOptions;
  commentStripOptions?: CommentStripOptions;
}
export interface CompressionStage {
  name: string;
  engine: LocalEngine;
  tokensIn: number;
  tokensOut: number;
  dropped: number;
  kept: number;
  outputSnippet: string;
  applied: boolean;
}
export interface CompressionPreview {
  engine: PreviewEngine;
  resolvedEngines: LocalEngine[];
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

const estimate = (text: string) => Math.ceil(text.length / 4);
const labels: Record<LocalEngine, string> = {
  rtk: 'RTK · Dedupe + Collapse',
  caveman: 'Caveman · Terse',
  'comment-strip': 'Comment strip',
};

export function resolvePreviewEngines(input: string, engine: PreviewEngine): LocalEngine[] {
  if (engine === 'headroom') throw new Error('Headroom preview is unavailable; choose a local engine. No remote request was made.');
  if (engine !== 'auto') return [engine];
  const hasCode = /```[\s\S]*?```/.test(input) || /^\s*(import|export|const|let|var|function|class|def|fn)\s+/m.test(input);
  const hasJSON = /^\s*[[{]/.test(input) && /[\]}]\s*$/.test(input);
  const isCommandOutput = /^\s*(total|drwx|dr-x|-rw|npm|git|ls|cat|grep)/m.test(input);
  if (isCommandOutput || (hasJSON && estimate(input) > 200)) return ['rtk'];
  if (hasCode) return ['comment-strip'];
  return ['caveman'];
}

// Scratch text only: does not read config, persist originals, or change live prompt eligibility.
export function previewCompression(input: string, options: PreviewOptions = {}): CompressionPreview {
  const engine = options.engine ?? 'auto';
  const engines = resolvePreviewEngines(input, engine);
  const originalTokens = estimate(input);
  const belowThreshold = originalTokens < (options.minTokensToCompress ?? 100);
  const resolvedEngines = belowThreshold ? [] : engines;
  const stages: CompressionStage[] = [];
  let current = input;
  for (const selected of resolvedEngines) {
    const tokensIn = estimate(current);
    const result = selected === 'rtk' ? compressRTK(current, options.rtkOptions)
      : selected === 'caveman' ? compressCaveman(current, options.cavemanOptions)
      : stripComments(current, options.commentStripOptions);
    // Dedupe markers can expand tiny inputs. Never report savings for expansion.
    const applied = result.compressed.length <= current.length;
    if (applied) current = result.compressed;
    const tokensOut = estimate(current);
    stages.push({ name: labels[selected], engine: selected, tokensIn, tokensOut,
      dropped: tokensIn - tokensOut, kept: tokensOut,
      outputSnippet: current.slice(0, 400), applied });
  }
  const compressedTokens = estimate(current);
  const saved = originalTokens - compressedTokens;
  return { engine, resolvedEngines, stages, input, output: current,
    originalTokens, compressedTokens, saved,
    ratio: originalTokens > 0 ? saved / originalTokens : 0,
    tokenBasis: 'characters-divided-by-four', skipped: belowThreshold ? 'below-threshold' : null };
}
