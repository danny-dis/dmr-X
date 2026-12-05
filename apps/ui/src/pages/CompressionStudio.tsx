import { useMutation } from '@tanstack/react-query';
import * as React from 'react';
import { Button } from '@/components/primitives/Button';
import { Card } from '@/components/primitives/Card';
import { compressionStudioClient } from '@/lib/compression-studio-client';
import type { CompressionEngineKind } from '@/types/compression-studio';

const SAMPLE = 'git status\n' + 'unchanged repeated diagnostic line\n'.repeat(12);
const ENGINES: Array<[CompressionEngineKind, string]> = [
  ['auto', 'Auto (local)'], ['rtk', 'RTK'], ['caveman', 'Caveman'], ['comment-strip', 'Comment strip'],
];

export function CompressionStudio() {
  const [text, setText] = React.useState(SAMPLE);
  const [engine, setEngine] = React.useState<CompressionEngineKind>('auto');
  const [minTokens, setMinTokens] = React.useState(100);
  const preview = useMutation({ mutationFn: compressionStudioClient.preview });
  const result = preview.data;
  const pending = preview.isPending;
  const invalidate = () => preview.reset();
  return (
    <Card padding="md" className="space-y-4 min-w-0">
      <div>
        <h2 className="text-base font-semibold text-fg">Compression Studio</h2>
        <p className="text-sm text-fg-muted">
          Run local engines on scratch text. Nothing is saved or sent to a model provider.
          This is not a simulation of live prompt eligibility: production preserves instructions, user messages and tool exchanges.
          Headroom cannot be previewed locally and is not replaced with another engine.
        </p>
      </div>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        if (!pending && text.length > 0) preview.mutate({ text, engine, minTokensToCompress: minTokens });
      }}>
        <div className="flex flex-wrap gap-3 items-end">
          <label className="space-y-1 text-sm text-fg">
            <span className="block">Engine</span>
            <select value={engine} disabled={pending} className="rounded border border-border bg-surface-2 p-2"
              onChange={event => { setEngine(event.target.value as CompressionEngineKind); invalidate(); }}>
              {ENGINES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-sm text-fg">
            <span className="block">Minimum estimated tokens</span>
            <input type="number" min={0} max={1_000_000} step={1} value={minTokens} disabled={pending}
              className="w-40 rounded border border-border bg-surface-2 p-2"
              onChange={event => { setMinTokens(Number(event.target.value)); invalidate(); }} />
          </label>
          <Button type="submit" loading={pending} disabled={pending || !text.length}>Run preview</Button>
          <Button type="button" variant="secondary" disabled={pending} onClick={() => {
            setText(SAMPLE); setEngine('auto'); setMinTokens(100); invalidate();
          }}>Reset sample</Button>
        </div>
        <label className="block space-y-1 text-sm text-fg">
          <span>Input text ({text.length.toLocaleString()} / 50,000 characters)</span>
          <textarea value={text} maxLength={50_000} required rows={10} disabled={pending}
            className="block w-full resize-y rounded border border-border bg-surface-2 p-3 font-mono text-xs"
            onChange={event => { setText(event.target.value); invalidate(); }} />
        </label>
      </form>
      {pending && <p role="status">Running local preview…</p>}
      {preview.isError && <p role="alert" className="text-sm text-fg">
        Preview failed: {preview.error.message}. Check access or input and run again.
      </p>}
      {!result && !pending && !preview.isError && <p className="text-sm text-fg-muted">Run a preview to inspect the engine and output.</p>}
      {result && <section aria-label="Preview result" className="space-y-3">
        <p role="status" className="text-sm text-fg">
          {result.originalTokens.toLocaleString()} → {result.compressedTokens.toLocaleString()} estimated tokens;
          {' '}{result.saved.toLocaleString()} saved ({(result.ratio * 100).toFixed(1)}%).
          {' '}Estimate only: character count divided by four, not a provider tokenizer or a cost saving.
        </p>
        {result.skipped && <p className="text-sm text-fg-muted">Below the minimum threshold; no engines ran and output is unchanged.</p>}
        <ol aria-label="Compression stages" className="space-y-2">
          {result.stages.map((stage, i) => <li key={`${stage.engine}-${i}`} className="rounded border border-border p-3">
            <details>
              <summary className="cursor-pointer text-sm text-fg">
                {i + 1}. {stage.name}: {stage.tokensIn} → {stage.tokensOut}; {stage.dropped} dropped, {stage.kept} kept
                {!stage.applied && ' (expansion rejected; input retained)'}
              </summary>
              <pre className="mt-2 whitespace-pre-wrap break-words text-xs text-fg-muted">{stage.outputSnippet}</pre>
            </details>
          </li>)}
        </ol>
        <label className="block space-y-1 text-sm text-fg">
          <span>Preview output (complete)</span>
          <textarea readOnly value={result.output} rows={10}
            className="block w-full resize-y rounded border border-border bg-surface-2 p-3 font-mono text-xs" />
        </label>
      </section>}
    </Card>
  );
}
