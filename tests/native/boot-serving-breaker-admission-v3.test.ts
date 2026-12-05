import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { ProviderUnavailableError, type UnifiedRequest, type UnifiedResponse } from '@dmr-x/core';
import type { ProviderAdapter } from '../../services/adapters/src/adapter.interface.js';
import { AdapterRegistry } from '../../services/adapters/src/adapter-registry.js';
import { GenericOpenAIAdapter } from '../../services/adapters/src/generic-openai/generic-openai.adapter.js';
import { createGatewayAdapterExecutor } from '../../apps/gateway/src/lib/adapter-executor.js';
import { createModelOutputLimitResolver } from '../../apps/gateway/src/lib/model-output-limit.js';

// The rejected proposal is read as source, never installed or imported. Only
// the actual public decoration and executor registration are extracted.
const proposal = process.env.DMRX_BOOT_SERVING_PROPOSAL;
if (proposal !== undefined && proposal !== '1') throw new Error('Invalid source-selection control');
const sourceUrl = proposal === '1'
  ? new URL('../../../DMR-X-reliability-evidence-20261024/boot-repair-stage-v2/source-current/apps/gateway/src/server.ts', import.meta.url)
  : new URL('../../apps/gateway/src/server.ts', import.meta.url);
const rawSource = readFileSync(sourceUrl, 'utf8');
console.log('BOOT_SERVING_SOURCE_BIND:', JSON.stringify({ mode: proposal === '1' ? 'rejected-v2-proposal' : 'candidate', sha256: createHash('sha256').update(rawSource).digest('hex') }));
const source = ts.createSourceFile('server.ts', rawSource, ts.ScriptTarget.Latest, true);
const owner = source.statements.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === 'createServer');
if (!owner?.body) throw new Error('Actual createServer body missing');
const calls = owner.body.statements.filter(ts.isExpressionStatement).map(n => n.expression).filter(ts.isCallExpression);
function targets(call: ts.CallExpression, receiver: string, method: string): boolean {
  const expression = call.expression;
  return ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
    && expression.expression.text === receiver && expression.name.text === method;
}
const getter = calls.filter(c => {
  const name = c.arguments[0];
  return targets(c, 'server', 'decorate') && !!name && ts.isStringLiteral(name) && name.text === 'getAdapter';
});
const installer = calls.filter(c => targets(c, 'router', 'setAdapterExecutor'));
if (getter.length !== 1 || installer.length !== 1) throw new Error('Expected unique actual serving boundaries');
const code = ts.transpileModule(`${getter[0]!.getText(source)};\n${installer[0]!.getText(source)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
type Lookup = (id: string) => ProviderAdapter | undefined;
type Executor = { execute(providerId: string, modelId: string, request: UnifiedRequest): Promise<UnifiedResponse> };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

function fixture(providerId: string) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  // The extracted registration constructs the real output-limit resolver,
  // which prepares its catalog statement against model_profiles at install.
  db.exec('CREATE TABLE model_profiles (provider_id TEXT, model_id TEXT, max_output_tokens INTEGER)');
  const name = 'breaker-fixture';
  db.prepare('INSERT INTO providers VALUES (?,?)').run(providerId, name);
  const registry = new AdapterRegistry();
  const adapter = new GenericOpenAIAdapter(name);
  registry.register(adapter);
  const admitted = new Error('FIXTURE_TRANSPORT_ENTRY');
  const transport = spyOn(adapter, 'execute').mockRejectedValue(admitted);
  let lookup: Lookup | undefined;
  let executor: Executor | undefined;
  const server = {
    decorate(key: string, value: Lookup) {
      if (key !== 'getAdapter') throw new Error('Unexpected decoration');
      lookup = value;
    },
    getAdapter(id: string) {
      if (!lookup) throw new Error('Actual decoration not installed');
      return lookup(id);
    },
  };
  const router = { setAdapterExecutor(value: Executor) { executor = value; } };
  new Function('server', 'router', 'adapterRegistry', 'db', 'ProviderUnavailableError', 'createGatewayAdapterExecutor', 'createModelOutputLimitResolver', code)(server, router, registry, db, ProviderUnavailableError, createGatewayAdapterExecutor, createModelOutputLimitResolver);
  if (!executor || !lookup) throw new Error('Actual serving installation did not execute');
  const installedExecutor: Executor = executor;
  cleanup.push(async () => { transport.mockRestore(); await registry.disposeAll(); db.close(); });
  return { registry, adapter, transport, admitted, lookup, executor: installedExecutor, name };
}
const request: UnifiedRequest = { modality: 'llm', model: 'inbound-alias', messages: [{ role: 'user', content: 'fixture only' }] };
for (const providerId of ['dff781bf-fc42-447d-8986-36683151e93f', 'breaker-fixture']) {
  test(`public serving respects open breaker for ${providerId === 'breaker-fixture' ? 'name/name' : 'UUID/name'}`, async () => {
    const f = fixture(providerId);
    for (let i = 0; i < 5; i++) f.registry.recordFailure(f.name);
    expect(f.registry.get(f.name)).toBeUndefined();
    expect(f.registry.peek(f.name)).toBe(f.adapter); // Administrative lookup remains possible.
    let failure: unknown;
    try { await f.executor.execute(providerId, 'resolved-model', request); }
    catch (error) { failure = error; }
    expect(f.transport).toHaveBeenCalledTimes(0);
    expect(failure).toBeInstanceOf(ProviderUnavailableError);
    expect(f.lookup(providerId)).toBeUndefined();
  });
  test(`closed-breaker serving still dispatches for ${providerId === 'breaker-fixture' ? 'name/name' : 'UUID/name'}`, async () => {
    const f = fixture(providerId);
    await expect(f.executor.execute(providerId, 'resolved-model', request)).rejects.toBe(f.admitted);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(f.transport.mock.calls[0]?.[0]).toEqual({ ...request, model: 'resolved-model' });
    expect(f.lookup(providerId)).toBe(f.adapter);
  });
}
