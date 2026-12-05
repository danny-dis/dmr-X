import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({
  start: vi.fn(), stop: vi.fn(), row: vi.fn(), managerHealth: vi.fn(), config: vi.fn(),
  initialized: vi.fn(), serviceHealth: vi.fn(), initialize: vi.fn(), fetch: vi.fn(),
}));
vi.mock('@dmr-x/utils', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  resolveGatewayUrl: () => 'http://127.0.0.1:1',
}));
vi.mock('@dmr-x/router', () => ({ isMetaModel: () => false, resolveMetaModel: () => null }));
vi.mock('../../services/server-manager/src/index.ts', () => ({ serverManager: {
  start: m.start, stop: m.stop, getRunningInstance: m.row, healthCheck: m.managerHealth,
} }));
vi.mock('../../services/godmode/src/index.ts', () => ({
  getGodmodeService: () => ({ isInitialized: m.initialized, healthCheck: m.serviceHealth, initialize: m.initialize }),
  setGodmodeConfig: m.config,
}));
import { ensureGodmodeProxy } from '../../apps/gateway/src/lib/godmode-guard.js';
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('GODMODE_API_URL', 'http://127.0.0.1:1');
  vi.stubEnv('GODMODE_API_KEY', '');
  vi.stubEnv('DMRX_GODMODE_AUTOSTART', 'false');
  vi.stubGlobal('fetch', m.fetch);
  m.initialized.mockReturnValue(false);
  m.initialize.mockResolvedValue(undefined);
  m.start.mockRejectedValue(new Error('UNEXPECTED COLD START'));
  m.stop.mockRejectedValue(new Error('UNEXPECTED STOP'));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe('real ensureGodmodeProxy preserves healthy service adoption', () => {
  it('already initialized and reachable never starts or reinstalls anything', async () => {
    m.initialized.mockReturnValue(true); m.serviceHealth.mockResolvedValue(true);
    expect(await ensureGodmodeProxy('owned-adoption-initialized')).toBe(true);
    expect(m.start).not.toHaveBeenCalled(); expect(m.stop).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
  });
  it('adopts healthy external default endpoint even when boot autostart is false', async () => {
    m.fetch.mockResolvedValue(new Response('{}', { status: 200 }));
    m.row.mockReturnValue({ api_key: 'owned-fake-persisted-key' });
    expect(await ensureGodmodeProxy('owned-adoption-external')).toBe(true);
    expect(m.config).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'http://127.0.0.1:1', apiKey: 'owned-fake-persisted-key', llmBaseUrl: 'http://127.0.0.1:1/v1',
    }));
    expect(m.initialize).toHaveBeenCalledTimes(1);
    expect(m.start).not.toHaveBeenCalled(); expect(m.stop).not.toHaveBeenCalled();
  });
  it('rehydrates a healthy persisted nondefault service without restart', async () => {
    m.fetch.mockRejectedValue(new Error('owned default offline'));
    m.row.mockReturnValue({ url: 'http://127.0.0.1:2', api_key: 'owned-fake-persisted-key', llm_base_url: 'http://127.0.0.1:1/v1' });
    m.managerHealth.mockResolvedValue(true);
    expect(await ensureGodmodeProxy('owned-adoption-persisted')).toBe(true);
    expect(m.managerHealth).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://127.0.0.1:2' }));
    expect(m.config).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'http://127.0.0.1:2', apiKey: 'owned-fake-persisted-key' }));
    expect(m.start).not.toHaveBeenCalled(); expect(m.stop).not.toHaveBeenCalled();
  });
});
