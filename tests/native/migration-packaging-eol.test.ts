import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS } from '../../packages/db/src/migrations-data.js';

const root = new URL('../../', import.meta.url);
const migrationDir = new URL('packages/db/src/migrations/', root);
const digest = (sql: string) => createHash('sha256').update(sql, 'utf8').digest('hex');

test('Git keeps SQL migration assets LF regardless of Windows autocrlf', () => {
  const attributes = readFileSync(new URL('.gitattributes', root), 'utf8');
  expect(attributes).toMatch(/^\/packages\/db\/src\/migrations\/\*\.sql text eol=lf\r?$/m);
});

test('shipped SQL migration bytes contain no checkout-generated CRLF', () => {
  const files = readdirSync(migrationDir).filter(name => name.endsWith('.sql'));
  expect(files.length).toBeGreaterThan(0);
  const converted = files.filter(name => readFileSync(new URL(name, migrationDir), 'utf8').includes('\r\n'));
  expect(converted).toEqual([]);
});

test('source and compiled embedded migration checksums match exactly', () => {
  const differences: string[] = [];
  for (const migration of Object.values(MIGRATIONS)) {
    const asset = new URL(migration.filename, migrationDir);
    const disk = readFileSync(asset, 'utf8');
    if (digest(disk) !== digest(migration.sql)) differences.push(fileURLToPath(asset));
  }
  expect(Object.keys(MIGRATIONS).length).toBeGreaterThan(0);
  expect(differences).toEqual([]);
});
