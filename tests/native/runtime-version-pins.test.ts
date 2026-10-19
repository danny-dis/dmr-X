import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
const root = new URL('../../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
test('runtime requirement and package manager pin include the tested POST cancellation fix', () => {
  expect(manifest.engines.bun).toBe('>=1.4.3');
  expect(manifest.packageManager).toBe('bun@1.4.3');
});
for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/godmode-fork-sync.yml']) {
  test(`Bun workflow pins match the verified runtime: ${file}`, () => {
    const source = readFileSync(new URL(file, root), 'utf8');
    const versions = [...source.matchAll(/bun-version:\s*([\d.]+)/g)].map(match => match[1]);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.every(version => version === '1.4.3')).toBe(true);
  });
}
test('Docker build and runtime use the same tested Bun version', () => {
  expect(readFileSync(new URL('Dockerfile', root), 'utf8')).toContain('ARG BUN_VERSION=1.4.3');
});
