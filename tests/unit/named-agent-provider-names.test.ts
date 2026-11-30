import { describe, expect, it } from 'vitest';
import { namedAgentBindings } from '../../services/mcp-server/src/named-agent.js';

const a = { id: '00000000-0000-4000-8000-000000000001', name: 'review collision' };
const b = { id: '00000000-0000-4000-8000-000000000002', name: 'review-collision' };
const c = { id: '00000000-0000-4000-8000-000000000003', name: 'third' };
const canonical = (definitions: Array<{ id: string; name: string }>) =>
  [...namedAgentBindings(definitions)].map(([name, definition]) => [name, definition.id]).sort((x, y) => x[0].localeCompare(y[0]));

function assertBindings(definitions: Array<{ id: string; name: string }>) {
  const bindings = namedAgentBindings(definitions);
  expect(bindings.size).toBe(new Set(definitions.map(definition => definition.id)).size);
  expect(new Set([...bindings.values()].map(definition => definition.id))).toEqual(new Set(definitions.map(definition => definition.id)));
  for (const name of bindings.keys()) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  return bindings;
}

describe('named MCP tools fit downstream function-name contracts', () => {
  it('preserves short readable singleton names', () => {
    expect([...assertBindings([{ ...a, name: 'Private Coder' }]).keys()]).toEqual(['dmrx_agent_private_coder']);
  });

  it('bounds the entire identifier for the two ordinary colliding SDK names', () => {
    assertBindings([a, b]);
  });

  it('bounds long singleton names including prefix and identity suffix', () => {
    assertBindings([{ ...a, name: 'Long singleton '.repeat(40) }]);
  });

  it('cannot overwrite a generated name with a hash-like literal name', () => {
    const generated = [...namedAgentBindings([a, b]).keys()][0];
    const literal = { ...c, name: generated.slice('dmrx_agent_'.length) };
    const bindings = assertBindings([a, b, literal]);
    expect(bindings.get(`dmrx_agent_${literal.name}`)?.id).toBe(literal.id);
  });

  it('is deterministic when discovery order changes', () => {
    const definitions = [a, b, { ...c, name: 'Long singleton '.repeat(40) }];
    expect(canonical(definitions)).toEqual(canonical([...definitions].reverse()));
  });

  it('distinguishes names that normalize to the fallback slug', () => {
    assertBindings([{ ...a, name: '☁' }, { ...b, name: '✨' }]);
  });

  it('supports successive refresh rounds without retaining removed definitions', () => {
    expect([...assertBindings([a]).values()].map(definition => definition.id)).toEqual([a.id]);
    assertBindings([a, b]);
    const afterRemoval = assertBindings([b]);
    expect([...afterRemoval.values()].map(definition => definition.id)).toEqual([b.id]);
    expect([...afterRemoval.keys()]).toEqual(['dmrx_agent_review_collision']);
  });

  it('coalesces repeated discovery rows for one definition', () => {
    assertBindings([a, a]);
  });
});
