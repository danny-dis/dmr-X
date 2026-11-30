import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@dmr-x/quota', () => ({
  keyRotationService: { getNextKey: () => 'fixture-key', registerKeys() {}, loadKeys: () => [] },
  supportsRateLimitHeaders: () => false,
  getRateLimitTracker: () => ({ trackResponse() {}, learnLimitFromError() {} }),
  parseLimitFromError: () => undefined,
}));
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it('diagnoses the remaining Generic hook-failure fake-clock entry', async () => {
  vi.useFakeTimers();
  const adapter = new GenericOpenAIAdapter('fixture-diagnostic');
  await adapter.initialize({ baseUrl: 'https://offline.invalid/v1', apiKey: 'fixture-key' });
  adapter.setKeys(['fixture-key']);
  const failure = new Error('fixture hook failure');
  adapter.onAfterSuccess(async () => { throw failure; });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ cancel() {} }))));
  expect(await adapter.execute({ modality: 'llm', model: 'fixture', messages: [{role:'user',content:'hello'}], metadata:{} }, { timeoutMs:100 }).catch(error => error)).toBe(failure);
  vi.runAllTicks();
  const clock = (setTimeout as unknown as { clock: {timerHeap?: {timers: Array<{type?:string,delay?:number,callAt?:number,func?:{name?:string}}>},jobs?:unknown[]} }).clock;
  const timerCount = vi.getTimerCount();
  console.log('[TIMER_DIAG]', JSON.stringify({
    countBeforeLogging: timerCount,
    timers: (clock.timerHeap?.timers ?? []).map(timer => ({type:timer.type,delay:timer.delay,callAt:timer.callAt,handler:timer.func?.name})),
    jobs: clock.jobs?.length ?? 0,
  }));
  expect(timerCount).toBe(0);
});
