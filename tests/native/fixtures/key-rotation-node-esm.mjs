import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
const vectors = [['','e3b0c44298fc1c14'],['fixture-key-A','84c521885636f46f'],['0123456789abcdef','9f9f5111f7b27a78'],[' key with spaces ','d3c30423921d63c6'],['密钥-😀','b8b194e16d0df0b2']];
const result = { passed: false, checks: [], hashes: [], node: process.version };
try {
  assert.equal(process.release.name, 'node');
  assert.equal(typeof globalThis.require, 'undefined', 'do not hide the production ESM failure with a require shim');
  result.checks.push('node-esm-without-require-shim');
  const { KeyRotationService } = await import('../../../services/quota/dist/key-rotation.service.js');
  const service = new KeyRotationService();
  for (const [input, expected] of vectors) {
    const actual = service.hashKey(input);
    assert.equal(actual, expected);
    result.hashes.push(actual);
  }
  result.checks.push('sha256-prefix16-contract');
  const id = 'owned-node-esm';
  service.registerKeys(id, ['fixture-key-A', 'fixture-key-A', '', 'fixture-key-B']);
  assert.equal(service.getKeyCount(id), 2);
  service.setStrategy('round-robin');
  assert.equal(service.getNextKey(id), 'fixture-key-A');
  service.registerKeys(id, ['fixture-key-A', 'fixture-key-B']);
  assert.equal(service.getNextKey(id), 'fixture-key-B');
  service.registerKeys(id, []);
  assert.equal(service.getKeyCount(id), 0);
  result.checks.push('registration-dedup-cursor-preservation-and-revocation');
  result.passed = true;
} catch (error) {
  result.failure = { name: error.name, message: error.message };
}
writeSync(1, 'KEY_ROTATION_NODE_ESM_COMPLETE:' + JSON.stringify(result) + '\n');
process.exit(result.passed ? 0 : 1);
