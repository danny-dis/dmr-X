import { afterEach, expect, it, vi } from 'vitest';
const { capture } = vi.hoisted(() => ({ capture: vi.fn((_options: Record<string, unknown>) => ({})) }));
vi.mock('../../packages/utils/node_modules/pino/pino.js', () => ({ default: capture }));
import { createLogger } from '../../packages/utils/src/logger.js';
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it('test loggers do not start a pretty-logging worker or its flush timers', () => {
  vi.stubEnv('NODE_ENV', 'test');
  createLogger('fixture-test');
  expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ transport: undefined }));
});

it('production logging keeps its existing direct structured transport', () => {
  vi.stubEnv('NODE_ENV', 'production');
  createLogger('fixture-production');
  expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ transport: undefined }));
});

it('Node development logging retains the pretty transport', () => {
  vi.stubEnv('NODE_ENV', 'development');
  createLogger('fixture-development');
  const transport = 'Bun' in globalThis ? undefined
    : { target: 'pino-pretty', options: { colorize: true } };
  expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ transport }));
});
