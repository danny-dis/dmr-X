import { defineConfig } from 'vitest/config';
if (process.platform !== 'win32') throw new Error('Explicit cold-start native lane requires Windows');
export default defineConfig({ test: { name: 'cold-start-native', environment: 'node', include: ['tests/acceptance/cold-start/*.test.ts'], pool: 'forks', maxWorkers: 1, fileParallelism: false, retry: 0, testTimeout: 20000, hookTimeout: 30000, env: { NODE_ENV: 'test' } } });
