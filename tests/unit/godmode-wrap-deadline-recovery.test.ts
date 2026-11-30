import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wrapViaGodmode } from '../../apps/gateway/src/lib/godmode-guard.js';
import { GodmodeService } from '../../services/godmode/src/godmode.service.js';

const fixture = vi.hoisted(() => ({ chat: vi.fn(), healthCheck: vi.fn() }));
vi.mock('@dmr-x/utils', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@dmr-x/router', () => ({
  isMetaModel: (model: string) => model === 'auto-free',
  resolveMetaModel: (_model: string, candidates: unknown[]) => ({ resolved: candidates }),
}));
vi.mock('../../services/godmode/src/index.ts', () => ({
  getGodmodeService: () => ({ isInitialized: () => true, ...fixture }),
}));

const answer = { choices: [{ message: { content: 'wrapped' } }] };
const args = {
  requestId: 'r06', model: 'auto-free', messages: [{ role: 'user', content: 'hi' }],
  candidates: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  fixture.healthCheck.mockResolvedValue(true);
  fixture.chat.mockResolvedValue(answer);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('R06 wrap caller deadline', () => {
  it('shares one caller deadline across failed and empty attempts, including readiness time', async () => {
    let time = 1000;
    fixture.healthCheck.mockImplementation(async () => { time += 5; return true; });
    fixture.chat.mockImplementation(async (request) => {
      time += request.timeoutMs;
      if (fixture.chat.mock.calls.length === 2) return { choices: [{ message: { content: '' } }] };
      throw new Error('fixture attempt exhausted');
    });
    const candidates = ['a', 'b', 'c', 'd', 'e'].map((modelId) => ({ modelId }));
    const result = await wrapViaGodmode({
      ...args, candidates: candidates as any, timeoutMs: 100,
      requestOptions: { timeoutMs: 9999 },
    }, () => time);
    expect(result.status).toBe('unavailable');
    expect(fixture.chat.mock.calls.map(([request]) => request.timeoutMs)).toEqual([45, 45, 5]);
    expect(fixture.chat.mock.calls.map(([request]) => request.model)).toEqual(['a', 'b', 'c']);
    expect(time).toBe(1100);
  });

  it.each([0, -1])('starts no chat attempt for an exhausted budget %s', async (timeoutMs) => {
    expect((await wrapViaGodmode({ ...args, timeoutMs }, () => 0)).status).toBe('unavailable');
    expect(fixture.chat).not.toHaveBeenCalled();
  });

  it('deducts readiness that consumes the entire caller budget', async () => {
    let time = 0;
    fixture.healthCheck.mockImplementation(async () => { time = 20; return true; });
    expect((await wrapViaGodmode({ ...args, timeoutMs: 20 }, () => time)).status).toBe('unavailable');
    expect(fixture.chat).not.toHaveBeenCalled();
  });

  it('honors a smaller request-option budget instead of resetting it per attempt', async () => {
    let time = 0;
    fixture.chat.mockImplementation(async (request) => {
      time += request.timeoutMs;
      if (fixture.chat.mock.calls.length === 1) throw new Error('first unavailable');
      return answer;
    });
    expect((await wrapViaGodmode({ ...args, timeoutMs: 1000, requestOptions: { timeoutMs: 10 } }, () => time)).status).toBe('wrapped');
    expect(fixture.chat.mock.calls.map(([request]) => request.timeoutMs)).toEqual([4.5, 4.5]);
  });

  it('times out the real nonstream fetch then succeeds on the next wrapped model', async () => {
    vi.useFakeTimers();
    let time = 0;
    const fetchMock = vi.fn((_url: unknown, options: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          options.signal!.addEventListener('abort', () => {
            time += 45;
            reject(new Error('fixture timeout'));
          }, { once: true });
        });
      }
      return Promise.resolve(new Response(JSON.stringify(answer)));
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new GodmodeService({ baseUrl: 'http://godmode.test', llmBaseUrl: 'http://relay.test' });
    await service.initialize();
    fixture.chat.mockImplementation(service.chat.bind(service));
    const pending = wrapViaGodmode({ ...args, timeoutMs: 100 }, () => time);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(45);
    expect((await pending).status).toBe('wrapped');
    expect(fixture.chat.mock.calls.map(([request]) => request.timeoutMs)).toEqual([45, 45]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, options] of fetchMock.mock.calls) {
      expect(JSON.parse(String(options.body))).not.toHaveProperty('timeoutMs');
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never expands a short outer server budget to the old 8-second floor', async () => {
    vi.stubEnv('DMRX_REQUEST_TIMEOUT', '1000');
    expect((await wrapViaGodmode(args, () => 0)).status).toBe('wrapped');
    const request = fixture.chat.mock.calls[0][0];
    expect(request.timeoutMs).toBeGreaterThan(0);
    expect(request.timeoutMs).toBeLessThan(1000);
  });
});
