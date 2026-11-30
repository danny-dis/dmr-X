import { getCredentialPoolFailure } from '@dmr-x/core';

export type CredentialCooldownScope = 'none' | 'model' | 'provider';

const CREDENTIAL_CATEGORIES = new Set([
  'auth_error', 'quota', 'insufficient_quota', 'model_not_found', 'rate_limit',
]);

export function credentialCooldownScope(error: unknown, category: string): CredentialCooldownScope {
  const failure = getCredentialPoolFailure(error);
  if (failure && !failure.allKeysAttempted) return 'none';
  if (!CREDENTIAL_CATEGORIES.has(category)) return 'model';
  if (!failure) return 'model';
  if ((category === 'auth_error' || category === 'quota' || category === 'insufficient_quota') &&
      failure.statuses.every(status => status === 401 || status === 402)) return 'provider';
  return 'model';
}
