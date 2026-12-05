import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const mode = process.argv[2];
const directory = process.env.DMRX_FATAL_DIRECTORY;
const entry = process.env.DMRX_FATAL_ENTRY;
if (!directory || !entry) throw new Error('Owned fixture directory and actual DB entry are required');
const journal = path.join(directory, 'journal.jsonl');
const privateReason = 'FATAL_FIXTURE_PRIVATE_CREDENTIAL_DO_NOT_LOG';
const mark = (event, fields = {}) => fs.appendFileSync(journal, JSON.stringify({ event, at: Date.now(), ...fields }) + '\n');

async function main() {
  const { initDb, closeDb } = await import(pathToFileURL(entry).href);
  mark('imported', { entry, runtime: typeof Bun === 'undefined' ? 'node' : 'bun' });
  if (mode === 'duplicate-registration') {
    const before = process.listenerCount('uncaughtException');
    const second = typeof Bun === 'undefined'
      ? pathToFileURL(entry).href + '?duplicate-fatal-registration=1'
      : pathToFileURL(path.resolve(path.dirname(entry), '../dist/client.js')).href;
    await import(second);
    const after = process.listenerCount('uncaughtException');
    mark('duplicate-registration', { before, after, second });
    assert.equal(after, before + 1);
  }
  process.on('exit', code => mark('exit', { code }));
  // Installed AFTER the real DB handlers, so these observe the immediate code
  // without performing cleanup, logging the reason, or forcing an exit.
  process.on('uncaughtException', () => mark('fatal-observed', { category: 'uncaughtException', exitCode: process.exitCode ?? 0 }));
  process.on('unhandledRejection', () => mark('fatal-observed', { category: 'unhandledRejection', exitCode: process.exitCode ?? 0 }));
  if (mode === 'import-only') { mark('clean-import'); return; }

  const db = await initDb();
  db.exec('CREATE TABLE fatal_fixture (id INTEGER PRIMARY KEY, marker TEXT NOT NULL)');
  db.transaction(() => db.prepare('INSERT INTO fatal_fixture (id, marker) VALUES (?, ?)').run(1, 'committed-before-fatal'));

  // Observe/inject only the filesystem await already used by the actual flush.
  // The DB module and its private flush/emergencyFlush are never replaced.
  const originalMkdir = fs.promises.mkdir.bind(fs.promises);
  fs.promises.mkdir = async (...args) => {
    mark('flush-start');
    if (mode === 'flush-failure') throw new Error('controlled flush boundary failure');
    if (mode === 'flush-hang') return new Promise(() => {});
    if (mode === 'overlap') await new Promise(resolve => setTimeout(resolve, 100));
    return originalMkdir(...args);
  };
  mark('ready', { mode, marker: 'committed-before-fatal' });

  if (mode === 'explicit-close') { await closeDb(); mark('closed'); return; }
  if (mode === 'handled') {
    try { throw new Error(privateReason); } catch { mark('handled-exception'); }
    await Promise.reject(new Error(privateReason)).catch(() => mark('handled-rejection'));
    await closeDb();
    mark('closed');
    return;
  }
  if (mode === 'before-exit') return;
  if (mode === 'sigint' || mode === 'sigterm') {
    process.emit(mode === 'sigint' ? 'SIGINT' : 'SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 25));
    await closeDb();
    mark('signal-control-complete');
    return;
  }
  if (mode === 'harness-assertion') {
    // main().catch below must report assertion failure explicitly; the product
    // fatal listeners must never manufacture a passing fixture/harness result.
    assert.equal('actual', 'expected');
  }
  if (mode === 'log-failure') {
    const writeSync = fs.writeSync;
    fs.writeSync = (fd, ...args) => {
      if (fd === 2) throw new Error('controlled diagnostic sink failure');
      return writeSync(fd, ...args);
    };
  }
  if (mode === 'keepalive') setInterval(() => {}, 1000);
  setImmediate(() => {
    if (mode === 'rejection') { void Promise.reject(new Error(privateReason)); return; }
    if (mode === 'overlap') setImmediate(() => { void Promise.reject(new Error(privateReason)); });
    throw new Error(privateReason);
  });
}

// Explicitly handle all setup/assertion failures. No raw Error/private reason
// is logged, and exit2 distinguishes setup errors from the real fatal policy.
main().catch(error => {
  const assertion = error?.code === 'ERR_ASSERTION';
  mark(assertion ? 'harness-assertion-failed' : 'setup-failed');
  process.exitCode = assertion ? 1 : 2;
});
