import { defineConfig } from 'vitest/config';
import { backendAlias } from './vitest.config';
export default defineConfig({ resolve: { alias: backendAlias },
 cacheDir:process.env.DMRX_CAPS_CACHE_DIR ?? 'node_modules/.cache/model-caps-regressions',
 test:{env:{NODE_ENV:'test'},globals:true,environment:'node',pool:'threads',maxWorkers:1,fileParallelism:false,testTimeout:20000,hookTimeout:30000,
 include:[
 'tests/unit/native-cancel-transport.test.ts','tests/unit/native-cancel-router-lifetime.test.ts',
 'tests/unit/native-cancel-ownership.test.ts','tests/unit/fallback-safety-closure.test.ts',
 'tests/unit/native-cancel-operation-ownership.test.ts','tests/unit/native-cancel-fallback-lifetime.test.ts','tests/unit/native-cancel-parallel-route.test.ts',
 'tests/unit/mcp-agent-output-cap.test.ts','tests/unit/named-agent-provider-names.test.ts',
 'tests/unit/fallback-review-regressions.test.ts','tests/unit/fallback-deadline-semantics.test.ts',
 'tests/unit/upstream-validation-diagnostics.test.ts','tests/unit/fallback-deadline.test.ts','tests/unit/fallback-executor.test.ts',
 'tests/unit/fallback-readiness-regression.test.ts','tests/unit/free-degraded-fallback.test.ts',
 'tests/unit/provider-unavailable-retry-after.test.ts','tests/unit/auto-json-transient-retry.test.ts','tests/unit/fallback-credential-proof-matrix.test.ts',
 'tests/unit/adapter-cancellation-http.test.ts','tests/unit/adapter-cancellation-ownership.test.ts',
 'tests/unit/adapter-hook-response-disposal.test.ts','tests/unit/adapter-hook-response-ownership.test.ts',
 'tests/unit/adapter-distinct-key-traversal.test.ts','tests/unit/adapter-audit-regressions.test.ts','tests/unit/adapter-retry-log-redaction.test.ts',
 'tests/unit/retry-cancellation.test.ts','tests/unit/retry-budget.test.ts','tests/unit/openai-adapter.test.ts',
 'tests/unit/gemini-opencode-contract.test.ts','tests/unit/adapter-auth-shortcircuit.test.ts','tests/unit/inference-accounting.test.ts'
 ]}
});
