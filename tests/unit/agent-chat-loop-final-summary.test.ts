import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

import { getDb } from '../../packages/db/src/client.js';
import { openIsolatedTestDb } from './isolated-db.js';
import { createInitialState } from '../../packages/utils/src/index.js';
import { runAgentChatLoop } from '../../apps/gateway/src/routes/agent-chat-loop.js';
import { registerToolHandler } from '../../apps/gateway/src/routes/tools.routes.js';
import { isTrustedExternalAccounting } from '../../services/router/src/inference-accounting.js';

/** Hard-cap terminal receipts preserve actual evidence without unbudgeted summary inference. */

const TENANT = { id: 'tenant-summary', name: 'tenant-summary' };

let testDb: Awaited<ReturnType<typeof openIsolatedTestDb>>;

/** A pure tool-call turn with empty content — what providers really send. */
function toolCallTurn(id = 'call_1') {
  return {
    modality: 'llm',
    requestId: 'req-1',
    providerId: 'provider-1',
    modelId: 'model-1',
    latencyMs: 1,
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, type: 'function', function: { name: 'test_tool', arguments: '{}' } }],
    },
    usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
    finishReason: 'tool_calls',
  };
}

function textTurn(content: string) {
  return {
    modality: 'llm',
    requestId: 'req-1',
    providerId: 'provider-1',
    modelId: 'model-1',
    latencyMs: 1,
    message: { role: 'assistant', content },
    usage: { prompt_tokens: 8, completion_tokens: 7, total_tokens: 15 },
    finishReason: 'stop',
  };
}

type LoopArgs = Parameters<typeof runAgentChatLoop>[0];

function buildLoopArgs(overrides: Partial<LoopArgs> = {}): LoopArgs {
  const conversation = createInitialState('conv-' + Math.random().toString(36).slice(2, 8));
  conversation.messages = [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'do the thing' },
  ];
  return {
    conversation,
    maxSteps: 10,
    model: 'test-model',
    agentTools: [],
    agentToolDefs: undefined,
    body: { messages: [{ role: 'user', content: 'do the thing' }] },
    requestId: 'req-1',
    tenant: TENANT,
    router: { route: vi.fn() } as any,
    context: {
      instanceId: 'instance-1',
      definition: { id: 'def-1', name: 'def-1', tenantId: TENANT.id, allowedTools: [] },
      instance: { id: 'instance-1', agentDefinitionId: 'def-1', configOverride: {} },
      requestId: 'req-1',
      tenantId: TENANT.id,
    } as any,
    runtime: {} as any,
    stream: false,
    onStreamEvent: vi.fn(),
    buildSystemPrompt: async () => 'system prompt',
    agentDefinition: { id: 'def-1', name: 'def-1', tenantId: TENANT.id, allowedTools: [] },
    loadedSkillIds: [],
    ...overrides,
  } as LoopArgs;
}

describe('agent-chat-loop: truthful hard-cap terminal receipt', () => {
  beforeAll(async () => {
    testDb = await openIsolatedTestDb('dmrx-final-summary-');
    registerToolHandler('test_tool', async () => ({ evidence: 'observed fixture result' }));
  });

  beforeEach(() => {
    try {
      getDb().prepare('DELETE FROM session_steps').run();
      getDb().prepare('DELETE FROM agent_sessions').run();
    } catch {
      /* ignore */
    }
  });

  afterAll(async () => {
    await testDb.close();
  });

  it('does not dispatch an unbudgeted third inference after two tool-use steps', async () => {
    // The third response is a tripwire: the hard step cap must prevent its dispatch.
    const route = vi
      .fn()
      .mockResolvedValueOnce({ response: toolCallTurn('call_0') })
      .mockResolvedValueOnce({ response: toolCallTurn('call_1') })
      .mockResolvedValueOnce({ response: textTurn('The endpoint rate-limits after 5 attempts.') });

    const result = await runAgentChatLoop(
      buildLoopArgs({ router: { route } as any, maxSteps: 2 }),
    );

    expect(route).toHaveBeenCalledTimes(2);
    expect(result.lastResponseText).toContain('[dmr-x] Run interrupted:');
    expect(result.allSteps).toHaveLength(2);
    expect(result.allSteps[1].tool_results).toEqual([]);
    expect(result.lastResponseText).not.toContain('The endpoint rate-limits after 5 attempts.');
  });

  it('does not dispatch a summary even when tool definitions are available', async () => {
    const route = vi
      .fn()
      .mockResolvedValueOnce({ response: toolCallTurn('call_0') })
      .mockResolvedValueOnce({ response: toolCallTurn('call_1') })
      .mockResolvedValueOnce({ response: textTurn('Done.') });

    await runAgentChatLoop(
      buildLoopArgs({
        router: { route } as any,
        maxSteps: 2,
        // Give the loop real tool defs so "withheld" is meaningful.
        agentToolDefs: [
          { type: 'function', function: { name: 'test_tool', description: 't', parameters: {} } },
        ] as any,
      }),
    );

    expect(route).toHaveBeenCalledTimes(2);
    expect(route.mock.calls.some(([, options]) => options?.path === '/v1/agents/summary')).toBe(false);
  });

  it('accounts only the two dispatched turns, never the unused summary fixture', async () => {
    const route = vi
      .fn()
      .mockResolvedValueOnce({ response: toolCallTurn('call_0') })
      .mockResolvedValueOnce({ response: toolCallTurn('call_1') })
      .mockResolvedValueOnce({ response: textTurn('Summary.') });

    const result = await runAgentChatLoop(
      buildLoopArgs({ router: { route } as any, maxSteps: 2 }),
    );

    expect(route).toHaveBeenCalledTimes(2);
    expect(result.totalTokensUsed).toBe(10);
    expect(result.totalPromptTokens).toBe(10);
    expect(result.totalCompletionTokens).toBe(0);
  });

  it('emits a runtime-owned interrupted receipt without calling the failing summary provider', async () => {
    const route = vi
      .fn()
      .mockResolvedValueOnce({ response: toolCallTurn('call_0') })
      .mockResolvedValueOnce({ response: toolCallTurn('call_1') })
      .mockRejectedValueOnce(new Error('provider exhausted'));
    const args = buildLoopArgs({ router: { route } as any, maxSteps: 4, holdId: 'fixture-hold', freeOnly: true });
    const result = await runAgentChatLoop(args);
    expect(route).toHaveBeenCalledTimes(3);
    for (const [request] of route.mock.calls) {
      expect(isTrustedExternalAccounting(request)).toBe(true);
      expect(request.metadata.freeTierStrategy).toBe('free_only');
    }
    expect(route.mock.calls[2][0].tools == null || route.mock.calls[2][0].tools.length === 0).toBe(true);
    expect(result.allSteps[0].tool_results[0].result).toEqual({ evidence: 'observed fixture result' });
    expect(result.lastResponseText.trim()).not.toBe('');
    expect(result.lastResponseText).toContain('[dmr-x] Run interrupted:');
    expect(result.lastResponseText).toContain('not executed');
    expect(route).toHaveBeenCalledTimes(2);
  });

  it('does not fire a summary turn when the agent already produced prose', async () => {
    // Earlier model prose remains raw evidence, not certification that pending calls ran.
    const proseWithTools = {
      ...toolCallTurn('call_0'),
      message: {
        role: 'assistant',
        content: 'Here is my finding already.',
        tool_calls: [
          { id: 'call_0', type: 'function', function: { name: 'test_tool', arguments: '{}' } },
        ],
      },
    };
    const route = vi
      .fn()
      .mockResolvedValueOnce({ response: proseWithTools })
      .mockResolvedValueOnce({ response: toolCallTurn('call_1') });

    const result = await runAgentChatLoop(
      buildLoopArgs({ router: { route } as any, maxSteps: 2 }),
    );

    expect(route).toHaveBeenCalledTimes(2);
    expect(result.lastResponseText).toContain('[dmr-x] Run interrupted:');
    expect(result.allSteps[0].message.content).toBe('Here is my finding already.');
    expect(result.allSteps[1].tool_results).toEqual([]);
  });

  it('does not fire a summary turn when the run ended without tool calls', async () => {
    const route = vi.fn().mockResolvedValueOnce({ response: textTurn('Direct reply') });

    const result = await runAgentChatLoop(
      buildLoopArgs({ router: { route } as any, maxSteps: 2 }),
    );

    expect(route).toHaveBeenCalledTimes(1);
    expect(result.lastResponseText).toBe('Direct reply');
  });
});
