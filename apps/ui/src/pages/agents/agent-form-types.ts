import { z } from 'zod';

/**
 * Mirrors the server's `AgentDefinitionCreateSchema`.
 *
 * The schema lives with its inferred type here (rather than in AgentForm.tsx)
 * so agent-templates.ts can reference AgentFormValues with a type-only import
 * without importing the form component back. AgentForm.tsx imports the schema
 * value from here and re-exports the type for compatibility.
 */
export const AgentFormSchema = z.object({
  name: z
    .string()
    .min(1, 'Name is required')
    .max(100, 'Name must be 100 characters or fewer'),
  humanName: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  systemPrompt: z.string().max(100_000).optional(),
  personality: z.string().max(5000).optional(),
  preferredModel: z.string().optional(),
  modelTier: z.enum(['auto', 'premium', 'budget']),
  category: z.string().optional(),
  visibility: z.enum(['private', 'team', 'public']),
  allowedTools: z.array(z.string()),
  planMode: z.boolean(),
  historyCompaction: z.boolean(),
  verifyOnStop: z.boolean(),
});

export type AgentFormValues = z.infer<typeof AgentFormSchema>;
