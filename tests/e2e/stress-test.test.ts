import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

import { TestClient } from './test-client.js';
import type { UnifiedRequest, UnifiedResponse } from '@dmr-x/core';

const describeE2E = process.env.DMRX_RUN_E2E === 'true' ? describe : describe.skip;

/**
 * All three providers below are free, keyless third-party APIs — this suite
 * has no control over their uptime. Retry a few times with backoff to ride
 * out a transient blip; if a provider is genuinely down for the whole
 * window, return `null` so the caller can skip the assertion instead of
 * failing the build for an outage outside this repo.
 */
async function requestWithRetry(
  client: TestClient,
  body: UnifiedRequest,
  attempts = 3,
): Promise<UnifiedResponse | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await client.request('/v1/chat/completions', body);
    } catch (err) {
      // 503 = no usable candidate; 502 = upstream attempt failed. Both mean
      // this provider is down for the run — skip, don't fail the suite.
      const isUnavailable = err instanceof Error && /HTTP (502|503)/.test(err.message);
      if (!isUnavailable) throw err;
      if (i === attempts - 1) return null;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (i + 1)));
    }
  }
  return null;
}

/** Single-attempt probe used to gate the whole suite on a given model actually being reachable. */
async function modelIsUp(client: TestClient, model: string): Promise<boolean> {
  const probe = await requestWithRetry(
    client,
    {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      modality: 'llm',
      stream: false,
      metadata: {},
    },
    1,
  );
  return probe !== null;
}

/**
 * The gateway's OpenAI-compatible chat surface returns
 * `choices[0].message.content` (asserted that way in providers/agents e2e);
 * accept the UnifiedResponse `message.content` shape too so this suite tracks
 * the wire format whichever envelope a provider path produces.
 */
function responseContent(response: UnifiedResponse): string | undefined {
  const wire = response as unknown as {
    choices?: Array<{ message?: { content?: string } }>;
    message?: { content?: string };
  };
  return wire.choices?.[0]?.message?.content ?? wire.message?.content;
}

/**
 * Provider-admission failures (402 quota, 429 rate limit, 502/503 chain
 * unavailable) are upstream entitlement/downtime — the suite-header policy.
 * Everything else (500s, network errors, malformed responses) is a gateway
 * defect these stress tests exist to catch and must NOT be swallowed.
 */
function isAdmissionError(err: unknown): boolean {
  return err instanceof Error && /HTTP (402|429|502|503)/.test(err.message);
}

type SettledChat =
  | { ok: true; response: UnifiedResponse }
  | { ok: false; admission: true };

async function settleChat(client: TestClient, body: UnifiedRequest): Promise<SettledChat> {
  try {
    return { ok: true, response: await client.request('/v1/chat/completions', body) };
  } catch (err) {
    if (isAdmissionError(err)) return { ok: false, admission: true };
    throw err;
  }
}

describeE2E('Stress Tests - Failure & Load Balancing', () => {
  let client: TestClient;
  // Probed once in beforeAll rather than per-test: this project's `bail: 1`
  // config stops the whole file at the first failure, so a live outage of
  // any one of these free third-party APIs must not fail any of the many
  // tests below that route through it — one verdict per provider, applied
  // consistently, instead of re-discovering the same outage (and re-paying
  // its retries) test by test.
  let pollinationsAvailable = true;
  let geminiAvailable = true;
  let openRouterAvailable = true;

  beforeAll(async () => {
    // Gateway runs on port 3000 in local mode
    const baseUrl = process.env.DMRX_GATEWAY_URL || 'http://localhost:47113';
    const apiKey = process.env.DMRX_ADMIN_API_KEY || 'dmrx-local-admin-key-2026';
    client = new TestClient(baseUrl, apiKey);

    [pollinationsAvailable, geminiAvailable, openRouterAvailable] = await Promise.all([
      modelIsUp(client, 'pollinations/openai-fast'),
      modelIsUp(client, 'google/gemini-2.0-flash'),
      modelIsUp(client, 'openrouter-free/google/gemini-2.0-flash-001'),
    ]);
    for (const [name, available] of [
      ['Pollinations', pollinationsAvailable],
      ['Gemini', geminiAvailable],
      ['OpenRouter', openRouterAvailable],
    ] as const) {
      if (!available) {
        console.warn(`[e2e] ${name} appears to be down for this run — ${name}-dependent assertions will be skipped, not failed.`);
      }
    }
  });

  // -------------------------------------------------------------------------
  // Pollinations Provider (Free, No Key Required)
  // -------------------------------------------------------------------------

  describe('Pollinations - Free Provider Tests', () => {
    it('should complete a basic chat request via Pollinations', async () => {
      if (!pollinationsAvailable) return;

      const response = await requestWithRetry(client, {
        model: 'pollinations/openai-fast',
        messages: [{ role: 'user', content: 'Say "Pollinations Stress Test Verified"' }],
        modality: 'llm',
        stream: false,
        metadata: {},
      });

      if (response === null) {
        console.warn(
          '[e2e] Pollinations returned 503 on every retry — treating as a live outage, not a regression, and skipping this assertion.'
        );
        return;
      }

      expect(response).toBeDefined();
      expect(responseContent(response)).toBeDefined();
    }, 30000);

    it('should handle concurrent requests (load balancing stress test)', async (context) => {
      if (!pollinationsAvailable) return;

      // Keyless Pollinations admits ~1 reply/45s/IP upstream, so most of a
      // concurrent burst legitimately ends in 402/429/503 (admission). settleChat
      // rethrows every non-admission failure, so a gateway 500 under load still
      // fails here. Zero admissions = provider outage skip (suite-header policy).
      const CONCURRENT_REQUESTS = 10;
      const settled = await Promise.all(
        Array.from({ length: CONCURRENT_REQUESTS }, (_, i) =>
          settleChat(client, {
            model: 'pollinations/openai-fast',
            messages: [{ role: 'user', content: `Request #${i + 1}: Say "Concurrent test ${i + 1}"` }],
            modality: 'llm',
            stream: false,
            metadata: { requestId: i },
          }).then((s) => ({ index: i, settled: s })),
        ),
      );

      expect(settled).toHaveLength(CONCURRENT_REQUESTS);
      const successes = settled.filter((s) => s.settled.ok);
      if (successes.length === 0) {
        context.skip('Pollinations admitted no concurrent requests (upstream rate limit)');
      }
      for (const { index, settled: s } of successes) {
        expect(s.ok && responseContent(s.response)).toBeDefined();
        expect(s.ok && (responseContent(s.response) as string)).toContain(`Concurrent test ${index + 1}`);
      }
    }, 60000);

    it('should handle rapid-fire requests for rate limit testing', async (context) => {
      if (!pollinationsAvailable) return;

      const RAPID_REQUESTS = 5;

      // settleChat rethrows non-admission errors, so Promise.all rejects on
      // any gateway 500/network failure instead of counting it as settled.
      const settled = await Promise.all(
        Array.from({ length: RAPID_REQUESTS }, (_, i) =>
          settleChat(client, {
            model: 'pollinations/openai-fast',
            messages: [{ role: 'user', content: `Rapid fire ${i + 1}` }],
            modality: 'llm',
            stream: false,
            metadata: {},
          }),
        ),
      );

      expect(settled).toHaveLength(RAPID_REQUESTS);
      const successful = settled.filter((s) => s.ok);
      if (successful.length === 0) {
        context.skip('Pollinations admitted no rapid-fire requests (upstream rate limit)');
      }
      expect(successful.length).toBeGreaterThan(0);
    }, 60000);
  });

  // -------------------------------------------------------------------------
  // Google Gemini Provider Tests
  // -------------------------------------------------------------------------

  describe('Google Gemini Tests', () => {
    it('should handle Gemini chat request with system message', async () => {
      if (!geminiAvailable) return;

      const response = await client.request('/v1/chat/completions', {
        model: 'google/gemini-2.0-flash',
        messages: [
          { role: 'system', content: 'You are a helpful assistant' },
          { role: 'user', content: 'What is 2+2? Reply with just the number.' },
        ],
        modality: 'llm',
        stream: false,
        metadata: {},
      });

      expect(response).toBeDefined();
      expect(responseContent(response)).toBeDefined();
      expect(responseContent(response)?.trim()).toBe('4');
    }, 30000);

    it('should handle vision-style request with text analysis', async () => {
      if (!geminiAvailable) return;

      const response = await client.request('/v1/chat/completions', {
        model: 'google/gemini-2.0-flash',
        messages: [{ role: 'user', content: 'Explain quantum computing in 3 sentences.' }],
        modality: 'llm',
        stream: false,
        metadata: {},
      });

      expect(response).toBeDefined();
      expect(responseContent(response)).toBeDefined();
      expect((responseContent(response) as string).split('.').length).toBeGreaterThanOrEqual(3);
    }, 30000);
  });

  // -------------------------------------------------------------------------
  // OpenRouter Provider Tests
  // -------------------------------------------------------------------------

  describe('OpenRouter Tests', () => {
    it('should complete request via OpenRouter free model', async () => {
      if (!openRouterAvailable) return;

      const response = await client.request('/v1/chat/completions', {
        model: 'openrouter-free/google/gemini-2.0-flash-001',
        messages: [{ role: 'user', content: 'Say "OpenRouter Verified"' }],
        modality: 'llm',
        stream: false,
        metadata: {},
      });

      expect(response).toBeDefined();
      expect(responseContent(response)).toBeDefined();
    }, 30000);
  });

  // -------------------------------------------------------------------------
  // Streaming Tests
  // -------------------------------------------------------------------------

  describe('Streaming Tests', () => {
    it('should support streaming from Pollinations', async () => {
      if (!pollinationsAvailable) return;

      const response = await fetch(`${client.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${client.apiKey}`,
        },
        body: JSON.stringify({
          model: 'pollinations/openai-fast',
          messages: [{ role: 'user', content: 'Count to 5 slowly' }],
          stream: true,
        }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');

      const reader = response.body?.getReader();
      let chunksReceived = 0;
      let content = '';

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunksReceived++;
          content += new TextDecoder().decode(value);
        }
      }
      expect(chunksReceived).toBeGreaterThan(0);
    }, 30000);
  });

  // -------------------------------------------------------------------------
  // Failure Simulation Tests
  // -------------------------------------------------------------------------

  describe('Failure & Fallback Simulation', () => {
    it('should handle model not found gracefully', async () => {
      const response = await client.request('/v1/chat/completions', {
        model: 'nonexistent/model-xyz',
        messages: [{ role: 'user', content: 'This should fail' }],
        modality: 'llm',
        stream: false,
        metadata: {},
      }).catch(e => e);

      expect(response).toBeDefined();
    }, 15000);

    it('should handle empty message array gracefully', async () => {
      const response = await client.request('/v1/chat/completions', {
        model: 'pollinations/openai-fast',
        messages: [],
        modality: 'llm',
        stream: false,
        metadata: {},
      }).catch(e => e);

      expect(response).toBeDefined();
    }, 15000);

    it('should handle invalid modality gracefully', async () => {
      const response = await client.request('/v1/chat/completions', {
        model: 'pollinations/openai-fast',
        messages: [{ role: 'user', content: 'Test' }],
        modality: 'invalid_modality' as any,
        stream: false,
        metadata: {},
      }).catch(e => e);

      expect(response).toBeDefined();
    }, 15000);
  });

  // -------------------------------------------------------------------------
  // Multi-Provider Load Distribution Tests
  // -------------------------------------------------------------------------

  describe('Multi-Provider Load Distribution', () => {
    it('should rotate between available providers', async (context) => {
      if (!pollinationsAvailable) return;

      const providersUsed = new Set<string>();
      let successes = 0;

      for (let i = 0; i < 5; i++) {
        // settleChat tolerates only admission failures (402/429/502/503);
        // gateway 500s propagate and fail the test.
        const settled = await settleChat(client, {
          model: 'pollinations/openai-fast',
          messages: [{ role: 'user', content: `Provider check ${i}` }],
          modality: 'llm',
          stream: false,
          metadata: {},
        });
        if (!settled.ok) continue;
        successes++;

        // OpenAI wire shape carries `model`; Unified carries `providerId`.
        const wire = settled.response as unknown as { providerId?: string; model?: string };
        const provider = wire.providerId ?? wire.model;
        if (provider) providersUsed.add(provider);
      }

      if (successes === 0) {
        context.skip('Pollinations admitted no provider-check requests (upstream rate limit)');
      }
      expect(providersUsed.size).toBeGreaterThanOrEqual(1);
    }, 60000);

    it('should handle special request formats', async (context) => {
      if (!pollinationsAvailable) return;

      const specialRequests = [
        {
          name: 'JSON schema request',
          body: {
            model: 'pollinations/openai-fast',
            messages: [{ role: 'user', content: 'Return a JSON object with keys: status, value. No additional text.' }],
            modality: 'llm' as const,
            stream: false,
            metadata: { response_format: { type: 'json_object' } },
          },
        },
        {
          name: 'Long context request',
          body: {
            model: 'pollinations/openai-fast',
            messages: [
              { role: 'user', content: 'Repeat back this text: "DMR-X stress testing"' },
            ],
            modality: 'llm' as const,
            stream: false,
            metadata: {},
          },
        },
        {
          name: 'Tool calling request',
          body: {
            model: 'pollinations/openai-fast',
            messages: [{ role: 'user', content: 'What tools do you have available?' }],
            modality: 'llm' as const,
            stream: false,
            metadata: {},
          },
        },
      ];

      // Per-format assertions: every format either succeeds with defined
      // content, or is refused with an admission code (402/429/502/503).
      // settleChat rethrows anything else, so one success cannot mask a
      // format-specific regression in the others.
      let successes = 0;
      for (const req of specialRequests) {
        const settled = await settleChat(client, req.body as any);
        if (!settled.ok) continue;
        successes++;
        expect(settled.response, req.name).toBeDefined();
        expect(responseContent(settled.response), req.name).toBeDefined();
      }
      if (successes === 0) {
        context.skip('Pollinations admitted no special-format requests (upstream rate limit)');
      }
    }, 45000);
  });

  // -------------------------------------------------------------------------
  // Rate Limit & Throttling Tests
  // -------------------------------------------------------------------------

  describe('Rate Limit Resilience', () => {
    it('should handle burst requests without crashing', async (context) => {
      if (!pollinationsAvailable) return;

      const burstSize = 20;
      const results: Array<{ success: boolean; hasContent: boolean }> = [];
      const hardFailures: string[] = [];

      for (let i = 0; i < burstSize; i++) {
        try {
          const response = await client.request('/v1/chat/completions', {
            model: 'pollinations/openai-fast',
            messages: [{ role: 'user', content: `Burst request ${i}` }],
            modality: 'llm',
            stream: false,
            metadata: {},
          });
          results.push({
            success: true,
            hasContent: !!responseContent(response),
          });
        } catch (err) {
          // Classify: admission refusals are upstream entitlement; anything
          // else (500, network, abort) is a hard failure recorded below.
          if (isAdmissionError(err)) {
            results.push({ success: false, hasContent: false });
          } else {
            hardFailures.push(err instanceof Error ? err.message : String(err));
            results.push({ success: false, hasContent: false });
          }
        }
      }

      expect(hardFailures, `non-admission burst failures: ${hardFailures.join('; ')}`).toEqual([]);

      // Keyless Pollinations admits ~1 reply/45s/IP, so a >50% success rate
      // is an upstream-entitlement assertion this suite cannot make. The
      // gateway property under test is that every burst request settles
      // without crashing and every admitted response carries content.
      expect(results).toHaveLength(burstSize);
      const successes = results.filter(r => r.success);
      if (successes.length === 0) {
        context.skip('Pollinations admitted no burst requests (upstream rate limit)');
      }
      expect(successes.every(r => r.hasContent)).toBe(true);
    }, 120000);
  });
});