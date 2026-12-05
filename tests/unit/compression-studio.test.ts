import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompressionPreviewSchema, registerCompressionStudioRoutes, type CompressionPreviewInput } from '../../apps/gateway/src/routes/compression-studio.routes.js';
import { previewCompression, resolvePreviewEngines } from '../../apps/gateway/src/services/compression-preview.js';

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
function fixture(allowed = true) {
  const app = Fastify(); apps.push(app);
  const preview = vi.fn(previewCompression);
  const readBudget = vi.fn(() => ({ generatedAtMs: 1, monthlyEntitlementTokens: null,
    providers: [], pools: [], unpooledObservations: [], truncated: false }));
  registerCompressionStudioRoutes(app, {
    canPreview: () => allowed, canReadBudget: () => allowed, preview, readBudget,
  });
  return { app, preview, readBudget };
}

describe('Compression Studio boundary', () => {
  it('checks authorization before schema errors or either engine/budget read', async () => {
    const { app, preview, readBudget } = fixture(false);
    for (const url of ['/compression/preview', '/admin/compression/preview']) {
      const response = await app.inject({ method: 'POST', url, payload: { text: 123 } });
      expect(response.statusCode).toBe(401);
    }
    expect((await app.inject('/admin/compression/budgets')).statusCode).toBe(401);
    expect(preview).not.toHaveBeenCalled(); expect(readBudget).not.toHaveBeenCalled();
  });
  it('rejects unknown options, invalid bounds, oversized text, and malformed engine values', async () => {
    const { app, preview } = fixture();
    for (const body of [{ text: '' }, { text: 'x'.repeat(50_001) }, { text: 'x', enabled: true },
      { text: 'x', minTokensToCompress: -1 }, { text: 'x', minTokensToCompress: 0.5 },
      { text: 'x', engine: 'bad' }, { text: 'x', rtkOptions: { maxItems: 0 } },
      { text: 'x', cavemanOptions: { aggressiveness: 4 } }]) {
      expect((await app.inject({ method: 'POST', url: '/compression/preview', payload: body })).statusCode).toBe(400);
    }
    expect(preview).not.toHaveBeenCalled();
  });
  it('does not turn schema defaults into required caller fields', () => {
    const input: CompressionPreviewInput = { text: 'text' };
    expect(CompressionPreviewSchema.parse(input)).toMatchObject({ engine: 'auto', minTokensToCompress: 100 });
  });
  it('rejects Headroom without running a local substitute', async () => {
    const { app, preview } = fixture();
    const response = await app.inject({ method: 'POST', url: '/compression/preview', payload: { text: 'text', engine: 'headroom' } });
    expect(response.statusCode).toBe(422); expect(preview).not.toHaveBeenCalled();
  });
  it('serves the same preview contract at both aliases and marks it no-store', async () => {
    const { app } = fixture();
    for (const url of ['/compression/preview', '/admin/compression/preview']) {
      const response = await app.inject({ method: 'POST', url, payload: { text: 'small', minTokensToCompress: 100 } });
      expect(response.statusCode).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toMatchObject({ output: 'small', saved: 0, stages: [], skipped: 'below-threshold' });
    }
  });
  it('fails closed on unavailable budget facts and engine failures', async () => {
    const { app, preview, readBudget } = fixture();
    readBudget.mockImplementation(() => { throw new Error('private failure'); });
    const budgets = await app.inject('/admin/compression/budgets');
    expect(budgets.statusCode).toBe(503); expect(budgets.body).not.toContain('private failure');
    preview.mockImplementation(() => { throw new Error('private input'); });
    const response = await app.inject({ method: 'POST', url: '/compression/preview', payload: { text: 'text' } });
    expect(response.statusCode).toBe(500); expect(response.body).not.toContain('private input');
  });
});

describe('local preview engine order and accounting', () => {
  it('retains command/JSON, then code, then prose auto precedence', () => {
    expect(resolvePreviewEngines('git status\nconst x = 1;', 'auto')).toEqual(['rtk']);
    expect(resolvePreviewEngines(JSON.stringify({ data: 'x'.repeat(900) }), 'auto')).toEqual(['rtk']);
    expect(resolvePreviewEngines('const x = 1; // comment', 'auto')).toEqual(['comment-strip']);
    expect(resolvePreviewEngines('ordinary text', 'auto')).toEqual(['caveman']);
  });
  it('accounts with one estimator and retains complete bounded output', () => {
    const input = 'git status\n' + 'repeated diagnostic line\n'.repeat(150);
    const result = previewCompression(input, { engine: 'rtk', minTokensToCompress: 0 });
    expect(result.input).toBe(input); expect(result.input.length).toBeGreaterThan(2000);
    expect(result.stages[0].tokensIn).toBe(result.originalTokens);
    expect(result.stages.at(-1)?.tokensOut).toBe(result.compressedTokens);
    expect(result.saved).toBe(result.stages.reduce((sum, stage) => sum + stage.dropped, 0));
    expect(result.saved).toBe(result.originalTokens - result.compressedTokens);
    expect(result.output.length).toBeLessThanOrEqual(input.length);
    expect(previewCompression('', { minTokensToCompress: 0 }).ratio).toBe(0);
  });
});
