import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export const CLAUDE_MANAGED_FIELDS = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
] as const;
type Field = typeof CLAUDE_MANAGED_FIELDS[number];
type ObjectValue = Record<string, unknown>;
type Slot = { present: false } | { present: true; value: string };
type ActiveReceipt = {
  version: 1; active: true; envPresent: boolean;
  fields: Record<Field, { original: Slot; applied: Slot }>;
};
type Receipt = ActiveReceipt | { version: 1; active: false };
const own = (object: ObjectValue, key: string) => Object.hasOwn(object, key);
const object = (value: unknown): value is ObjectValue => typeof value === 'object' && value !== null && !Array.isArray(value);
export const claudeReceiptPath = (settingsPath: string): string => `${settingsPath}.dmrx-receipt.json`;

function assertRegularFile(file: string): void {
  try {
    if (!lstatSync(file).isFile()) throw new Error();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Claude settings/receipt must be a regular file (no symlinks)');
  }
}

function parseFile(file: string, label: string): unknown {
  assertRegularFile(file);
  try { return JSON.parse(readFileSync(file, 'utf8')) as unknown; }
  catch { throw new Error(`Invalid JSON in Claude ${label}`); }
}

function validateSettings(config: unknown): asserts config is ObjectValue {
  if (!object(config)) throw new Error('Invalid JSON in Claude settings: expected a JSON object');
  for (const key of ['env', 'projectSettings']) {
    if (own(config, key) && !object(config[key])) throw new Error(`Invalid "${key}" in Claude settings: expected a JSON object`);
  }
  const env = (config.env ?? {}) as ObjectValue;
  for (const key of CLAUDE_MANAGED_FIELDS) {
    if (own(env, key) && typeof env[key] !== 'string') throw new Error(`Invalid managed Claude field: ${key}`);
  }
}

function exactKeys(value: ObjectValue, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => own(value, key));
}

function validSlot(value: unknown): value is Slot {
  return object(value) && (value.present === false ? exactKeys(value, ['present'])
    : value.present === true && exactKeys(value, ['present', 'value']) && typeof value.value === 'string');
}

function readReceipt(settingsPath: string): Receipt | undefined {
  const file = claudeReceiptPath(settingsPath);
  assertRegularFile(file);
  if (!existsSync(file)) return undefined;
  const value = parseFile(file, 'restoration receipt');
  if (object(value) && value.version === 1) {
    if (value.active === false && exactKeys(value, ['version', 'active'])) return { version: 1, active: false };
    if (value.active === true && exactKeys(value, ['version', 'active', 'envPresent', 'fields']) &&
      typeof value.envPresent === 'boolean' && object(value.fields) && exactKeys(value.fields, CLAUDE_MANAGED_FIELDS)) {
      const fields = value.fields;
      if (CLAUDE_MANAGED_FIELDS.every(key => {
        const entry = fields[key];
        return object(entry) && exactKeys(entry, ['original', 'applied']) && validSlot(entry.original) && validSlot(entry.applied);
      })) return value as ActiveReceipt;
    }
  }
  throw new Error('Invalid Claude restoration receipt; manual restore needed');
}

function slot(env: ObjectValue, key: Field): Slot {
  return own(env, key) ? { present: true, value: env[key] as string } : { present: false };
}

function equal(left: Slot, right: Slot): boolean {
  return left.present === right.present && (!left.present || (right.present && left.value === right.value));
}

function atomicPrivateWrite(file: string, content: string): void {
  const temporary = `${file}.tmp.${randomUUID()}`;
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    created = true;
    writeFileSync(fd, content, 'utf8');
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (created) rmSync(temporary, { force: true });
  }
}

function backupSettings(settingsPath: string): string | undefined {
  if (!existsSync(settingsPath)) return undefined;
  const backup = `${settingsPath}.backup.${Date.now()}.${randomUUID()}`;
  try {
    writeFileSync(backup, readFileSync(settingsPath), { flag: 'wx', mode: 0o600 });
    return backup;
  } catch { throw new Error('Claude settings backup failed; no settings changed'); }
}

const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Validate and back up before recording ownership; the receipt never holds unrelated settings. */
export function persistClaudeSettings(settingsPath: string, original: ObjectValue, next: ObjectValue, apiKeyApplied: boolean): { file: string; backup?: string } {
  assertRegularFile(settingsPath);
  validateSettings(original);
  validateSettings(next);
  const previous = readReceipt(settingsPath);
  const fields = {} as ActiveReceipt['fields'];
  for (const key of CLAUDE_MANAGED_FIELDS) {
    fields[key] = {
      original: previous?.active ? previous.fields[key].original : slot((original.env ?? {}) as ObjectValue, key),
      applied: previous?.active && key === 'ANTHROPIC_API_KEY' && !apiKeyApplied
        ? previous.fields[key].applied : slot(next.env as ObjectValue, key),
    };
  }
  const receipt: ActiveReceipt = { version: 1, active: true, envPresent: previous?.active ? previous.envPresent : own(original, 'env'), fields };
  const backup = backupSettings(settingsPath);
  mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
  const receiptPath = claudeReceiptPath(settingsPath);
  atomicPrivateWrite(receiptPath, serialize(receipt));
  try { atomicPrivateWrite(settingsPath, serialize(next)); }
  catch {
    if (previous) atomicPrivateWrite(receiptPath, serialize(previous));
    else rmSync(receiptPath);
    throw new Error('Claude settings write failed; no settings changed');
  }
  return { file: settingsPath, backup };
}

export interface ClaudeRemovalResult {
  file: string; backup?: string; removed: boolean; restored: number;
  conflicts: string[]; manualRestore: boolean;
}

/** Restore only unchanged owned fields; retire the receipt even when later user edits conflict. */
export function removeClaudeSettings(settingsPath: string): ClaudeRemovalResult {
  assertRegularFile(settingsPath);
  const config = existsSync(settingsPath) ? parseFile(settingsPath, 'settings') : {};
  validateSettings(config);
  const receipt = readReceipt(settingsPath);
  const env = { ...(config.env as ObjectValue ?? {}) };
  const conflicts: string[] = [];
  let restored = 0;
  let removed = false;
  if (receipt?.active) {
    for (const key of CLAUDE_MANAGED_FIELDS) {
      const { original, applied } = receipt.fields[key];
      const current = slot(env, key);
      if (equal(current, original)) continue;
      if (!equal(current, applied)) { conflicts.push(key); continue; }
      if (original.present) env[key] = original.value;
      else delete env[key];
      restored++;
      removed = true;
    }
    if (Object.keys(env).length || receipt.envPresent) config.env = env;
    else delete config.env;
  }
  const manualRestore = !receipt && CLAUDE_MANAGED_FIELDS.some(key => own(env, key));
  const ps = config.projectSettings as ObjectValue | undefined;
  if (ps && own(ps, 'dmr-x')) {
    delete ps['dmr-x'];
    if (!Object.keys(ps).length) delete config.projectSettings;
    removed = true;
  }
  const backup = removed ? backupSettings(settingsPath) : undefined;
  if (removed) atomicPrivateWrite(settingsPath, serialize(config));
  if (receipt?.active) atomicPrivateWrite(claudeReceiptPath(settingsPath), serialize({ version: 1, active: false }));
  return { file: settingsPath, backup, removed, restored, conflicts, manualRestore };
}
