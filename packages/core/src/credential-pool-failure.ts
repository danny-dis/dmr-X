export interface CredentialPoolFailure {
  readonly poolSize: number;
  readonly attemptedKeys: number;
  readonly statuses: readonly number[];
  readonly allKeysAttempted: boolean;
}

export function attachCredentialPoolFailure<T>(error: T, poolSize: number, statuses: readonly number[]): T {
  if (!error || (typeof error !== 'object' && typeof error !== 'function') ||
      !Number.isInteger(poolSize) || poolSize < 1 || statuses.length > poolSize) return error;
  const evidence: CredentialPoolFailure = Object.freeze({
    poolSize,
    attemptedKeys: statuses.length,
    statuses: Object.freeze([...statuses]),
    allKeysAttempted: statuses.length === poolSize,
  });
  try {
    Object.defineProperty(error, 'credentialPoolFailure', { value: evidence, configurable: true });
  } catch {
    return error;
  }
  return error;
}

export function getCredentialPoolFailure(error: unknown): CredentialPoolFailure | undefined {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return undefined;
  const evidence = (error as { credentialPoolFailure?: CredentialPoolFailure }).credentialPoolFailure;
  if (!evidence || !Array.isArray(evidence.statuses) ||
      !Number.isInteger(evidence.poolSize) || evidence.poolSize < 1 ||
      !Number.isInteger(evidence.attemptedKeys) || evidence.attemptedKeys < 0 ||
      evidence.attemptedKeys > evidence.poolSize || evidence.statuses.length !== evidence.attemptedKeys ||
      evidence.allKeysAttempted !== (evidence.attemptedKeys === evidence.poolSize)) return undefined;
  return evidence;
}

