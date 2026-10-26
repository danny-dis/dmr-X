import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { openIsolatedTestDb } from './isolated-db.js';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../../apps/gateway/src/routes/tools.routes.js', async (original) => ({
  ...await original<Record<string, unknown>>(),
  executeToolCall: (tc: any) => execute(tc),
}));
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
let db: Awaited<ReturnType<typeof openIsolatedTestDb>>;
let workspace: string;
async function run(turns: Call[][]) {
  const conversation = createInitialState('mutable-' + crypto.randomUUID());
  conversation.messages = [{ role: 'user', content: 'Read back the actual files.' }];
  const route = vi.fn();
  for (const calls of turns) route.mockResolvedValueOnce(turn(calls));
  route.mockResolvedValueOnce({ response: { ...turn([]).response, message: { role: 'assistant', content: 'done' }, finishReason: 'stop' } });
  const events: Array<{ event: string; data: any }> = [];
  const result = await runAgentChatLoop({
    conversation, maxSteps: turns.length + 2, model: 'fixture', agentTools: [], agentToolDefs: undefined,
    body: { messages: [{ role: 'user', content: 'Read back the actual files.' }] }, requestId: 'mutable-readback',
    tenant: { id: 'mutable-tenant', name: 'fixture' }, router: { route } as any,
    context: { instanceId: 'fixture', definition: { id: 'fixture' }, instance: { id: 'fixture', configOverride: {} } } as any,
    runtime: {} as any, stream: true, onStreamEvent: (event, data) => { events.push({ event, data }); },
    buildSystemPrompt: async () => 'Use fixture tools.', agentDefinition: { id: 'fixture', name: 'fixture', tenantId: 'mutable-tenant', allowedTools: [] }, loadedSkillIds: [],
  });
  return { result, route, events };
}
const rows = (result: Awaited<ReturnType<typeof run>>['result'], turn: number) => result.allSteps.find(s => s.turn === turn)?.tool_results ?? [];

describe('native loop mutable file readback (owned disk, scripted model)', () => {
  beforeAll(async () => { db = await openIsolatedTestDb('dmrx-mutable-readback-'); workspace = await mkdtemp(join(tmpdir(), 'dmrx-mutable-files-')); });
  afterAll(async () => { await db.close(); await rm(workspace, { recursive: true, force: true }); });
  beforeEach(() => {
    execute.mockReset();
    execute.mockImplementation(async (tc: any) => {
      const args = JSON.parse(tc.function.arguments);
      let result: unknown;
      try {
        if (tc.function.name === 'write_file') { await writeFile(join(workspace, args.path), args.content); result = { ok: true }; }
        else if (tc.function.name === 'read_file') result = { content: await readFile(join(workspace, args.path), 'utf8') };
        else if (tc.function.name === 'list_files') result = { files: await readdir(workspace) };
        else if (tc.function.name === 'search_files') result = { content: await readFile(join(workspace, args.path), 'utf8') };
        else result = { execution: execute.mock.calls.length };
      } catch (error) { result = { error: (error as Error).message }; }
      return { tool_call_id: tc.id, tool_name: tc.function.name, result };
    });
  });

  it('read-write-identical-read invokes the tool again and returns new disk bytes', async () => {
    await writeFile(join(workspace, 'invoice.mjs'), 'old arithmetic');
    const { result, route, events } = await run([
      [call('read-old', 'read_file', { path: 'invoice.mjs' })],
      [call('write', 'write_file', { path: 'invoice.mjs', content: 'qty * unitCents' })],
      [call('read-new', 'read_file', { path: 'invoice.mjs' })],
    ]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(rows(result, 0)[0].result).toEqual({ content: 'old arithmetic' });
    expect(rows(result, 2)[0].result).toEqual({ content: await readFile(join(workspace, 'invoice.mjs'), 'utf8') });
    expect(rows(result, 2)[0].deduped).toBeUndefined();
    expect(events.filter(e => e.event === 'tool_deduped')).toEqual([]);
    const transcript = route.mock.calls.at(-1)![0].messages;
    expect(transcript.find((m: any) => m.tool_call_id === 'read-new').content).not.toContain('_dmrx_note');
  });

  it('missing-create-identical-read does not replay cached ENOENT', async () => {
    const path = crypto.randomUUID() + '.test.mjs';
    const { result } = await run([
      [call('missing', 'read_file', { path })],
      [call('create', 'write_file', { path, content: 'test exists' })],
      [call('exists', 'read_file', { path })],
    ]);
    expect(rows(result, 0)[0].result).toMatchObject({ error: expect.stringContaining('ENOENT') });
    expect(rows(result, 2)[0].result).toEqual({ content: 'test exists' });
    expect(rows(result, 2)[0].deduped).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it.each(['read_file', 'list_files', 'search_files'])('%s is fresh across turns even without a native write', async name => {
    const path = 'fresh-' + crypto.randomUUID();
    await writeFile(join(workspace, path), 'first');
    const { result } = await run([[call('one', name, { path })], [call('two', name, { path })]]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(rows(result, 1)[0].deduped).toBeUndefined();
  });

  it('keeps within-turn aliases and cross-turn side-effect dedupe without dropping tool IDs', async () => {
    const args = { path: 'effect-' + crypto.randomUUID(), content: 'once' };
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

  it('fans out duplicate reads within a turn but executes again next turn', async () => {
    const path = 'alias-' + crypto.randomUUID();
    await writeFile(join(workspace, path), 'content');
    const { result } = await run([[call('a', 'read_file', { path }), call('b', 'read_file', { path })], [call('c', 'read_file', { path })]]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(rows(result, 0)[1]).toMatchObject({ deduped: 'within_turn', deduped_from: 'a' });
    expect(rows(result, 1)[0].deduped).toBeUndefined();
  });
});
