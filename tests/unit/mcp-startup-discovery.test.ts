import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, it, expect } from 'vitest';
import { Client, SSEClientTransport } from '@modelcontextprotocol/client';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bun = process.env.DMRX_TEST_BUN ?? process.env.DMRX_BUN_PATH
  ?? (/bun(?:\.exe)?$/i.test(process.execPath) ? process.execPath : 'bun');
const definitionId = '10000000-0000-4000-8000-000000000001';
const instanceId = '20000000-0000-4000-8000-000000000001';
const bearer = 'synthetic-mcp-startup-bearer';
let emptySchema: string;
beforeAll(() => {
  if (!bun) throw new Error('Pin the existing supported executable with DMRX_TEST_BUN');
  const dir = mkdtempSync(join(tmpdir(), 'dmrx-mcp-empty-schema-'));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE'].includes(k.toUpperCase()))),
    HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir(), NODE_ENV: 'production', DMRX_DATA_DIR: dir,
  };
  const prepared = spawnSync(bun, ['--no-env-file', '--no-install', resolve(root, 'tests/fixtures/mcp-empty-db.mjs')], { cwd: dir, env, encoding: 'utf8', timeout: 20000 });
  expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
  emptySchema = join(dir, 'data.db');
});
type Attempt = { type: string; origin?: string; path?: string; allowed?: boolean; models?: string[] };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return (server.address() as { port: number }).port;
}
async function stop(server: Server) {
  await new Promise<void>((r, j) => { server.close(e => e ? j(e) : r()); server.closeAllConnections(); });
}
async function waitForHealth(base: string, child: ChildProcess, output: () => string) {
  for (let n = 0; n < 160; n++) {
    if (child.exitCode !== null) throw new Error(`MCP exited ${child.exitCode}: ${output()}`);
    try { const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(300) }); if (res.ok) return await res.json() as any; } catch { /* not listening yet */ }
    await pause(50);
  }
  throw new Error(`MCP did not listen: ${output()}`);
}
async function exercise(mode: string, extraEnv: Record<string, string> = {}) {
  if (!bun) throw new Error('Pin the existing supported executable with DMRX_TEST_BUN');
  const dir = mkdtempSync(join(tmpdir(), 'dmrx-mcp-discovery-'));
  mkdirSync(join(dir, 'home')); mkdirSync(join(dir, 'data'));
  // Reuse only our freshly migrated, verified provider/model-empty schema.
  // Migration cost is fixture setup, not an inflated MCP startup deadline.
  copyFileSync(emptySchema, join(dir, 'data', 'data.db'));
  const trace = join(dir, 'fetch.jsonl'); writeFileSync(trace, '');
  const requests: Array<{ path: string; method?: string; body: any }> = [];
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const path = new URL(req.url!, 'http://fixture').pathname;
    requests.push({ path, method: req.method, body });
    let result: any;
    if (path === '/authorized/models') result = { data: [{ id: 'discovered-owned-model', context_length: 16384 }] };
    else if (path === '/v1/agents') result = { items: [{ id: definitionId, name: 'Startup Probe', description: 'Owned fixture only' }], total: 1 };
    else if (path === `/v1/agents/${definitionId}`) result = { id: definitionId, name: 'Startup Probe' };
    else if (path === `/v1/agents/${definitionId}/instances`) result = { items: [{ id: instanceId, agentDefinitionId: definitionId, status: 'active', lifecycleState: 'ready' }] };
    else if (path === `/v1/agents/${instanceId}/chat`) result = { agentInstanceId: instanceId, agentName: 'Startup Probe', content: 'owned named response', completed: true, status: 'completed' };
    else if (path === '/v1/chat/completions') result = { id: 'owned-chat', choices: [{ message: { role: 'assistant', content: 'owned gateway response' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    else { res.statusCode = 500; result = { error: 'unexpected fixture path' }; }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(result));
  });
  const gatewayPort = await listen(gateway), origin = `http://127.0.0.1:${gatewayPort}`;
  const reservation = createServer(); const mcpPort = await listen(reservation); await stop(reservation);
  const base = `http://127.0.0.1:${mcpPort}`;
  const config = join(dir, 'dmrx-mcp.config.json');
  const transport = mode === 'sse-disabled' ? 'sse' : mode === 'stdio-disabled' ? 'stdio' : 'http';
  writeFileSync(config, JSON.stringify({ transport, port: mcpPort, host: '127.0.0.1', aggregation: { enabled: false }, telemetry: { enabled: false, enableMetrics: false, enableTracing: false }, toolSearch: { enableSemantic: false }, ...(mode === 'config-enabled' ? { modelDiscovery: { providers: ['fixture-authorized'] } } : {}) }));
  const env: Record<string, string> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE'].includes(k.toUpperCase()))),
    HOME: join(dir, 'home'), USERPROFILE: join(dir, 'home'), APPDATA: join(dir, 'home'), LOCALAPPDATA: join(dir, 'home'),
    TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir(), NODE_ENV: 'production', LOG_LEVEL: 'error',
    DMRX_DATA_DIR: join(dir, 'data'), DMRX_DB_NO_AUTO_RESTORE: 'true',
    DMRX_MCP_CONFIG: config, DMRX_MCP_API_KEY: bearer, DMRX_MCP_AGENT_API_KEY: 'synthetic-gateway-key',
    DMRX_GATEWAY_URL: origin, DMRX_MCP_CLIENT_SERVERS: '[]', DMRX_FIXTURE_PROVIDER_KEY: 'synthetic-model-catalog-key',
    DMRX_FIXTURE_ORIGIN: origin, DMRX_FIXTURE_TRACE: trace, DMRX_FIXTURE_MODE: mode,
    ...(mode === 'enabled' ? { DMRX_MCP_MODEL_DISCOVERY_PROVIDERS: '["fixture-authorized"]' } : {}), ...extraEnv,
  };
  let output = '';
  const child = spawn(bun, ['--no-env-file', '--no-install', resolve(root, 'tests/fixtures/mcp-startup-observer.mjs')], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout!.on('data', x => { output += x.toString(); }); child.stderr!.on('data', x => { output += x.toString(); });
  const exited = once(child, 'exit');
  const attempts = (): Attempt[] => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x));
  const protocol: unknown[] = [];
  try {
    if (transport !== 'http') {
      const client = new Client({ name: 'startup-alternate-transport-fixture', version: '1' });
      let stdio: Parameters<Client['connect']>[0] | undefined;
      const bootstrapNoise: string[] = [];
      if (transport === 'sse') {
        expect(await waitForHealth(base, child, () => output)).toMatchObject({ status: 'ok', transport: 'sse', sessions: 0 });
      } else {
        for (let n = 0; n < 160 && !output.includes('[config-watcher] Watching'); n++) await pause(50);
        expect(output).toContain('[config-watcher] Watching');
      }
      const beforeProtocol = attempts();
      const alternate = transport === 'sse' ? new SSEClientTransport(new URL(`${base}/sse`), {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      }) : (stdio = {
        start: async () => {},
        close: async () => {},
        send: async (message: any) => { protocol.push({ direction: 'client-to-server', message }); child.stdin!.write(JSON.stringify(message) + '\n'); },
      });
      if (stdio) {
        // The existing entrypoint writes startup diagnostics to stdout. Retain
        // that inherited noise explicitly; this is not a strict framing claim.
        let pending = '';
        child.stdout!.on('data', chunk => {
          pending += chunk.toString();
          let newline: number;
          while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
            try {
              const message = JSON.parse(line);
              if (message.jsonrpc === '2.0') { protocol.push({ direction: 'server-to-client', message }); stdio!.onmessage?.(message); }
              else bootstrapNoise.push(line);
            } catch { bootstrapNoise.push(line); }
          }
        });
        bootstrapNoise.push(...output.split('\n').filter(Boolean));
      }
      try {
        await client.connect(alternate);
        const listed = await client.listTools();
        expect(listed.tools.some(t => t.name === 'dmrx_agent_startup_probe')).toBe(true);
        const called = await client.callTool({ name: 'dmrx_agent_startup_probe', arguments: { task: 'owned alternate transport' } });
        expect(called.isError).not.toBe(true);
        expect(JSON.parse((called.content as Array<{ text: string }>)[0].text)).toMatchObject({ definitionId, instanceId, completed: true, content: 'owned named response' });
        const chat = await client.callTool({ name: 'dmrx_chat', arguments: { messages: [{ role: 'user', content: 'owned proxy fixture' }] } });
        expect(chat.isError).not.toBe(true);
        expect(JSON.stringify(chat)).toContain('owned gateway response');
        protocol.push({ transport, sdkInitializeListCall: 'passed', bootstrapNoise });
      } finally { await client.close(); }
      if (transport === 'sse') {
        for (let n = 0; n < 100; n++) {
          const health = await (await fetch(`${base}/health`)).json() as { sessions: number };
          if (health.sessions === 0) break;
          await pause(50);
        }
        expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ sessions: 0 });
      }
      await pause(100);
      return { dir, beforeProtocol, attempts: attempts(), requests, protocol };
    }
    const health = await waitForHealth(base, child, () => output);
    expect(health).toMatchObject({ status: 'ok', transport: 'streamable-http', sessions: 0 });
    const beforeProtocol = attempts();
    let session = '';
    async function rpc(method: string, id?: number, params?: unknown) {
      const body = { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) };
      const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25', ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      const sid = res.headers.get('mcp-session-id'); if (sid) session = sid;
      const text = await res.text();
      const message = text.startsWith('event:') || text.startsWith('data:') ? JSON.parse(text.split('\n').find(x => x.startsWith('data:'))!.slice(5)) : text ? JSON.parse(text) : null;
      protocol.push({ method, status: res.status, body: message });
      if (id !== undefined) { expect(res.status).toBe(200); expect(message.id).toBe(id); expect(message.error).toBeUndefined(); }
      return { res, message };
    }
    // Existing production bearer behavior remains enforced.
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    await rpc('initialize', 1, { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'startup-discovery-fixture', version: '1' } });
    expect(session).not.toBe('');
    expect((await rpc('notifications/initialized')).res.status).toBe(202);
    const listed = await rpc('tools/list', 2);
    expect(listed.message.result.tools.some((t: any) => t.name === 'dmrx_chat')).toBe(true);
    expect(listed.message.result.tools.some((t: any) => t.name === 'dmrx_agent_startup_probe')).toBe(true);
    const called = await rpc('tools/call', 3, { name: 'dmrx_agent_startup_probe', arguments: { task: 'owned fixture' } });
    expect(called.message.result.isError).not.toBe(true);
    expect(JSON.parse(called.message.result.content[0].text)).toMatchObject({ definitionId, instanceId, content: 'owned named response', completed: true });
    const chat = await rpc('tools/call', 4, { name: 'dmrx_chat', arguments: { messages: [{ role: 'user', content: 'owned proxy fixture' }] } });
    expect(chat.message.result.isError).not.toBe(true);
    expect(JSON.stringify(chat.message)).toContain('owned gateway response');
    const cleaned = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${bearer}`, 'mcp-session-id': session, 'mcp-protocol-version': '2025-11-25' } });
    expect(cleaned.status).toBe(200);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ sessions: 0 });
    await pause(100); // Give already-queued post-listen work a turn; no timers are raised.
    expect(requests.find(x => x.path === `/v1/agents/${instanceId}/chat`)?.body).toMatchObject({ maxTokens: 4096, maxSteps: 6 });
    return { dir, beforeProtocol, attempts: attempts(), requests, protocol };
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
    await stop(gateway);
    writeFileSync(join(dir, 'stdout.log'), output);
    writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ pid: child.pid, exitCode: child.exitCode, attempts: attempts(), requests, protocol }, null, 2));
    if (process.env.DMRX_TEST_EVIDENCE) {
      mkdirSync(process.env.DMRX_TEST_EVIDENCE, { recursive: true });
      writeFileSync(join(process.env.DMRX_TEST_EVIDENCE, `${mode}.json`), JSON.stringify({ dir, pid: child.pid, exitCode: child.exitCode, attempts: attempts(), requests, protocol, output }, null, 2));
    }
    // Exact owned listener readback after process cleanup.
    await expect(fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
  }
}

describe('compiled MCP entrypoint startup discovery boundary', () => {
  it('defaults to no provider fetch attempts while actual gateway-proxy protocol works', async () => {
    const result = await exercise('disabled');
    expect(result.beforeProtocol.filter(x => x.type === 'fetch' && !x.path?.startsWith('/v1/'))).toEqual([]);
    expect(result.attempts.filter(x => x.type === 'fetch' && !x.allowed)).toEqual([]);
    expect(result.requests.filter(x => !x.path.startsWith('/v1/'))).toEqual([]);
    expect(result.attempts.filter(x => x.type === 'catalog').at(-1)?.models).toEqual(['static-authorized', 'static-unrequested']);
  });
  it('has no import-time or post-listen provider fetch attempts with the unmodified real catalog', async () => {
    const result = await exercise('default-catalog');
    expect(result.attempts.filter(x => x.type === 'fetch' && !x.allowed)).toEqual([]);
    expect(result.requests.every(x => x.path.startsWith('/v1/'))).toBe(true);
    expect(result.attempts.filter(x => x.type === 'catalog').at(-1)!.models!.length).toBeGreaterThan(0);
  });
  it.each(['enabled', 'config-enabled'])('discovers only the explicitly authorized provider via %s ingress', async mode => {
    const result = await exercise(mode);
    expect(result.attempts.filter(x => x.type === 'fetch' && !x.allowed)).toEqual([]);
    expect(result.beforeProtocol.filter(x => x.type === 'fetch' && !x.path?.startsWith('/v1/')).map(x => x.path)).toEqual(['/authorized/models']);
    expect(result.requests.filter(x => !x.path.startsWith('/v1/')).map(x => x.path)).toEqual(['/authorized/models']);
    expect(result.attempts.filter(x => x.type === 'catalog').at(-1)?.models).toEqual(['discovered-owned-model', 'static-unrequested']);
  });
  it.each(['sse-disabled', 'stdio-disabled'])('preserves actual %s startup and SDK list/call without discovery', async mode => {
    const result = await exercise(mode);
    expect(result.attempts.filter(x => x.type === 'fetch' && !x.allowed)).toEqual([]);
    expect(result.requests.every(x => x.path.startsWith('/v1/'))).toBe(true);
    expect(result.attempts.filter(x => x.type === 'catalog').at(-1)?.models).toEqual(['static-authorized', 'static-unrequested']);
  });
  it('rejects a malformed discovery policy at actual entrypoint startup', async () => {
    await expect(exercise('invalid', { DMRX_MCP_MODEL_DISCOVERY_PROVIDERS: 'true' })).rejects.toThrow('Invalid MCP model discovery configuration');
  });
});
