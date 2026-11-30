import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';

import { getDb } from '../../packages/db/src/client.js';
import { openIsolatedTestDb } from './isolated-db.js';
import { createInitialState } from '../../packages/utils/src/index.js';
import { runAgentChatLoop } from '../../apps/gateway/src/routes/agent-chat-loop.js';
import { registerToolHandler } from '../../apps/gateway/src/routes/tools.routes.js';
import { isTrustedExternalAccounting } from '../../services/router/src/inference-accounting.js';

/**
 * Regression: a step-limited agent run returned the GATEWAY's placeholder text
 * instead of the agent's own answer.
 *
 * The ReAct loop breaks the moment `turn === maxSteps - 1`. When that final turn
 * carries tool calls, those calls are discarded AND the model never gets a turn
 * to speak about the work it already did, so the run ends with no prose at all.
 * The previous fix papered over this by synthesising "Reached the N-step limit
 * after calling: ..." — which made an empty-reply benchmark report success while
 * every tool-using agent had in fact produced nothing.
 *
 * Measured on the real DMR-X agent fleet (24 agents, concurrency 6, maxSteps=2):
 * all 10 tool-using agents returned 128-144 characters — exactly the synthesised
 * placeholder — while the 7 agents that answered directly returned 972-7479
 * characters of real prose. "0 empty replies" was a measurement artifact.
 *
 * The historical post-cap summary was superseded by a runtime interruption
 * receipt. Real tools-withheld recovery is tested with admitted headroom below.
 */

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

const PLACEHOLDER_PREFIX = '[dmr-x] No agent output produced';

describe('agent-chat-loop: final summary turn on step limit', () => {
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

  it.each(['answer', 'error'])('does not dispatch a queued %s after the hard pending-tool cap', async (queued) => {
    const first = toolCallTurn('call_0');
    first.message.content = 'Here is my finding already.';
    const pendingTurn = toolCallTurn('call_1');
    (first.usage as any).cost = 0.001;
    (pendingTurn.usage as any).cost = 0.002;
    const route = vi.fn().mockResolvedValueOnce({ response: first })
      .mockResolvedValueOnce({ response: pendingTurn });
    if (queued === 'answer') route.mockResolvedValueOnce({ response: textTurn('Unexecuted summary') });
    else route.mockRejectedValueOnce(new Error('undispatched failure'));
    const evaluateExecution = vi.fn().mockResolvedValue(null);
    const args = buildLoopArgs({ router: { route } as any, maxSteps: 2,
      runtime: { evaluateExecution } as any, executionId: 'fixture-execution' });
    const result = await runAgentChatLoop(args);
    expect(route).toHaveBeenCalledTimes(2);
    expect(args.conversation.status).toBe('interrupted');
    expect(result.lastResponseText).toBe('[dmr-x] Run interrupted: the tool-use step limit was reached. The final requested tool calls were not executed. Earlier model output and actual tool results remain in all_steps; pending calls are not proof of completed work.');
    expect(result.lastResponseText).not.toContain('Here is my finding already.');
    expect(result.allSteps).toHaveLength(2);
    expect(result.allSteps[0].message.content).toBe('Here is my finding already.');
    expect(result.allSteps[0].tool_results[0].result).toEqual({ evidence: 'observed fixture result' });
    expect(result.allSteps[1].tool_calls[0].id).toBe('call_1');
    expect(result.allSteps[1].tool_results).toEqual([]);
    expect(args.conversation.messages.some((m: any) => m.role === 'assistant' && m.content === 'Here is my finding already.')).toBe(true);
    const pending: any = args.conversation.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_1');
    expect(JSON.parse(pending.content)).toEqual({ executed: false, error: 'Tool call was not executed because the run reached its step limit.' });
    expect(args.conversation.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'call_0' && m.content.includes('observed fixture result'))).toBe(true);
    expect(result.totalTokensUsed).toBe(10);
    expect(result.totalPromptTokens).toBe(10);
    expect(result.totalCompletionTokens).toBe(0);
    expect(result.totalCost).toBeCloseTo(0.003);
    expect(result.finalUsage).toEqual(pendingTurn.usage);
    expect(evaluateExecution.mock.calls[0][1]).toMatchObject({ status: 'error', error: 'step_limit' });
  });

  it('returns an actual tools-withheld recovery answer within admitted headroom and accounts all usage', async () => {
    const route = vi.fn().mockResolvedValueOnce({ response: toolCallTurn('call_0') })
      .mockResolvedValueOnce({ response: textTurn('<thought>hidden</thought>') })
      .mockResolvedValueOnce({ response: textTurn('The observed fixture result is available.') });
    const args = buildLoopArgs({ router: { route } as any, maxSteps: 4, holdId: 'fixture-hold', freeOnly: true,
      agentToolDefs: [{ type: 'function', function: { name: 'test_tool', description: 't', parameters: {} } }] as any });
    const result = await runAgentChatLoop(args);
    expect(route).toHaveBeenCalledTimes(3);
    expect(route.mock.calls[0][0].tools).toHaveLength(1);
    expect(route.mock.calls[2][0].tools == null || route.mock.calls[2][0].tools.length === 0).toBe(true);
    for (const [request] of route.mock.calls) {
      expect(isTrustedExternalAccounting(request)).toBe(true);
      expect(request.metadata.freeTierStrategy).toBe('free_only');
    }
    expect(result.lastResponseText).toBe('The observed fixture result is available.');
    expect(result.lastResponseText).not.toContain(PLACEHOLDER_PREFIX);
    expect(result.allSteps[0].tool_results[0].result).toEqual({ evidence: 'observed fixture result' });
    expect(result.totalTokensUsed).toBe(35);
    expect(result.totalPromptTokens).toBe(21);
    expect(result.totalCompletionTokens).toBe(14);
    expect(result.totalCost).toBe(0);
    expect(result.finalUsage).toEqual(textTurn('answer').usage);
  });

  it('uses the marked fallback after an actually dispatched tools-withheld transport failure', async () => {
    const route = vi.fn().mockResolvedValueOnce({ response: toolCallTurn('call_0') })
      .mockResolvedValueOnce({ response: textTurn('<thought>hidden</thought>') })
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
    expect(result.lastResponseText).toContain(PLACEHOLDER_PREFIX);
    expect(result.totalTokensUsed).toBe(20);
    expect(result.totalPromptTokens).toBe(13);
    expect(result.totalCompletionTokens).toBe(7);
    expect(result.totalCost).toBe(0);
    expect(result.finalUsage).toEqual(textTurn('thought').usage);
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
