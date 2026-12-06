# Deslop pass (post-v0.5.22)

Three static analyzers were run over the monorepo after the v0.5.22 release.
This page records what each tool is, what it found, what was fixed, and what
was deliberately baselined or rejected — so the next run starts from facts,
not rediscovery.

## Tools

| Tool | Package | Kind | How to run |
| --- | --- | --- | --- |
| Ivory Deslop | `@ivy-apps/deslop` (devDep) | Import-graph architecture rules in YAML (`deslop/rules/*.yaml`), deterministic, no AI heuristics. Built-in checks include import cycles. | `bun run deslop` / `bun run deslop:fix` |
| deslop-js | `deslop-js` (millionco) | Library (no CLI bin): dead-code / duplicate / cycle detectors over an OXC parse graph. | Isolated run only — see caveat below |
| deslop-please-ts | `deslop-please-ts` (devDep) | Architectural linter: module cycles, tangles, field leaks, shallow modules, wide directories, long files. (Published name has the `-ts` suffix; `deslop-please` does not exist on npm.) | `bun run deslop:please` |

Caveats discovered while adopting:

- **deslop-js cannot run in-tree**: the repo's Bun `overrides` pin
  `brace-expansion` to 1.x for security, but deslop-js's `minimatch` needs the
  v2 `expand` export, so importing it here crashes. It was run from an isolated
  install against a junctioned copy of the tree. Its `unusedFiles` output in
  that setup was garbage (709 false positives including core gateway files —
  entry/workspace resolution does not survive the sandbox), so **no file
  deletions were taken from deslop-js**. Its duplicate-import, alias, wrapper,
  leak, and dependency findings were triaged by hand.
- **Ivory Deslop on Windows** needs a UTF-8 console (`chcp 65001`) or its
  Haskell binary dies printing the banner emoji.
- **deslop-please-ts** is young (single maintainer). Its cycle/tangle/field
  findings were verified by hand before acting; size-based rules
  (shallow-module, wide-directory, long-file) are baselined, not acted on.

## Fixed

- **Import cycles (type extraction, re-export at original path):** gateway
  `lib/receptionist-tools` ↔ `routes` (tool-handler registry moved to lib),
  MCP a2a `jsonrpc` ↔ `v1-codec` and `task-manager` ↔ `persistence`,
  router decomposer and `inference-accounting` ↔ `fallback` and
  `router.service` ↔ `sticky-session-handler`, UI
  `AgentForm` ↔ `agent-templates`, playground store slice cycle, and
  UI `lib/queries/conversations` ↔ `store`. Consumers' imports are unchanged.
  After the pass: Ivory Deslop reports **0 problems** (1245 modules, 6 rules)
  and deslop-please-ts reports **0 module-cycles/tangles**.
- **Duplicate imports (28 sites)** merged into single statements with inline
  `type` specifiers (gateway, utils, adapters, mcp-client, mcp-server,
  router, UI shell, tests).
- **Private type leaks:** exported `RunAgentChatLoopArgs`, `ParsedLimit`,
  and `ToolList` so exported signatures no longer reference unexported types.
- **Redundant lazy `require('fs')`** in `admin.routes.ts` (already imported
  at module top).
- **Tool-registry hardening:** `registerToolHandler` warns once if called
  before the catalog invalidator is wired (latent footgun from the registry
  move; no current path hits it).

## Baselined (existing debt, new violations still fail)

- `deslop-please.allow` — 33 entries: shallow-module (10), wide-directory
  (16), long-file (5, e.g. `services/mcp-server/src/server.ts`, ~5.8k lines),
  and the 2 `BaseAdapter` protected-field accesses. Splitting those
  files/modules is a dedicated refactor, not a deslop pass.
- Ivory Deslop rules (`deslop/rules/architecture.yaml`) report zero
  violations; its built-in cycle check is the live gate. Both gates run in
  CI (`Deslop architecture checks` step in the unit job).

## Investigated, deliberately left alone

- `@opentelemetry/context-async-hooks` (root dep, flagged unused): the OTel
  Node SDK registers its async-local-storage context manager from this
  package; removing it risks silent telemetry context loss for no runtime win.
- Barrel re-export aliases in `packages/utils/src/index.ts` (flagged
  `reexport-aliased-not-used`): intentional public-API renames.
- Identity wrappers (`defaultXFormatter = String`, agent-registry const
  re-exports): intentional API/default-param idioms.
- Lazy `require('@dmr-x/db')` in the quota service and CJS shims in
  `services/operator`: deliberate cycle-avoidance/interop patterns.
- deslop-js quality detectors (duplicate blocks, complexity, simplifiable
  expressions, unnecessary assertions): thousands of advisory hits on a
  legacy tree; not actionable as bulk edits. Revisit per-package.

## Follow-ups worth doing

- `deslop-js` in-tree once the `brace-expansion` override can be relaxed
  (or minimatch accepts the pinned version): rerun with correct entry
  resolution and only then consider unused-file/export deletions.
- Split `services/mcp-server/src/server.ts` and `packages/provider-catalog`
  index (long-file baselined above).
- Local catalog rows with `max_output_tokens = 0` under `modality = llm`
  (e.g. ovhcloud `bge-*` embeddings) poison LLM routing through the
  executor's metadata guard; the catalog repair should null non-positive
  limits instead of 0.
