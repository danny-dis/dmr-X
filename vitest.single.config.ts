import { defineConfig } from 'vitest/config';
import { backendAlias } from './vitest.config';

export default defineConfig({
  resolve: { alias: backendAlias },
  test: {
    env: { NODE_ENV: 'test' },
    globals: true,
    environment: 'node',
    include: ['tests/unit/mcp-input-validator.test.ts'],
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
  },
});
