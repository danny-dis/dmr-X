import { expect, test } from 'bun:test';
import * as api from '../../packages/core/src/credential-pool-failure.js';

test('a partially attempted credential pool is not reported as exhausted', () => {
  const attach = (api as any).attachCredentialPoolFailure;
  const read = (api as any).getCredentialPoolFailure;
  expect(typeof attach).toBe('function');
  expect(typeof read).toBe('function');
  const error = new Error('first account rejected');
  expect(attach(error, 3, [401])).toBe(error);
  expect(read(error)).toEqual({
    poolSize: 3, attemptedKeys: 1, statuses: [401], allKeysAttempted: false,
  });
  expect(JSON.stringify(error)).not.toContain('credentialPoolFailure');
});
