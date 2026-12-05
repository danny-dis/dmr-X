# MCP startup model-discovery policy

MCP's inference tools proxy through the configured gateway. Starting a companion
must not implicitly contact every provider known to its local catalog.

## Default and compatibility

MCP startup now **seeds static catalog data without live provider discovery**.
This applies to stdio, SSE and Streamable HTTP, independently of
`DMRX_MCP_CLIENT_SERVERS` and `aggregation.enabled`. Those settings control
external MCP connectors, not provider `/models` requests.

This deliberately changes the MCP entrypoint's previous catalog-wide startup
probing. Operators who need live discovery during first provider registration
must opt in with exact provider catalog IDs. Existing gateway/registry callers
of `autoRegisterProviders()` keep their prior behavior when no scope is passed.
`autoRegisterProviders({ discoveryProviderIds: [] })` seeds only static models;
a nonempty list permits discovery only for those IDs. Both the primary and
empty-static-catalog fallback discovery paths obey that scope. Existing-row,
local-provider reachability, catalog fallback, credentials, pricing and routing
behavior otherwise remain unchanged. This is first-registration discovery, not
a new refresh scheduler; it does not force rediscovery of already registered rows.

## Explicit authority

Config file (`dmrx-mcp.config.json`, or the existing `DMRX_MCP_CONFIG` path):

```json
{
  "modelDiscovery": {
    "providers": ["openai"]
  }
}
```

Or environment (takes precedence, including an explicit empty array):

```text
DMRX_MCP_MODEL_DISCOVERY_PROVIDERS=["openai"]
DMRX_MCP_MODEL_DISCOVERY_PROVIDERS=[]
```

The environment value must be a JSON array, not a boolean, CSV list or wildcard.
IDs are exact, unique, case-sensitive catalog IDs; unknown IDs, duplicates,
non-string entries and malformed policy fail startup with a value-free error.
No policy, an empty object or an empty list authorizes no discovery. This is a
startup-only policy: changing it requires restarting the owned MCP process.

Provider endpoints and authentication continue to come from the existing catalog
and its referenced environment keys; selecting an ID is not a new endpoint/key
configuration mechanism. `adapters` settings are not repurposed as discovery
credentials or overrides. Configure intended providers using the existing
provider mechanism, then explicitly select their IDs here. Only existing
OpenAI-format discovery-capable entries are probed; selecting a different-format
entry does not introduce a new discovery protocol.

Gateway URL/key resolution, local tenant bootstrap, production bearer auth,
transport configuration and named-agent identity/turn caps are unchanged. This
policy is not a general outbound firewall: configured connectors, telemetry,
gateway bootstrap/catalog requests and explicitly invoked tools retain their
own behavior and authority. Do not enable live discovery merely to make a
health endpoint pass.

## Regression coverage and limits

`tests/unit/mcp-startup-discovery.test.ts` runs the actual semantically compiled
MCP entrypoint in a clean child HOME/data directory with an explicit supported
Bun executable (`DMRX_TEST_BUN`). It installs a fetch observer before any product
imports, uses ephemeral loopback endpoints, and verifies production auth,
initialize/initialized/list/call, named definition/instance identity, the existing
4096-token/six-turn defaults, ordinary gateway-proxy chat and session deletion.
The disabled case checks both populated and empty synthetic catalog entries;
a separate case leaves the real catalog untouched. Positive controls select one
synthetic provider through each ingress and verify exactly one `/models` request
and its actual SQLite model-profile contents. Invalid policy rejects at the
compiled entrypoint. No public provider requests or inference are required.

The synthetic catalog hook changes fixture metadata only; it does not replace
registry discovery, the DB, startup, MCP server/transport or gateway HTTP clients.
The gateway is an owned scripted HTTP fixture, not full gateway/native inference
qualification. Additional existing SDK/native-route tests cover those seams.
Observation covers imports, startup and the bounded protocol/cleanup window;
it is a fetch-boundary proof, not OS-level packet isolation or an indefinite soak.
The final fixture prepares a provider/model-empty schema once with the real DB
initializer and copies only that synthetic closed schema into each owned case;
no operator DB, scheduled jobs or provider records are copied. Initial evidence
also covers fresh-schema startup. No per-case test deadline is increased.
SSE additionally uses the installed SDK. The stdio SDK smoke uses a fixture
transport that retains but tolerates existing startup diagnostics on stdout;
that smoke is not proof of strict stdio framing cleanliness.
The fixture rejects every unapproved URL and green runs require **zero rejected
attempts**, not merely zero successful public connections.
