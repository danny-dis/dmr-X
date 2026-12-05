import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveModelDiscoveryProviders, type McpConfigFile } from '../../services/mcp-server/src/config.js';

afterEach(() => vi.unstubAllEnvs());
const known = ['openai', 'ollama'];
describe('MCP model discovery authority', () => {
  it('is disabled by default, independently of connector settings', () => {
    vi.stubEnv('DMRX_MCP_MODEL_DISCOVERY_PROVIDERS', undefined);
    expect(resolveModelDiscoveryProviders(null, known)).toEqual([]);
    expect(resolveModelDiscoveryProviders({ externalServers: [] }, known)).toEqual([]);
  });
  it('accepts only explicitly selected provider identities and preserves exact IDs', () => {
    vi.stubEnv('DMRX_MCP_MODEL_DISCOVERY_PROVIDERS', undefined);
    expect(resolveModelDiscoveryProviders({ modelDiscovery: { providers: ['ollama', 'openai'] } }, known)).toEqual(['ollama', 'openai']);
  });
  it('gives the env JSON array precedence, including an explicit empty array', () => {
    vi.stubEnv('DMRX_MCP_MODEL_DISCOVERY_PROVIDERS', '[]');
    expect(resolveModelDiscoveryProviders({ modelDiscovery: { providers: ['openai'] } }, known)).toEqual([]);
    vi.stubEnv('DMRX_MCP_MODEL_DISCOVERY_PROVIDERS', '["ollama"]');
    expect(resolveModelDiscoveryProviders(null, known)).toEqual(['ollama']);
  });
  it.each(['true', 'false', '', 'openai', '{}', 'null', '["unknown"]', '[" openai"]', '[1]', '["openai","openai"]'])('rejects invalid env policy %j without echoing its contents', raw => {
    vi.stubEnv('DMRX_MCP_MODEL_DISCOVERY_PROVIDERS', raw);
    expect(() => resolveModelDiscoveryProviders(null, known)).toThrow('Invalid MCP model discovery configuration');
  });
  it.each([null, true, 'openai', [], { providers: true }, { providers: null }, { providers: ['unknown'] }])('rejects invalid file discovery policy %j', value => {
    vi.stubEnv('DMRX_MCP_MODEL_DISCOVERY_PROVIDERS', undefined);
    expect(() => resolveModelDiscoveryProviders({ modelDiscovery: value } as unknown as McpConfigFile, known)).toThrow('Invalid MCP model discovery configuration');
  });
});
