import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TemporaryError, withRetry } from '../../packages/utils/src/retry.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('does not invoke an operation whose signal is already aborted', async () => {
  const abort = new AbortController();
  abort.abort();
  const operation = vi.fn();
  await expect(withRetry(operation, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(operation).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it('aborting a pending retry sleep clears its timer before rejection is observed', async () => {
  const abort = new AbortController();
  const operation = vi.fn(async () => { throw new Error('temporary'); });
  const pending = withRetry(operation, { signal: abort.signal, baseDelayMs: 1000, random: () => 0 }).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  abort.abort();
  expect(await pending).toMatchObject({ name: 'AbortError' });
  expect(vi.getTimerCount()).toBe(0);
  expect(operation).toHaveBeenCalledTimes(1);
});
it('a one-hour Retry-After cannot extend the caller deadline or start a late attempt', async () => {
  const error = new TemporaryError('temporary', new Response('', { status: 503, headers: { 'Retry-After': '3600' } }));
  const operation = vi.fn(async () => { throw error; });
  const pending = withRetry(operation, { deadline: Date.now() + 25, random: () => 0 }).catch(value => value);
  await vi.advanceTimersByTimeAsync(25);
  expect(await pending).toBe(error);
  expect(operation).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it('the last structured-config attempt does not leave a pointless retry sleep', async () => {
  const error = new Error('temporary');
  const operation = vi.fn(async () => { throw error; });
  const result = await withRetry(operation, { config: { strategy: 'backoff', backoff: {
    initialInterval: 10, maxInterval: 20, exponent: 2, maxElapsedTime: 1000, maxAttempts: 1,
  } } }).catch(value => value);
  expect(result).toBe(error);
  expect(operation).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it('still retries within budget and returns the next successful value', async () => {
  const operation = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue('ok');
  const pending = withRetry(operation, { baseDelayMs: 10, random: () => 0 });
  await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toBe('ok');
  expect(operation).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
it('strategy none still invokes the operation only once', async () => {
  const error = new Error('no retry');
  const operation = vi.fn(async () => { throw error; });
  await expect(withRetry(operation, { config: { strategy: 'none' } })).rejects.toBe(error);
  expect(operation).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
