import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RTKOptionsSchema, CavemanOptionsSchema, CommentStripOptionsSchema } from '../services/compression-config.js';
import { previewCompression } from '../services/compression-preview.js';
import type { BudgetPresentation } from '../services/compression-budget.js';

export const CompressionPreviewSchema = z.object({
  text: z.string().min(1).max(50_000),
  engine: z.enum(['auto', 'rtk', 'caveman', 'comment-strip', 'headroom']).optional().default('auto'),
  minTokensToCompress: z.number().int().min(0).max(1_000_000).optional().default(100),
  rtkOptions: RTKOptionsSchema.optional(),
  cavemanOptions: CavemanOptionsSchema.optional(),
  commentStripOptions: CommentStripOptionsSchema.optional(),
}).strict();
export type CompressionPreviewInput = z.input<typeof CompressionPreviewSchema>;

interface StudioRouteDependencies {
  canPreview: (request: FastifyRequest) => boolean;
  canReadBudget: (request: FastifyRequest) => boolean;
  preview?: typeof previewCompression;
  readBudget?: () => BudgetPresentation | Promise<BudgetPresentation>;
}
async function readBudget(): Promise<BudgetPresentation> {
  const [{ getDb }, { quotaService }, { readCompressionBudget }] = await Promise.all([
    import('@dmr-x/db'), import('@dmr-x/quota'), import('../services/compression-budget-source.js'),
  ]);
  const manager = quotaService.getCapacityManager();
  return readCompressionBudget(getDb(), (providerId, modelId, keyId) => manager.getVector(providerId, modelId, keyId), Date.now());
}

export function registerCompressionStudioRoutes(server: FastifyInstance, deps: StudioRouteDependencies): void {
  for (const url of ['/compression/preview', '/admin/compression/preview']) {
    server.post(url, {
      bodyLimit: 256_000,
      onRequest: async (request, reply) => {
        const allowed = url.startsWith('/admin/') ? deps.canReadBudget(request) : deps.canPreview(request);
        if (!allowed) return reply.code(401).send({ error: 'Unauthorized' });
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const parsed = CompressionPreviewSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid request', details: parsed.error.issues });
      if (parsed.data.engine === 'headroom') return reply.code(422).send({
        error: 'Headroom preview is unavailable; choose a local engine. No remote request was made.',
      });
      try {
        const { text, ...options } = parsed.data;
        return (deps.preview ?? previewCompression)(text, options);
      } catch {
        return reply.code(500).send({ error: 'Compression preview failed' });
      }
    });
  }
  server.get('/admin/compression/budgets', {
    onRequest: async (request, reply) => {
      if (!deps.canReadBudget(request)) return reply.code(401).send({ error: 'Unauthorized' });
    },
  }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { return await (deps.readBudget ?? readBudget)(); }
    catch { return reply.code(503).send({ error: 'Budget facts unavailable; no entitlement estimate was substituted' }); }
  });
}
