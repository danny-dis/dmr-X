import { expect, test } from 'bun:test';
import { inspect } from 'node:util';
// Deliberately consume the private candidate's package exports, not Vitest source aliases.
import { FallbackDeadlineExceededError, ProviderError, ProviderUnavailableError, type RoutingPlan, type UnifiedRequest } from '@dmr-x/core';
import { GenericOpenAIAdapter } from '@dmr-x/adapters';
import { executeWithFallback, resetModelErrorCache } from '../../services/router/dist/fallback/fallback-executor.js';

const request: UnifiedRequest = { modality: 'llm', model: 'fixture', stream: false, metadata: { costFilter: 'free' }, messages: [{ role: 'user', content: 'fixture request' }] };
const primary = { providerId: 'native-validation-fixture', modelId: 'fixture', adapterType: 'openai', score: 1 };
const plan: RoutingPlan = { primary, chain: [], timeoutMs: 25, maxRetries: 1 };

test('compiled router exports terminal deadline semantics', async () => {
  resetModelErrorCache();
  const error = await executeWithFallback(plan, request, { execute: async () => new Promise<never>(() => {}) }).catch(error => error);
  expect(error).toBeInstanceOf(FallbackDeadlineExceededError);
  expect(error).not.toBeInstanceOf(ProviderUnavailableError);
  expect(error.code).toBe('FALLBACK_DEADLINE_EXCEEDED');
  expect(error.statusCode).toBe(504);
  expect(error.isRetryable).toBe(false);
  expect(error.details.timeoutMs).toBe(25);
});

test('compiled adapter/router preserve sanitized 422 diagnostics over a real owned HTTP fixture', async () => {
  resetModelErrorCache();
  let requests = 0;
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async req => {
    requests++;
    await req.text();
    return Response.json({ detail: [{ loc: ['body', 'messages', 2, 'content'], type: 'string_type', input: 'private-fixture-payload', msg: 'private-provider-message' }] }, { status: 422, headers: { 'x-private': 'private-header' } });
  } });
  const adapter = new GenericOpenAIAdapter(primary.providerId);
  try {
    await adapter.initialize({ baseUrl: `http://127.0.0.1:${upstream.port}/v1`, apiKey: '' });
    const error = await executeWithFallback({ ...plan, timeoutMs: 2000, chain: [{ provider: { ...primary, providerId: 'other' }, trigger: 'error', waitMs: 0 }] }, request, {
      execute: async () => adapter.execute(request),
    }).catch(error => error);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.statusCode).toBe(422);
    expect(error.isRetryable).toBe(false);
    expect(error.message).toContain('body.messages[2].content (string_type)');
    expect(inspect(error, { depth: 10 })).not.toContain('private-');
    expect(requests).toBe(1);
  } finally { await adapter.dispose(); await upstream.stop(true); }
});
