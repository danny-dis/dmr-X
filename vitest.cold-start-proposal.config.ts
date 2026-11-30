import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { name: 'cold-start-proposal', environment: 'node', include: ['tests/cold-start-proposal/*.test.ts'], pool: 'forks', maxWorkers: 1, fileParallelism: false, retry: 0, testTimeout: 20000, hookTimeout: 30000, env: { NODE_ENV: 'test' } } });
