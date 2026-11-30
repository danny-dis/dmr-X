import { afterEach, describe, expect, it, vi } from 'vitest';
import { GodmodeService } from '../../services/godmode/src/godmode.service.js';

vi.mock('@dmr-x/utils', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('R06 nonstream caller timeout', () => {
  it.each([25, 0, undefined])('uses caller fetch budget %s (120s only when omitted)', async (timeoutMs) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, options: RequestInit) => {
      signal = options.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('fixture fetch aborted')), { once: true });
      });
    }));
    const service = new GodmodeService({ baseUrl: 'http://godmode.test', llmBaseUrl: 'http://relay.test' });
    await service.initialize();
    const pending = service.chat({ model: 'fixture-model', messages: [], timeoutMs });
    const outcome = pending.catch((error: Error) => error.message);
    const budget = timeoutMs ?? 120000;
    if (budget > 0) {
      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(signal?.aborted).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(budget > 0 ? 1 : 0);
    expect(signal?.aborted).toBe(true);
    expect(await outcome).toBe('fixture fetch aborted');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('strips the local timeout from relay JSON without changing pipeline or tool fields', async () => {
    const fetchMock = vi.fn(async (_url: unknown, _options?: RequestInit) => new Response(JSON.stringify({ choices: [] })));
    vi.stubGlobal('fetch', fetchMock);
    const service = new GodmodeService({ baseUrl: 'http://godmode.test', llmBaseUrl: 'http://relay.test' });
    await service.initialize();
    const request = {
      model: 'fixture-model', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 25,
      tools: [{ type: 'function', function: { name: 'fixture', parameters: {} } }],
      tool_choice: 'auto', godmode: true, autotune: false,
    };
    await service.chat(request);
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const { timeoutMs: _timeoutMs, ...wireRequest } = request;
    expect(JSON.parse(String(options.body))).toEqual(wireRequest);
    expect(request.timeoutMs).toBe(25);
    expect((options.headers as Record<string, string>)['X-DMRX-Godmode-Proxy']).toBe('1');
  });
});
