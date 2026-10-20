import { expect, test } from 'bun:test';
import { attachCredentialPoolFailure } from '../../packages/core/src/credential-pool-failure.js';

const api = await import('../../services/router/src/fallback/credential-cooldown-policy.js').catch(() => ({}));

test('does not turn one failed account into provider exhaustion', () => {
  const decide = (api as any).credentialCooldownScope;
  expect(typeof decide).toBe('function');
  expect(decide(new Error('legacy failure without pool evidence'), 'auth_error')).toBe('model');
  const partial = attachCredentialPoolFailure(new Error('first key failed'), 3, [401]);
  expect(decide(partial, 'auth_error')).toBe('none');
});
