# DMR-X

DMR-X is a self-hosted AI gateway. Clients send OpenAI-compatible requests to one endpoint and the gateway converts between wire formats, picks a provider and model, retries the next candidate when one fails, and records what each tenant spent. It runs as a single Bun process backed by one SQLite file. There is no Redis, Postgres, or message queue to operate.

The gateway is the product. Around it sit a web dashboard, an MCP server with A2A support, an optional agent runtime, and Python and Go SDKs. All of them talk to the same gateway.

Current release: v0.5.22. The catalog in `packages/provider-catalog` lists 145 provider templates, and 46 concrete adapters ship in `services/adapters`. Templates without a dedicated adapter still work through the generic OpenAI and Anthropic adapters as soon as you configure a base URL and a key.

DMR-X stands on its own. ATHENA, ARGUS, Ghost Factory, Claude Code, Codex, and your own applications can all call it, and none of them are required for it to run.

## Quick start

You need Bun 1.4.3. The version is pinned in `package.json`, and the lockfile was generated with it, so use that version rather than whatever Bun happens to be current.

```bash
git clone https://github.com/danny-dis/dmr-X.git
cd dmr-X
bun install --frozen-lockfile
cp .env.example .env
```

For local development, set `DMRX_LOCAL_MODE=true` in `.env` so tenant API keys are not required, then start the gateway:

```bash
bun run dev:gateway
```

The gateway listens on http://127.0.0.1:47113. Check `GET /livez` for a liveness answer and `GET /healthz` for database, candidate, and memory status. Send a first request through a meta-model and the router will pick a candidate for you:

```bash
curl http://127.0.0.1:47113/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Say hello"}]}'
```

The UI dev server runs separately when you want it (`bun run dev:ui`, port 4200, proxying `/v1` calls to the gateway). In production the gateway serves the built UI itself, so build it once with `bun run build:ui` and the gateway handles the rest.

With Docker, Compose expects three values from your environment because the container runs in production mode: `DMRX_ADMIN_API_KEY` (at least 32 characters), `DMRX_ENCRYPTION_KEY` (64 hex characters), and `DMRX_CORS_ORIGIN` (explicit origins, never `*`).

```bash
docker compose up -d
```

Data persists in the `dmr-x-data` volume mounted at `/app/data`. That mount is load-bearing. The database file lives there, and a container without it starts empty on every recreation.

## What the gateway does

Requests arrive in OpenAI, Anthropic, Gemini, or CloudCode wire formats. The gateway converts them to one internal representation, routes them, and converts the reply back. Streaming works over SSE in each format.

Routing is where most of the code lives. For each request the router scores live candidates on health, rate-limit headroom, recent failures, cost, and latency, then applies your constraints: a quality target (`frontier`, `balanced`, or `economy` through the `X-Quality-Target` header), a free-tier strategy, and any provider allowlist you configured. A bandit sampler keeps learning from outcomes. When the first pick fails, the fallback chain tries the next candidates inside the request deadline, and the chat response carries a `dmrx_fallback` object saying where the request landed.

You can also skip auto-routing. Naming a model as `provider/model` pins the request to that provider. Agent definitions can pin `preferredModel` and a `modelTier` (`auto`, `premium`, or `budget`) for that agent alone. The full set of controls is in the [configuration guide](docs/guides/CONFIGURATION.md).

Costs stay visible. Usage is accounted per tenant API key with rate limits and budgets, and free-tier handling treats unknown pricing as unknown rather than free. Local providers such as Ollama fit the same routing as hosted ones; see the [provider reference](docs/reference/AI_PROVIDER_REFERENCE.md) for the catalog.

## Agents, MCP, and A2A

The agent runtime is optional infrastructure for running agents through the gateway. It owns sessions, scheduling, skills, and resource limits. The calling application still owns its own authorization and workflow decisions. Runtime executes, gateway routes, and that split is deliberate.

The MCP server runs as a sidecar the gateway can start for you (`DMRX_MCP_AUTOSTART`, default on). It exposes DMR-X tools over stdio, SSE, and HTTP, and can aggregate external MCP servers behind one tool list. The same sidecar serves A2A: an Agent Card at `/.well-known/agent-card.json`, task creation and cancellation, streaming, and push notifications, with per-principal ownership so one caller's tasks stay invisible to another. Details are in the [A2A reference](docs/reference/A2A.md) and the [agent runtime guide](docs/architecture/AGENT-RUNTIME.md).

Coding agents sit above all of this. Point Claude Code, Codex, or your own client at the gateway base URL and it behaves like any OpenAI-compatible endpoint. The client keeps its workflow. DMR-X handles model selection underneath it.

## Repository layout

```text
dmr-X/
  apps/
    gateway/      HTTP gateway, routes, admin API
    ui/           React dashboard (served by the gateway in production)
  packages/
    core/         shared types and errors
    db/           SQLite storage and 86 migrations
    provider-catalog/
    cli/          dmrx setup/install commands
    utils/ tokenizers/ secrets/ adapters helpers and more
  services/
    adapters/     46 provider adapters
    router/       scoring, fallback, economy, sticky sessions
    quota/ billing/ policy/ registry/ telemetry/
    agent-runtime/ agent-registry/
    mcp-server/   MCP + A2A sidecar
    federation/ godmode/ sandbox/ workers/ and others
  sdks/           Python and Go clients
  tests/          unit, native Bun, MCP-isolated, UI, and e2e suites
  docs/           start at docs/README.md
  helm/ monitoring/ infra/ scripts/
```

DMR-X deploys on its own. It does not need the rest of any larger ecosystem, it does not own another system's governance, and the gateway never replaces the calling application's own orchestration. MCP exposes tools to agents. A2A talks to independent agents. Routing stays in the gateway.

## Development

Install dependencies once with `bun install --frozen-lockfile`. The root scripts cover the daily loop:

| Command | What it does |
| --- | --- |
| `bun run dev:gateway` | Gateway in watch mode on port 47113 |
| `bun run dev:ui` | UI dev server on port 4200 |
| `bun run build` | Build every workspace package |
| `bun run build:ui` | Build the dashboard into `apps/gateway/public` |
| `bun run test:unit` | Unit suite (3563 tests at v0.5.22) |
| `bun run test:native` | Native Bun suites under `tests/native` |
| `bun run test:ui` | Dashboard component tests |
| `bun run test:e2e` | E2E against a live gateway. Needs `DMRX_RUN_E2E=true` and a running gateway. |
| `bun run lint` | ESLint over the repo |
| `bun run deslop` | Import-cycle and architecture rule checks |
| `bun run deslop:please` | Architectural lint with baselined debt |
| `bun run mcp:catalog:check` | Verify the generated MCP catalog is current |

Tests run on one fork per project by design. The suites share module state in places, and the bounded workers keep a full run stable on a busy machine. A full unit run takes about ten minutes. That is the cost of the isolation model, not a hang.

## Configuration and documentation

Copy `.env.example` to `.env` and read the [configuration guide](docs/guides/CONFIGURATION.md) alongside it. The example file is the authoritative variable list. Production mode (`NODE_ENV=production`) requires an admin key of at least 32 characters, a 64-hex-character encryption key, and explicit CORS origins. Local mode skips tenant authentication and must never face a network you do not control.

Start at [docs/README.md](docs/README.md) for the full map. Day-to-day work items and open roadmap items live in [TODO.md](TODO.md) and [docs/roadmap.md](docs/roadmap.md). The [changelog](docs/CHANGELOG.md) records what changed in each release.

## Releases

Each release publishes five binary archives (Linux, macOS, and Windows) plus two container images, `ghcr.io/danny-dis/dmr-x:<tag>` and the `-binary` variant. Images are signed and ship with an SBOM. The release workflow builds a draft first and verifies the unpacked binary and both containers before attaching anything, so a draft you can see has already booted. Maintainers publish drafts when they are ready; nothing goes public straight from CI.

## Security

Report vulnerabilities through [SECURITY.md](SECURITY.md). Provider keys are encrypted at rest when `DMRX_ENCRYPTION_KEY` is set. Without it, development mode stores keys in plaintext in the local database, which is one more reason local mode stays on your own machine.

## License

GPL-2.0. See [LICENSE](LICENSE) for the text and [LICENSES.md](LICENSES.md) for the dependency policy.
