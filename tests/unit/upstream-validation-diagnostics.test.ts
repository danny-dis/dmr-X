import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderError, type RoutingPlan, type UnifiedRequest } from '@dmr-x/core';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { executeWithFallback, executeWithHedging, executeWithMultiBindingFallback, isModelOnErrorCooldown, resetModelErrorCache } from '../../services/router/src/fallback/fallback-executor.js';

const request: UnifiedRequest = { modality: 'llm', model: 'fixture', stream: false, metadata: { costFilter: 'free' }, messages: [
  { role: 'user', content: 'private-fixture-prompt' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'echo', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'call_fixture', content: 'private-fixture-result' },
] };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); resetModelErrorCache(); });

describe('structured upstream validation diagnostics', () => {
  it.each(['sequential', 'hedged', 'multi-binding'] as const)('does not replay a structured request rejection via %s fallback', async mode => {
    vi.useFakeTimers();
    vi.stubEnv('DMRX_HEDGE_DELAY_MS', '1000');
    resetModelErrorCache();
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ detail: [{ loc: ['body', 'messages', 2, 'content'], type: 'string_type', input: 'private-result' }] }), { status: 422 }));
    const adapter = new GenericOpenAIAdapter('validation-fixture');
    await adapter.initialize({ baseUrl: 'https://validation.invalid/v1', apiKey: '' });
    const primary = { providerId: 'validation-fixture', modelId: 'fixture', adapterType: 'openai', score: 1 };
    const plan: RoutingPlan = { primary, chain: [{ provider: { ...primary, providerId: 'other' }, trigger: 'error', waitMs: 0 }], timeoutMs: 1000, maxRetries: 1 };
    const executor = { execute: async () => adapter.execute(request) };
    const pending = mode === 'sequential' ? executeWithFallback(plan, request, executor)
      : mode === 'hedged' ? executeWithHedging(plan, request, executor)
      : executeWithMultiBindingFallback(plan, request, executor, { primary: { ...primary, priority: 0 }, fallbacks: [{ providerId: 'other', modelId: 'fixture', priority: 1 }], crossBindingFailover: true });
    const error = await pending.catch(error => error);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.statusCode).toBe(422);
    expect(error.message).toContain('body.messages[2].content (string_type)');
    expect(isModelOnErrorCooldown('validation-fixture', 'fixture')).toBe(false);
  });

  it('bounds diagnostics and replaces unknown field names and codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      error: { message: 'private-provider-echo' },
      detail: Array.from({ length: 50 }, () => ({ loc: ['body', 'messages', 'private-field', -1, ...Array(30).fill('private-tail')], type: 'private-code', input: 'private-result', msg: 'private-message' })),
    }), { status: 422 }));
    const adapter = new GenericOpenAIAdapter('validation-fixture');
    await adapter.initialize({ baseUrl: 'https://validation.invalid/v1', apiKey: '' });
    const error = await adapter.execute(request).catch(error => error);
    expect(error.details.validationIssues).toHaveLength(5);
    expect(error.details.validationIssues[0].code).toBe('validation_error');
    expect(error.details.validationIssues[0].path).toContain('[field]');
    expect(error.message.length).toBeLessThan(1000);
    expect(inspect(error, { depth: 10 })).not.toContain('private-');
  });

  it.each(['chat', 'stream'] as const)('preserves safe field diagnostics through public %s execution', async mode => {
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const target = url instanceof Request ? url.url : String(url);
      if (!target.startsWith('https://validation.invalid/')) throw new Error('Unexpected network request');
      return new Response(JSON.stringify({ detail: [{ loc: ['body', 'messages', 2, 'content'], type: 'string_type', msg: 'private-validation-message', input: 'private-fixture-result', ctx: { value: 'private-context' } }], request: { prompt: 'private-fixture-prompt' } }), { status: 422, headers: { 'content-type': 'application/json', 'x-private': 'private-header' } });
    });
    const adapter = new GenericOpenAIAdapter('validation-fixture');
    await adapter.initialize({ baseUrl: 'https://validation.invalid/v1', apiKey: '' });
    const error = await (mode === 'chat' ? adapter.execute(request) : (async () => { for await (const _chunk of adapter.executeStream({ ...request, stream: true })) { /* consume */ } })()).catch(error => error);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.statusCode).toBe(422);
    expect(error.isRetryable).toBe(false);
    expect(error.message).toContain('body.messages[2].content (string_type)');
    expect(error.details).toMatchObject({ requestValidation: true, validationIssues: [{ path: 'body.messages[2].content', code: 'string_type' }] });
    expect(inspect(error, { depth: 10 })).not.toContain('private-');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
