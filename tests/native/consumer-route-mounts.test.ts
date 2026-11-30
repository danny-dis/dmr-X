import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const serverSource = readFileSync(new URL('../../apps/gateway/src/server.ts', import.meta.url), 'utf8');
// This is a wiring guard; live listener probes remain the integration gate.
test('canonical startup mounts the stateless Responses bridge at its absolute path', () => {
  expect(serverSource).toContain("import { responsesRoutes } from './routes/responses.routes.js'");
  expect(serverSource).toMatch(/server\.register\(responsesRoutes\)/);
});
test('canonical startup mounts team and session-sharing routes under authenticated v1', () => {
  expect(serverSource).toMatch(/server\.register\(registerAgentTeamRoutes,\s*\{\s*prefix:\s*'\/v1'\s*\}\)/);
  expect(serverSource).toMatch(/server\.register\(agentSessionSharingRoutes,\s*\{\s*prefix:\s*'\/v1'\s*\}\)/);
});
