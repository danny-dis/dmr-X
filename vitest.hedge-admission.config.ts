import { defineConfig } from 'vitest/config';
import { backendAlias } from './vitest.config';

// Parent uses existing Node 24 + Vitest 5 lane. No installs, builds, services,
// setup hooks or application dotenv load. Shared Zod4 alias is retained;
// production core/quota/DB constructor/handle identity is asserted in setup.
export default defineConfig({
  resolve: { alias: backendAlias },
  test: {
    env: { NODE_ENV: 'test' }, environment: 'node',
    include: ['tests/unit/hedge-admission-provenance.test.ts'],
    pool: 'forks', maxWorkers: 1, fileParallelism: false, isolate: true,
    retry: 0,
    testTimeout: 20_000, hookTimeout: 30_000,
    execArgv: ['--max-old-space-size=512'],
  },
});
