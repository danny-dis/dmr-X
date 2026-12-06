import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const location = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), homedir: () => location.home }));
import { createSetupCommand } from '../../packages/cli/src/commands/setup';

let oldAppData: string | undefined;
let oldShell: string | undefined;
let oldExitCode: typeof process.exitCode;
let logOutput: string[];

beforeEach(() => {
  location.home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmrx-setup-all-'));
  oldAppData = process.env.APPDATA;
  oldShell = process.env.SHELL;
  oldExitCode = process.exitCode;
  process.env.APPDATA = path.join(location.home, 'roaming');
  process.env.SHELL = '/bin/bash';
  process.exitCode = 0;
  logOutput = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logOutput.push(args.join(' ')); });
});

afterEach(() => {
  if (oldAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = oldAppData;
  if (oldShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = oldShell;
  process.exitCode = oldExitCode;
  vi.restoreAllMocks();
  fs.rmSync(location.home, { recursive: true, force: true });
});

const baseUrl = 'http://127.0.0.1:47113/v1';
const apiKey = 'fixture-setup-all-key';

async function setup(args: string[]): Promise<void> {
  await createSetupCommand().parseAsync([...args, '--base-url', baseUrl, '--api-key', apiKey], { from: 'user' });
}

function configuredLabels(): string[] {
  return logOutput
    .map(line => line.match(/✓\s+(.+?) configured/)?.[1])
    .filter((label): label is string => Boolean(label));
}

function cursorSettingsPath(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(location.home, 'AppData', 'Roaming'), 'Cursor', 'User', 'settings.json');
  }
  if (process.platform === 'darwin') {
    return path.join(location.home, 'Library', 'Application Support', 'Cursor', 'User', 'settings.json');
  }
  return path.join(location.home, '.config', 'Cursor', 'User', 'settings.json');
}

describe('dmrx setup --all', () => {
  it('configures every supported target in an isolated home', async () => {
    await setup(['--all']);

    expect(process.exitCode).toBe(0);
    expect(configuredLabels()).toEqual([
      'Claude Code',
      'opencode',
      'Codex CLI',
      'Cursor',
      'Gemini CLI',
      'Gemini CLI MCP',
    ]);
    const claude = JSON.parse(fs.readFileSync(path.join(location.home, '.claude', 'settings.json'), 'utf8'));
    expect(claude.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:47113',
      ANTHROPIC_API_KEY: apiKey,
    });

    const opencode = JSON.parse(fs.readFileSync(path.join(location.home, '.config', 'opencode', 'config.json'), 'utf8'));
    expect(opencode.modelProviders['DMR-X']).toEqual({ url: baseUrl, apiKey });

    const codex = fs.readFileSync(path.join(location.home, '.codex', 'config.toml'), 'utf8');
    expect(codex).toContain('[provider.dmr-x]');
    expect(codex).toContain(`base_url = ${JSON.stringify(baseUrl)}`);
    expect(codex).toContain(`api_key = ${JSON.stringify(apiKey)}`);

    const cursor = JSON.parse(fs.readFileSync(cursorSettingsPath(), 'utf8'));
    expect(cursor['chat.openAiCompatible']).toContainEqual({
      id: 'dmr-x',
      name: 'DMR-X',
      baseUrl,
      apiKey,
    });

    const shellProfile = fs.readFileSync(path.join(location.home, '.bashrc'), 'utf8');
    expect(shellProfile).toContain("export GOOGLE_GEMINI_BASE_URL='http://127.0.0.1:47113'");
    expect(shellProfile).toContain(`export GEMINI_API_KEY='${apiKey}'`);
    expect(shellProfile).toContain("export GEMINI_MODEL='auto-coding'");

    const geminiMcp = JSON.parse(fs.readFileSync(path.join(location.home, '.gemini', 'mcp_config.json'), 'utf8'));
    expect(geminiMcp.mcpServers['dmr-x']).toEqual({
      serverUrl: 'http://127.0.0.1:47114/sse',
      env: { DMRX_API_KEY: apiKey },
    });
  });

  it('does not configure a target twice when --all is combined with individual flags', async () => {
    const claudeSettings = path.join(location.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, JSON.stringify({ env: { KEEP: 'fixture-existing' } }));

    await setup(['--all', '--claude', '--opencode', '--codex', '--cursor', '--gemini']);

    expect(process.exitCode).toBe(0);
    expect(configuredLabels()).toEqual([
      'Claude Code',
      'opencode',
      'Codex CLI',
      'Cursor',
      'Gemini CLI',
      'Gemini CLI MCP',
    ]);
    expect(fs.readdirSync(path.dirname(claudeSettings)).filter(name => name.startsWith('settings.json.backup.'))).toHaveLength(1);
  });

  it('preserves selecting one client without configuring others', async () => {
    await setup(['--claude']);

    expect(process.exitCode).toBe(0);
    expect(configuredLabels()).toEqual(['Claude Code']);
    expect(fs.existsSync(path.join(location.home, '.claude', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(location.home, '.config', 'opencode', 'config.json'))).toBe(false);
    expect(fs.existsSync(path.join(location.home, '.codex', 'config.toml'))).toBe(false);
    expect(fs.existsSync(cursorSettingsPath())).toBe(false);
    expect(fs.existsSync(path.join(location.home, '.bashrc'))).toBe(false);
  });

  it('rejects unknown options without writing client configuration', async () => {
    const command = createSetupCommand()
      .exitOverride()
      .configureOutput({ writeErr: () => {} });

    await expect(command.parseAsync(['--all', '--unknown-client'], { from: 'user' })).rejects.toMatchObject({ code: 'commander.unknownOption' });
    expect(configuredLabels()).toEqual([]);
    expect(fs.readdirSync(location.home)).toEqual([]);
  });
});
