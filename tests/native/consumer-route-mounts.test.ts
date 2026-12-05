import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const serverSource = readFileSync(new URL('../../apps/gateway/src/server.ts', import.meta.url), 'utf8');
// This is a wiring guard; live listener probes remain the integration gate.
test('canonical startup mounts the stateless Responses bridge at its absolute path', () => {
  expect(serverSource).toContain("import { responsesRoutes } from './routes/responses.routes.js'");
  expect(serverSource).toMatch(/server\.register\(responsesRoutes\)/);
});
test('canonical startup mounts team and session-sharing routes under authenticated v1', () => {
  // server.ts registers the parent route groups under /v1; each parent
  // registers its child routes exactly once (registering them again in
  // server.ts would duplicate every route).
  expect(serverSource).toMatch(/server\.register\(registerJobRoutes,\s*\{\s*prefix:\s*'\/v1'\s*\}\)/);
  expect(serverSource).toMatch(/server\.register\(agentChatRoutes,\s*\{\s*prefix:\s*'\/v1'\s*\}\)/);
  // Duplicate-registration guard: re-adding either child mount in server.ts
  // duplicates every child route and crashes boot — the regression the
  // dedup removed. Fail if either direct registration reappears.
  expect(serverSource).not.toMatch(/server\.register\(\s*registerAgentTeamRoutes\b/);
  expect(serverSource).not.toMatch(/server\.register\(\s*agentSessionSharingRoutes\b/);
  const jobRoutesSource = readFileSync(new URL('../../apps/gateway/src/routes/job.routes.ts', import.meta.url), 'utf8');
  expect(jobRoutesSource).toContain("import { registerAgentTeamRoutes } from './agent-team.routes.js'");
  // Anchored inside the registerJobRoutes body, not dead code elsewhere.
  const jobBody = jobRoutesSource.slice(jobRoutesSource.indexOf('export function registerJobRoutes'));
  expect(jobBody).toMatch(/registerAgentTeamRoutes\(server\)/);
  const agentChatRoutesSource = readFileSync(new URL('../../apps/gateway/src/routes/agent-chat.routes.ts', import.meta.url), 'utf8');
  expect(agentChatRoutesSource).toContain("import { agentSessionSharingRoutes } from './agent-session-sharing.routes.js'");
  const agentChatBody = agentChatRoutesSource.slice(agentChatRoutesSource.indexOf('export async function agentChatRoutes'));
  expect(agentChatBody).toMatch(/server\.register\(agentSessionSharingRoutes\)/);
});
