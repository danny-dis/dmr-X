import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as runtime from '../../../apps/gateway/src/lib/provider-runtime-reconcile.js';

// Import only the EXISTING runtime module as a namespace: baseline exports are
// sufficient. RED must be a behavioral assertion, never a missing new import.
const serverPath = new URL('../../../apps/gateway/src/server.ts', import.meta.url);
const source = ts.createSourceFile('server.ts', readFileSync(serverPath, 'utf8'), ts.ScriptTarget.Latest, true);
const createServer = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'createServer');
if (!createServer?.body) throw new Error('Production createServer missing');
function declaration(name: string): ts.VariableStatement {
  const matches = createServer!.body!.statements.filter((node): node is ts.VariableStatement =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some(d =>
      ts.isIdentifier(d.name) && d.name.text === name));
  if (matches.length !== 1) throw new Error(`Expected one production closure: ${name}`);
  return matches[0]!;
}
const background = declaration('runBackgroundInit');
const arrow = background.declarationList.declarations[0]!.initializer;
if (!arrow || !ts.isArrowFunction(arrow) || !ts.isBlock(arrow.body)) throw new Error('Expected boot arrow');
const detached = arrow.body.statements.filter((node): node is ts.ExpressionStatement =>
  ts.isExpressionStatement(node) && ts.isVoidExpression(node.expression));
if (detached.length !== 1) throw new Error('Expected exactly one top-level detached boot task');
const operand = detached[0]!.expression as ts.VoidExpression;
// Observe the actual detached Promise, preserving its entire body and awaits.
// This adds lifecycle observation only, NOT a second boot/reconciliation algorithm.
const observed = ts.transform(background, [context => root => ts.visitNode(root, function visit(node): ts.VisitResult<ts.Node> {
  if (node === operand) return ts.factory.createCallExpression(ts.factory.createIdentifier('trackBackgroundTask'), undefined, [operand.expression]);
  return ts.visitEachChild(node, visit, context);
}) as ts.VariableStatement]);
const printer = ts.createPrinter();
const code = ts.transpileModule([
  declaration('refreshCandidates').getText(source), declaration('seedEnvKeysToProviderKeys').getText(source),
  printer.printNode(ts.EmitHint.Unspecified, observed.transformed[0]!, source),
  'return { refreshCandidates, runBackgroundInit };',
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
observed.dispose();

export function compileBootClosures(dependencies: Record<string, unknown>) {
  const tasks: Promise<unknown>[] = [];
  const bindings = { ...runtime, ...dependencies, trackBackgroundTask: (task: Promise<unknown>) => {
    tasks.push(task); void task.catch(() => undefined); return task;
  } };
  const boot = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
  return {
    ...boot,
    async run() {
      const index = tasks.length;
      boot.runBackgroundInit();
      if (tasks.length !== index + 1) throw new Error('Actual boot task was not captured');
      await tasks[index];
    },
    async drain() { await Promise.allSettled(tasks); },
  };
}

export function barrier<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// A failure fuse only: barriers/event-loop drains, never wall time, schedule the
// intended interleaving. Clear the owned timer for success AND rejection.
export async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fuse = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Fixture boundary did not drain')), 1500);
  });
  try { return await Promise.race([promise, fuse]); }
  finally { clearTimeout(timer); }
}
