// Test-only request lineage; no signal identity heuristics or transport mock.
// https://dom.spec.whatwg.org/#dom-abortsignal-any
// https://fetch.spec.whatwg.org/#dom-request-clone
export const extensionCases = [
  { name: 'independent-open', finite: false, negative: true, mode: 'independent' },
  { name: 'independent-finite', finite: true, negative: true, mode: 'independent' },
  { name: 'combined-open', finite: false, negative: true, mode: 'combined' },
  { name: 'combined-finite', finite: true, negative: true, mode: 'combined' },
  { name: 'combined-clone-open', finite: false, negative: true, mode: 'combined-clone' },
  { name: 'combined-clone-finite', finite: true, negative: true, mode: 'combined-clone' },
  { name: 'healthy-combined-open', finite: false, negative: false, mode: 'combined' },
  { name: 'healthy-combined-finite', finite: true, negative: false, mode: 'combined' },
  { name: 'healthy-combined-clone-open', finite: false, negative: false, mode: 'combined-clone' },
  { name: 'healthy-combined-clone-finite', finite: true, negative: false, mode: 'combined-clone' },
  { name: 'healthy-request-clone-open', finite: false, negative: false, mode: 'request-clone' },
  { name: 'healthy-request-clone-finite', finite: true, negative: false, mode: 'request-clone' },
] as const;

export function r4HookRequest(caseName: string, request: Request, ownedHook: AbortSignal): Request {
  // Original four cases retain their exact independent replacement behavior.
  if (['hook-only', 'caller-only', 'healthy-open-done', 'healthy-finite-done-eof'].includes(caseName)) {
    return new Request(request, { signal: ownedHook });
  }
  const selected = extensionCases.find(item => `r4x-${item.name}` === caseName);
  if (!selected) throw new Error('Unknown explicit R4 extension case');
  if (selected.mode === 'request-clone') return request.clone();
  const replacement = new Request(request, { signal: selected.mode === 'independent'
    ? ownedHook : AbortSignal.any([request.signal, ownedHook]) });
  return selected.mode === 'combined-clone' ? replacement.clone() : replacement;
}
