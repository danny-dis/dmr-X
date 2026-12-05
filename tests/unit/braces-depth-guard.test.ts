import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const fixtures = createRequire(import.meta.url)('../fixtures/braces-3.0.3-compat.json') as Array<{ pattern: string; expand: string[]; compile: string; main: string[] }>;
// Bun's isolated install places the `braces` override under a
// node_modules/.bun/braces@file+... store dir whose exact name varies by
// Bun version/install (CI vs local). Resolve dynamically: scan the store
// for the entry whose package is the maintained @dmr-x/braces-safe guard,
// so the test exercises the actual guarded package through the real
// dependency graph on any Bun version.
const bunDir = path.resolve(import.meta.dirname, '../../node_modules/.bun');
const repoRoot = path.resolve(import.meta.dirname, '../..');
function isGuardedBraces(candidate: string): boolean {
  try {
    return (JSON.parse(readFileSync(path.join(candidate, 'package.json'), 'utf8')) as { name?: string }).name === '@dmr-x/braces-safe';
  } catch {
    return false;
  }
}
function resolveGuardedBraces(): string {
  // Store entries are keyed differently across Bun versions/installs:
  // `braces@file+.../node_modules/braces` locally (Bun 1.4.5),
  // `@dmr-x+braces-safe@file+.../node_modules/@dmr-x/braces-safe` on CI
  // (Bun 1.4.3). Scan every store entry for either location.
  const storeCandidates: string[] = [];
  for (const entry of readdirSync(bunDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const base = path.join(bunDir, entry.name, 'node_modules');
    storeCandidates.push(path.join(base, 'braces'), path.join(base, '@dmr-x', 'braces-safe'));
  }
  const candidates = [
    ...storeCandidates,
    path.join(repoRoot, 'node_modules', 'braces'),
    path.join(repoRoot, 'node_modules', '@dmr-x', 'braces-safe'),
    // Last resort: the override target itself (same source), if an install
    // layout exposes neither store nor hoisted location.
    path.join(repoRoot, 'vendored', 'braces-safe'),
  ].filter((candidate) => existsSync(path.join(candidate, 'package.json')));
  const guarded = candidates.find(isGuardedBraces);
  if (!guarded) throw new Error(`@dmr-x/braces-safe override not found in Bun store at ${bunDir}`);
  return guarded;
}
const resolved = resolveGuardedBraces();
const braces = require(resolved);

describe('braces-safe guard', () => {
  it('loads the maintained local guard through the real dependency graph', () => {
    expect(require(path.join(resolved, 'package.json')).name).toBe('@dmr-x/braces-safe');
  });
  it('rejects adversarial nesting before exhausting the stack', () => {
    expect(() => braces.compile('{'.repeat(4_000) + 'a,b' + '}'.repeat(4_000)))
      .toThrowError(/Brace nesting exceeds the safe maximum/);
  });
  it('rejects cyclic supplied ASTs before exhausting the stack', () => {
    const ast: { type: string; nodes: unknown[] } = { type: 'root', nodes: [] };
    ast.nodes.push(ast);
    expect(() => braces.compile(ast)).toThrowError(/Cyclic brace AST/);
  });
  it.each(fixtures)('preserves upstream behavior for $pattern', (fixture) => {
    expect(braces.expand(fixture.pattern)).toEqual(fixture.expand);
    expect(braces.compile(fixture.pattern)).toEqual(fixture.compile);
    expect(braces(fixture.pattern)).toEqual(fixture.main);
  });
});
