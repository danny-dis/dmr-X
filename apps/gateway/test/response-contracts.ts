import { z } from 'zod';

// Validate the API boundary before integration assertions dereference JSON.
// Extra fields remain available; only fields used by these tests are required.
const IdentifiedItem = z.object({ id: z.string().min(1) }).passthrough();
const Count = z.number().int().nonnegative();

export const AgentListResponse = z.object({
  items: z.array(IdentifiedItem),
  total: Count,
}).passthrough();

export const PublishedListingResponse = z.object({
  id: z.string().min(1),
  status: z.string(),
}).passthrough();

export const MarketplaceListResponse = AgentListResponse;

export const MarketplaceInstallResponse = z.object({
  instance: z.object({ id: z.string().min(1), status: z.string() }).passthrough(),
  listing: z.object({ installCount: Count }).passthrough(),
}).passthrough();

export const SkillAnalysisResponse = z.object({
  suggestions: z.array(z.unknown()),
  stats: z.object({ totalTurns: Count, toolCalls: Count }).passthrough(),
}).passthrough();

export const HealthResponse = z.object({ status: z.string() }).passthrough();
