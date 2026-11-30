import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it, expect, mock } from 'bun:test';
import type { ToolCall, UnifiedRequest } from '@dmr-x/core';

// Selectively reused from 9cc9ffc:tests/unit/agent-mutable-readback.test.ts.
// Keep the real loop/dedupe; replace only tool dispatch with owned disk I/O and
// model inference with scripted turns. No gateway, MCP server or provider calls.
const execute = mock(async (tc: ToolCall) => {
  const args = JSON.parse(tc.function.arguments);
  const path = join(workspace, args.path ?? '.');
  let result: unknown;
  try {
    if (tc.function.name === 'write_file') {
      await writeFile(path, args.content);
      result = { ok: true };
    } else if (tc.function.name === 'read_file') {
      result = { content: await readFile(path, 'utf8') };
    } else if (tc.function.name === 'list_files') {
      result = { files: (await readdir(path)).sort() };
    } else if (tc.function.name === 'search_files') {
      const content = await readFile(path, 'utf8');
      result = { matches: content.split('\n').filter(line => line.includes(args.query)) };
    } else {
      throw new Error(`Unexpected fixture tool: ${tc.function.name}`);
    }
    return { tool_call_id: tc.id, tool_name: tc.function.name, result };
  } catch (error) {
    return { tool_call_id: tc.id, tool_name: tc.function.name, result: null, error: { message: (error as Error).message } };
  }
});
mock.module('../../apps/gateway/src/routes/tools.routes.js', () => ({ executeToolCall: execute }));

// This source-only checkout has no built workspace exports. Rebind packages
// to their actual source (not copies or fake accounting/stop-condition logic).
mock.module('@dmr-x/core', () => import('../../packages/core/src/index.js'));
mock.module('@dmr-x/utils', () => import('../../packages/utils/src/index.js'));
mock.module('@dmr-x/provider-catalog', () => import('../../packages/provider-catalog/src/index.js'));
mock.module('@dmr-x/router', async () => ({
  ...await import('../../services/router/src/inference-accounting.js'),
  ...await import('../../services/router/src/meta-models.js'),
}));
// Evaluation persistence is an external boundary and must not touch live data.
mock.module('@dmr-x/agent-registry', () => ({ agentRegistryService: {
  createEvaluation() { throw new Error('Unexpected evaluation persistence'); },
} }));

const { runAgentChatLoop } = await import('../../apps/gateway/src/routes/agent-chat-loop.js');
const { createInitialState } = await import('../../packages/utils/src/index.js');

type Call = { id: string; name: string; args: Record<string, unknown> };
const call = (id: string, name: string, args: Call['args']): Call => ({ id, name, args });
function turn(calls: Call[]) {
  return { response: {
    modality: 'llm', requestId: 'mutable-readback', providerId: 'fixture', modelId: 'fixture', latencyMs: 1,
    message: { role: 'assistant', content: '', tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) },
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, finishReason: 'tool_calls',
  } };
}
let workspace: string;
let previousDedupe: string | undefined;
async function run(turns: Call[][]) {
  const conversation = createInitialState('mutable-' + crypto.randomUUID());
  conversation.messages = [{ role: 'user', content: 'Read back the actual files.' }];
  const requests: UnifiedRequest[] = [];
  const route = mock(async (request: UnifiedRequest) => {
    requests.push({ ...request, messages: structuredClone(request.messages) });
    const calls = turns[requests.length - 1];
    if (calls) return turn(calls);
    if (requests.length !== turns.length + 1) throw new Error('Unexpected extra model call');
    return { response: { ...turn([]).response, message: { role: 'assistant', content: 'done' }, finishReason: 'stop' } };
  });
  const events: Array<{ event: string; data: unknown }> = [];
  type LoopArgs = Parameters<typeof runAgentChatLoop>[0];
  const result = await runAgentChatLoop({
    conversation, maxSteps: turns.length + 2, model: 'fixture', agentTools: [], agentToolDefs: undefined,
    body: { messages: [{ role: 'user', content: 'Read back the actual files.' }] }, requestId: 'mutable-readback',
    tenant: { id: 'mutable-tenant', name: 'fixture' }, router: { route } as unknown as LoopArgs['router'],
    context: { instanceId: 'fixture', definition: { id: 'fixture' }, instance: { id: 'fixture', configOverride: {} } } as LoopArgs['context'],
    runtime: {} as LoopArgs['runtime'], stream: true, onStreamEvent: (event, data) => { events.push({ event, data }); },
    buildSystemPrompt: async () => 'Use fixture tools.', agentDefinition: { id: 'fixture', name: 'fixture', tenantId: 'mutable-tenant', allowedTools: [] }, loadedSkillIds: [],
  });
  expect(route).toHaveBeenCalledTimes(turns.length + 1);
  expect(result.lastResponseText).toBe('done');
  expect(result.totalPromptTokens).toBe(turns.length + 1);
  expect(result.totalCompletionTokens).toBe(turns.length + 1);
  expect(result.totalTokensUsed).toBe((turns.length + 1) * 2);
  expect(result.totalCost).toBe(0);
  const ids = turns.flatMap(calls => calls.map(c => c.id));
  const toolMessages = conversation.messages.filter(m => m.role === 'tool');
  expect(toolMessages.map(m => m.tool_call_id)).toEqual(ids);
  return { result, requests, events, toolMessages };
}
const rows = (result: Awaited<ReturnType<typeof run>>['result'], turn: number) => result.allSteps.find(s => s.turn === turn)?.tool_results ?? [];

describe('native loop mutable file readback (owned disk, scripted model)', () => {
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'dmrx-mutable-files-'));
    execute.mockClear();
    previousDedupe = process.env.DMRX_AGENT_TOOL_DEDUPE;
    delete process.env.DMRX_AGENT_TOOL_DEDUPE;
  });
  afterEach(async () => {
    if (previousDedupe === undefined) delete process.env.DMRX_AGENT_TOOL_DEDUPE;
    else process.env.DMRX_AGENT_TOOL_DEDUPE = previousDedupe;
    await rm(workspace, { recursive: true, force: true });
  });

  it('read-write-identical-read returns current full disk bytes in the same conversation', async () => {
    const content = '\uFEFFqty * unitCents\r\n' + 'full bytes: café 漢字\n'.repeat(200) + 'END\n';
    await writeFile(join(workspace, 'invoice.mjs'), 'old arithmetic');
    const { result, requests, events, toolMessages } = await run([
      [call('read-old', 'read_file', { path: 'invoice.mjs' })],
      [call('write', 'write_file', { path: 'invoice.mjs', content })],
      [call('read-new', 'read_file', { path: 'invoice.mjs' })],
    ]);
    expect(rows(result, 0)[0].result).toEqual({ content: 'old arithmetic' });
    expect(await readFile(join(workspace, 'invoice.mjs'), 'utf8')).toBe(content);
    expect(rows(result, 2)[0].result).toEqual({ content });
    expect(rows(result, 2)[0].deduped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(3);
    expect(events.filter(e => e.event === 'tool_deduped')).toEqual([]);
    const message = toolMessages.find(m => m.tool_call_id === 'read-new')!;
    expect(JSON.parse(message.content as string)).toEqual({ content });
    expect(requests.at(-1)!.messages).toContainEqual(message);
  });

  it('missing-create-identical-read succeeds without erasing original ENOENT evidence', async () => {
    const path = 'created.test.mjs';
    const { result, toolMessages } = await run([
      [call('missing', 'read_file', { path })],
      [call('create', 'write_file', { path, content: 'test exists' })],
      [call('exists', 'read_file', { path })],
    ]);
    expect(rows(result, 0)[0]).toMatchObject({ result: null, error: { message: expect.stringContaining('ENOENT') } });
    expect(JSON.parse(toolMessages[0].content as string)).toEqual({ error: expect.stringContaining('ENOENT') });
    expect(rows(result, 2)[0].result).toEqual({ content: 'test exists' });
    expect(rows(result, 2)[0].error).toBeUndefined();
    expect(rows(result, 2)[0].deduped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('identical list_files sees a file created on the intervening turn', async () => {
    const { result } = await run([
      [call('list-before', 'list_files', { path: '.' })],
      [call('create', 'write_file', { path: 'new.txt', content: 'new file' })],
      [call('list-after', 'list_files', { path: '.' })],
    ]);
    expect(rows(result, 0)[0].result).toEqual({ files: [] });
    expect(rows(result, 2)[0].result).toEqual({ files: ['new.txt'] });
    expect(rows(result, 2)[0].deduped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('identical search_files sees changed matching lines after a write', async () => {
    await writeFile(join(workspace, 'search.txt'), 'unrelated\nTODO old\n');
    const args = { path: 'search.txt', query: 'TODO' };
    const { result } = await run([
      [call('search-before', 'search_files', args)],
      [call('write', 'write_file', { path: 'search.txt', content: 'TODO new\nunrelated\nTODO second\n' })],
      [call('search-after', 'search_files', args)],
    ]);
    expect(rows(result, 0)[0].result).toEqual({ matches: ['TODO old'] });
    expect(rows(result, 2)[0].result).toEqual({ matches: ['TODO new', 'TODO second'] });
    expect(rows(result, 2)[0].deduped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it.each(['read_file', 'list_files', 'search_files'])('%s is fresh across turns even without a native write', async name => {
    const path = name === 'list_files' ? '.' : 'fresh.txt';
    await writeFile(join(workspace, 'fresh.txt'), 'first');
    const { result } = await run([[call('one', name, { path, query: 'first' })], [call('two', name, { path, query: 'first' })]]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(rows(result, 1)[0].deduped).toBeUndefined();
  });

  it('keeps within-turn aliases and cross-turn side-effect dedupe without dropping tool IDs', async () => {
    const args = { path: 'effect.txt', content: 'once' };
    const { result } = await run([
      [call('write-one', 'write_file', args), call('write-alias', 'write_file', args)],
      [call('write-repeat', 'write_file', args)],
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(rows(result, 0).map(r => r.tool_call_id)).toEqual(['write-one', 'write-alias']);
    expect(rows(result, 0)[1]).toMatchObject({ deduped: 'within_turn', deduped_from: 'write-one' });
    expect(rows(result, 1)[0]).toMatchObject({ deduped: 'cross_turn', deduped_from: 'write-one' });
    expect(await readFile(join(workspace, args.path), 'utf8')).toBe('once');
  });

  it('does not replay a write after a fresh read, even when doing so would alter current bytes', async () => {
    const first = { path: 'effect.txt', content: 'first' };
    const { result } = await run([
      [call('write-first', 'write_file', first)],
      [call('write-second', 'write_file', { ...first, content: 'second' })],
      [call('read', 'read_file', { path: first.path })],
      [call('write-repeat', 'write_file', first)],
      [call('read-current', 'read_file', { path: first.path })],
    ]);
    expect(rows(result, 3)[0]).toMatchObject({ deduped: 'cross_turn', deduped_from: 'write-first' });
    expect(rows(result, 4)[0].result).toEqual({ content: 'second' });
    expect(await readFile(join(workspace, first.path), 'utf8')).toBe('second');
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('fans out duplicate read IDs within a turn but executes again next turn', async () => {
    await writeFile(join(workspace, 'alias.txt'), 'content');
    const args = { path: 'alias.txt' };
    const { result } = await run([[call('a', 'read_file', args), call('b', 'read_file', args)], [call('c', 'read_file', args)]]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(rows(result, 0)[1]).toMatchObject({ deduped: 'within_turn', deduped_from: 'a', result: { content: 'content' } });
    expect(rows(result, 1)[0].deduped).toBeUndefined();
  });

  it('keeps failed write protection rather than retrying a persistent side-effect error across turns', async () => {
    const args = { path: 'absent-dir/file.txt', content: 'not written' };
    const { result } = await run([[call('failed-write', 'write_file', args)], [call('repeat', 'write_file', args)]]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(rows(result, 0)[0].error.message).toContain('ENOENT');
    expect(rows(result, 1)[0]).toMatchObject({ deduped: 'cross_turn', deduped_from: 'failed-write', error: rows(result, 0)[0].error });
  });
});
