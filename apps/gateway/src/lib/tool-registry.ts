// ---------------------------------------------------------------------------
// Tool-handler registry (gateway side)
//
// The handler/definition maps and their registration accessors live here,
// in lib/, so lib/receptionist-tools.ts can register tools without
// importing routes/tools.routes.ts (which imports lib/ modules).
// routes/tools.routes.ts imports and re-exports everything here, so its
// public surface is unchanged. This module has no imports of its own and
// no top-level side effects beyond creating the (initially empty) maps —
// registration still happens only when the register* callers run, in
// exactly the order server.ts invokes them.
// ---------------------------------------------------------------------------

export type ToolHandler = (
  args: Record<string, unknown>,
  context: {
    requestId: string;
    tenant?: { id: string; name: string };
    /**
     * Conversation/session id. When present, the coding-tool sandbox is keyed
     * on this instead of `requestId` so every turn of a (possibly resumed)
     * conversation shares one workspace. Absent for one-off tool calls that
     * have no conversation (e.g. direct /tools/execute), which fall back to
     * `requestId`.
     */
    conversationId?: string;
  },
) => Promise<unknown> | unknown;

const toolHandlers = new Map<string, ToolHandler>();

/**
 * LLM-facing tool definitions (OpenAI `function` schema). Registered alongside
 * each handler so that callers — such as the subagent chat loop — can present
 * the model with real tool schemas instead of sending `tools: undefined`.
 */
export interface RegisteredToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

const toolDefinitions = new Map<string, RegisteredToolDefinition>();

/**
 * Callback invoked after every handler registration so the owner of the
 * tool-catalog cache (routes/tools.routes.ts) can invalidate it. Wired by
 * tools.routes.ts at module load; null until then, which is a no-op in
 * practice because no catalog has been fetched before that module loads.
 */
let catalogInvalidator: (() => void) | null = null;
let warnedWithoutInvalidator = false;

export function setToolCatalogInvalidator(invalidator: (() => void) | null): void {
  catalogInvalidator = invalidator;
}

/**
 * Register a tool handler together with its LLM-facing schema. The schema is
 * used to build the `tools` array the model receives; the handler performs the
 * actual execution when the model emits a tool call.
 */
export function registerToolHandler(
  name: string,
  handler: ToolHandler,
  definition?: Partial<RegisteredToolDefinition['function']>,
): void {
  toolHandlers.set(name, handler);
  toolDefinitions.set(name, {
    type: 'function',
    function: {
      name,
      description: definition?.description ?? `Tool: ${name}`,
      parameters: definition?.parameters ?? { type: 'object', properties: {} },
    },
  });
  if (catalogInvalidator) {
    catalogInvalidator();
  } else if (!warnedWithoutInvalidator) {
    // Registration before tools.routes wires the invalidator is a no-op for
    // the (not-yet-populated) catalog cache today, but warn once so a future
    // direct-registry caller doesn't silently lose invalidation.
    warnedWithoutInvalidator = true;
    console.warn('[tool-registry] registerToolHandler called before setToolCatalogInvalidator wired — catalog invalidation skipped');
  }
}

/**
 * Return LLM-facing tool definitions for the given tool names. Unknown names
 * are skipped (never fatal). Pass no names to get every registered tool.
 */
export function getRegisteredToolDefinitions(names?: string[]): RegisteredToolDefinition[] {
  const wanted = names ?? [...toolDefinitions.keys()];
  return wanted
    .map((n) => toolDefinitions.get(n))
    .filter((d): d is RegisteredToolDefinition => Boolean(d));
}

/**
 * Register only an LLM-facing schema for a tool whose handler was registered
 * (via `registerToolHandler`) elsewhere. Safe to call multiple times; the last
 * definition wins. Used by the coding-tool block, which registers handlers and
 * schemas in separate passes.
 */
export function registerToolDefinition(
  name: string,
  def: Partial<RegisteredToolDefinition['function']>,
): void {
  toolDefinitions.set(name, {
    type: 'function',
    function: {
      name,
      description: def.description ?? `Tool: ${name}`,
      parameters: def.parameters ?? { type: 'object', properties: {} },
    },
  });
}

/** Look up one registered handler by name. */
export function getToolHandler(name: string): ToolHandler | undefined {
  return toolHandlers.get(name);
}

/** Snapshot of every registered [name, handler] pair, in registration order. */
export function getRegisteredToolHandlerEntries(): Array<[string, ToolHandler]> {
  return [...toolHandlers];
}

/** Number of registered handlers. */
export function getRegisteredToolHandlerCount(): number {
  return toolHandlers.size;
}
