import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fault = vi.hoisted(() => ({ uuid: undefined as string | undefined }));
vi.mock('node:crypto', async original => {
  const actual = await original<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => fault.uuid ?? actual.randomUUID() };
});
import { writeClaudeSettings } from '../../packages/cli/src/lib/client-claude';
import { CLAUDE_MANAGED_FIELDS, claudeReceiptPath, removeClaudeSettings } from '../../packages/cli/src/lib/client-claude-receipt';

let home: string;
let settings: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-claude-reversal-'));
  settings = path.join(home, 'settings.json');
});
afterEach(() => { fault.uuid = undefined; vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });
const read = (file: string = settings) => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (value: unknown) => fs.writeFileSync(settings, JSON.stringify(value));
const setup = (extra = {}) => writeClaudeSettings({ settingsPath: settings, baseUrl: 'http://127.0.0.1:47113/v1', apiKey: 'fixture-gateway', ...extra });
const off = () => removeClaudeSettings(settings);
const snapshot = () => Object.fromEntries(fs.readdirSync(home).map(file => [file, fs.statSync(path.join(home, file)).isDirectory() ? '<directory>' : fs.readFileSync(path.join(home, file), 'utf8')]));

describe('Claude field ownership receipts', () => {
  it('rejects an empty settings file before backup or receipt mutation', () => {
    fs.writeFileSync(settings, '');
    expect(() => setup()).toThrow(/Invalid JSON/);
    expect(snapshot()).toEqual({ 'settings.json': '' });
  });

  it('restores all six prior fields and retains unrelated later edits', () => {
    const env = Object.fromEntries(CLAUDE_MANAGED_FIELDS.map((field, i) => [field, `fixture-original-${i}`]));
    env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:47113/v1';
    const original = { env: { ...env, ANTHROPIC_AUTH_TOKEN: 'fixture-token', OTHER: 'keep' }, permissions: { allow: [] } };
    save(original);
    setup();
    const changed = read();
    changed.permissions.allow.push('Read');
    changed.env.NEW = 'later';
    save(changed);
    expect(off()).toMatchObject({ removed: true, restored: 6, conflicts: [], manualRestore: false });
    expect(read()).toEqual({ ...original, env: { ...original.env, NEW: 'later' }, permissions: { allow: ['Read'] } });
    expect(read(claudeReceiptPath(settings))).toEqual({ version: 1, active: false });
    const before = snapshot();
    expect(off()).toMatchObject({ removed: false, conflicts: [], manualRestore: false });
    expect(snapshot()).toEqual(before);
  });

  it.each([{}, { env: {} }, { env: { OTHER: 'keep' } }])('reverses absent managed fields with original container %j', original => {
    save(original);
    setup();
    off();
    expect(read()).toEqual(original);
  });

  it('handles new settings, repeated setup, repeated off and a fresh baseline after off', () => {
    setup();
    const first = read(claudeReceiptPath(settings));
    setup({ apiKey: 'fixture-second', model: 'second-model' });
    const second = read(claudeReceiptPath(settings));
    expect(second.fields.ANTHROPIC_API_KEY.original).toEqual(first.fields.ANTHROPIC_API_KEY.original);
    expect(second.fields.ANTHROPIC_API_KEY.applied).toEqual({ present: true, value: 'fixture-second' });
    off();
    expect(read()).toEqual({});
    off();
    save({ env: { ANTHROPIC_MODEL: 'fresh-baseline' }, extra: true });
    setup();
    off();
    expect(read()).toEqual({ env: { ANTHROPIC_MODEL: 'fresh-baseline' }, extra: true });
  });

  it('retains the first baseline over repeated setup with pre-existing credentials', () => {
    const original = { env: { ANTHROPIC_API_KEY: 'fixture-original', ANTHROPIC_BASE_URL: 'https://original.invalid' } };
    save(original);
    setup();
    setup({ apiKey: 'fixture-second', baseUrl: 'http://127.0.0.1:47114', model: 'another-model' });
    off();
    expect(read()).toEqual(original);
  });

  it('does not adopt a later user credential when repeated setup supplies no replacement key', () => {
    save({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:47113', ANTHROPIC_API_KEY: 'fixture-original' } });
    setup();
    const changed = read();
    changed.env.ANTHROPIC_API_KEY = 'fixture-user-edit';
    save(changed);
    setup({ apiKey: undefined });
    expect(off()).toMatchObject({ conflicts: ['ANTHROPIC_API_KEY'] });
    expect(read().env.ANTHROPIC_API_KEY).toBe('fixture-user-edit');
  });

  it('preserves changed and deleted owned values, restores only matches and retires the receipt', () => {
    save({ env: { ANTHROPIC_MODEL: 'original-model' } });
    setup();
    const changed = read();
    changed.env.ANTHROPIC_API_KEY = 'fixture-user-edit';
    delete changed.env.ANTHROPIC_MODEL;
    changed.env.OTHER = 'later';
    save(changed);
    const result = off();
    expect(result).toMatchObject({ removed: true, restored: 4, conflicts: ['ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL'] });
    expect(read()).toEqual({ env: { ANTHROPIC_API_KEY: 'fixture-user-edit', OTHER: 'later' } });
    expect(read(claudeReceiptPath(settings))).toEqual({ version: 1, active: false });
    const before = snapshot();
    off();
    expect(snapshot()).toEqual(before);
  });

  it('surgically removes legacy settings without guessing ownership of unreceipted modern fields', () => {
    const env = { ANTHROPIC_API_KEY: 'fixture-unowned', ANTHROPIC_MODEL: 'auto-coding' };
    save({ env, projectSettings: { 'dmr-x': { provider: 'old' }, other: { keep: true } }, keep: 42 });
    expect(off()).toMatchObject({ removed: true, manualRestore: true, restored: 0 });
    expect(read()).toEqual({ env, projectSettings: { other: { keep: true } }, keep: 42 });
    expect(fs.existsSync(claudeReceiptPath(settings))).toBe(false);
    expect(off()).toMatchObject({ removed: false, manualRestore: true });
  });

  it('cleans legacy-only settings and treats an absent installation as a no-op', () => {
    expect(off()).toMatchObject({ removed: false, manualRestore: false });
    expect(fs.readdirSync(home)).toEqual([]);
    save({ projectSettings: { 'dmr-x': {} }, keep: true });
    expect(off()).toMatchObject({ removed: true, manualRestore: false });
    expect(read()).toEqual({ keep: true });
  });

  it('stores only allowlisted fields in a versioned private receipt and makes private backups', () => {
    save({ env: { ANTHROPIC_API_KEY: 'fixture-original', UNRELATED_SECRET: 'not-in-receipt' }, permissions: {} });
    const result = setup();
    const receipt = read(claudeReceiptPath(settings));
    expect(Object.keys(receipt).sort()).toEqual(['active', 'envPresent', 'fields', 'version']);
    expect(Object.keys(receipt.fields).sort()).toEqual([...CLAUDE_MANAGED_FIELDS].sort());
    expect(fs.readFileSync(claudeReceiptPath(settings), 'utf8')).not.toContain('not-in-receipt');
    expect(receipt.version).toBe(1);
    if (process.platform !== 'win32') {
      for (const file of [settings, claudeReceiptPath(settings), result.backup!]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it.each(['{', '[]', 'null', '{"env":null}', '{"env":[]}', '{"projectSettings":[]}', '{"env":{"ANTHROPIC_API_KEY":12}}'])('rejects malformed settings %s on both paths without mutation', text => {
    fs.writeFileSync(settings, text);
    const before = snapshot();
    expect(() => setup()).toThrow();
    expect(snapshot()).toEqual(before);
    expect(() => off()).toThrow();
    expect(snapshot()).toEqual(before);
  });

  it.each(['{', '{}', '{"version":2,"active":false}', '{"version":1,"active":false,"extra":true}'])('rejects malformed receipt %s on both paths without mutation', text => {
    save({ env: { OTHER: 'keep' } });
    fs.writeFileSync(claudeReceiptPath(settings), text);
    const before = snapshot();
    expect(() => setup()).toThrow(/receipt/i);
    expect(snapshot()).toEqual(before);
    expect(() => off()).toThrow(/receipt/i);
    expect(snapshot()).toEqual(before);
  });

  it.each(['extra-field', 'missing-field', 'bad-slot', 'extra-slot', 'bad-container'])('rejects unexpected active receipt schema: %s', kind => {
    setup();
    const receipt = read(claudeReceiptPath(settings));
    if (kind === 'extra-field') receipt.fields.UNRELATED = receipt.fields.ANTHROPIC_API_KEY;
    if (kind === 'missing-field') delete receipt.fields.ANTHROPIC_MODEL;
    if (kind === 'bad-slot') receipt.fields.ANTHROPIC_API_KEY.original = { present: true, value: 5 };
    if (kind === 'extra-slot') receipt.fields.ANTHROPIC_API_KEY.applied.extra = true;
    if (kind === 'bad-container') receipt.envPresent = 'yes';
    fs.writeFileSync(claudeReceiptPath(settings), JSON.stringify(receipt));
    const before = snapshot();
    expect(() => setup()).toThrow(/receipt/i);
    expect(() => off()).toThrow(/receipt/i);
    expect(snapshot()).toEqual(before);
  });

  it('can retry off safely when receipt retirement fails after settings reversal', () => {
    save({ env: { ANTHROPIC_MODEL: 'original-model' } });
    setup();
    fault.uuid = 'blocked-retirement';
    const blocked = `${claudeReceiptPath(settings)}.tmp.blocked-retirement`;
    fs.mkdirSync(blocked);
    expect(() => off()).toThrow();
    expect(read()).toEqual({ env: { ANTHROPIC_MODEL: 'original-model' } });
    expect(read(claudeReceiptPath(settings)).active).toBe(true);
    fs.rmdirSync(blocked);
    fault.uuid = undefined;
    expect(off()).toMatchObject({ removed: false, conflicts: [], manualRestore: false });
    expect(read(claudeReceiptPath(settings))).toEqual({ version: 1, active: false });
  });

  it.each([false, true])('rolls back receipt ownership if settings replacement fails, existing receipt=%s', repeated => {
    const original = { env: { ANTHROPIC_API_KEY: 'fixture-original', ANTHROPIC_BASE_URL: 'https://original.invalid' } };
    save(original);
    if (repeated) setup();
    const settingsBefore = fs.readFileSync(settings, 'utf8');
    const receiptBefore = fs.existsSync(claudeReceiptPath(settings)) ? fs.readFileSync(claudeReceiptPath(settings), 'utf8') : undefined;
    fault.uuid = 'blocked-settings-write';
    fs.mkdirSync(`${settings}.tmp.blocked-settings-write`);
    expect(() => setup({ apiKey: 'fixture-second' })).toThrow(/settings write failed/);
    expect(fs.readFileSync(settings, 'utf8')).toBe(settingsBefore);
    if (receiptBefore) expect(fs.readFileSync(claudeReceiptPath(settings), 'utf8')).toBe(receiptBefore);
    else expect(fs.existsSync(claudeReceiptPath(settings))).toBe(false);
    fs.rmdirSync(`${settings}.tmp.blocked-settings-write`);
    fault.uuid = undefined;
    if (repeated) off();
    expect(read()).toEqual(original);
  });

  it('does not change settings when the private receipt cannot be created', () => {
    save({ keep: true });
    fault.uuid = 'blocked-receipt-write';
    fs.mkdirSync(`${claudeReceiptPath(settings)}.tmp.blocked-receipt-write`);
    expect(() => setup()).toThrow();
    expect(read()).toEqual({ keep: true });
    expect(fs.existsSync(claudeReceiptPath(settings))).toBe(false);
  });

  it('does not create an API key when setup was not given one', () => {
    setup({ apiKey: undefined });
    expect(read().env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(read(claudeReceiptPath(settings)).fields.ANTHROPIC_API_KEY).toEqual({ original: { present: false }, applied: { present: false } });
    expect(off()).toMatchObject({ restored: 5, conflicts: [] });
    expect(read()).toEqual({});
  });

  it.each(['setup', 'off'])('requires successful backup before any mutation during %s', operation => {
    save({ env: { ANTHROPIC_MODEL: 'original' } });
    if (operation === 'off') setup();
    vi.spyOn(Date, 'now').mockReturnValue(12345);
    fault.uuid = 'blocked-backup';
    fs.mkdirSync(`${settings}.backup.12345.blocked-backup`);
    const before = snapshot();
    expect(() => operation === 'setup' ? setup() : off()).toThrow(/backup failed/);
    expect(snapshot()).toEqual(before);
  });
});
