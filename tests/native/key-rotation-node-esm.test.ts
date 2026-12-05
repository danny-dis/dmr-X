import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { KeyRotationService } from '../../services/quota/src/key-rotation.service.js';

const vectors = [['','e3b0c44298fc1c14'],['fixture-key-A','84c521885636f46f'],['0123456789abcdef','9f9f5111f7b27a78'],[' key with spaces ','d3c30423921d63c6'],['密钥-😀','b8b194e16d0df0b2']];

test('key fingerprints retain SHA256 prefix16 for Bun, whitespace, and Unicode inputs', () => {
  const service = new KeyRotationService();
  for (const [input, expected] of vectors) expect(service.hashKey(input)).toBe(expected);
});

test('compiled key registration and hashing work in actual Node ESM without a require shim', () => {
  const child = spawnSync(process.env.DMRX_NODE_PATH || 'node', [
    fileURLToPath(new URL('./fixtures/key-rotation-node-esm.mjs', import.meta.url)),
  // The compiled quota module imports @dmr-x/utils, whose logger selects the
  // pino-pretty transport outside production/test. pino-pretty is a gateway-only
  // dependency, so a bare-env Node child fails at import ("unable to determine
  // transport target") before any key-rotation code runs. This child is a test
  // fixture, so pin NODE_ENV=test (the logger's own no-transport branch).
  ], { encoding: 'utf8', timeout: 10000, env: { ...process.env, NODE_ENV: 'test' } });
  expect(child.error).toBeUndefined();
  const prefix = 'KEY_ROTATION_NODE_ESM_COMPLETE:';
  const lines = child.stdout.split(/\r?\n/).filter(line => line.startsWith(prefix));
  expect(lines.length).toBe(1);
  const receipt = JSON.parse(lines[0].slice(prefix.length));
  expect(receipt).toMatchObject({ passed: true, checks: [
    'node-esm-without-require-shim',
    'sha256-prefix16-contract',
    'registration-dedup-cursor-preservation-and-revocation',
  ] });
  expect(receipt.hashes).toEqual(vectors.map(([, expected]) => expected));
  expect(child.status).toBe(0);
});
