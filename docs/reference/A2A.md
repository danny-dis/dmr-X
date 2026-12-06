# DMR-X A2A integration

Status: canonical A2A integration specification. Updated 2026-12-06. Target: A2A v1.x, with 0.3 compatibility kept at the boundary.

## Role

A2A is DMR-X's interoperability surface for communication with **independent agents**.

A2A does not replace the DMR-X Gateway and does not become an internal orchestration brain.

- **MCP:** agent ↔ tools/resources
- **A2A:** agent ↔ independent agents
- **DMR-X Gateway:** request ↔ model/provider
- **DMR-X Runtime:** execution of agents

The official A2A project describes the protocol as an open standard for agent interoperability, task management, messages, artifacts, streaming and discovery. A2A v1.0 is the current stable protocol generation. https://a2a-protocol.org/latest/

## DMR-X A2A role

DMR-X may expose an A2A Agent Card describing capabilities such as:

- AI inference
- delegated agent execution
- supported modalities
- supported task types
- available interfaces
- artifact capabilities

External agents may submit tasks to DMR-X. DMR-X may route the task to the Runtime or Gateway according to the task type and caller authorization.

## Task lifecycle

Implement a durable lifecycle compatible with the supported A2A version, including terminal-state protection and cancellation semantics.

The implementation should support:

- task creation
- task status
- messages
- artifacts
- streaming
- push notifications where configured
- cancellation
- multi-turn context
- failure reporting
- authentication/authorization

## Idempotency

Every externally submitted task should support an idempotency mechanism.

Duplicate requests must not unintentionally create duplicate expensive agent executions.

Persist:

- caller identity
- idempotency key
- task ID
- request hash
- execution ID
- terminal result

## Distributed execution

A2A tasks must be safe across multiple DMR-X instances.

Required mechanisms:

- durable task state;
- worker lease;
- heartbeat;
- ownership expiration;
- atomic claim;
- retry policy;
- duplicate-dispatch protection;
- cancellation propagation.

## Agent identity

Use strong identities for external agents. Authorization should be capability-scoped and tenant-aware.

Agent Cards should be versioned and validated. Where the deployment requires stronger authenticity, support signed Agent Cards and verification.

Do not expose internal credentials or sensitive implementation details in public Agent Cards.

## Artifacts

Large artifacts should not be embedded indefinitely in task payloads.

Use artifact references with:

- content hash
- MIME type
- size
- expiration
- access policy
- provenance

Artifact downloads must remain tenant/authorization scoped.

## Routing bridge

A2A dispatch should ultimately enter the normal DMR-X execution path:

`A2A -> authorization -> task admission -> Runtime/Gateway -> DMR-X routing -> provider -> result -> A2A artifact/message`

Do not create a separate provider-routing implementation inside A2A.

## Observability

Trace:

`external agent -> A2A task -> runtime/gateway -> router -> provider -> result`

Expose, subject to privacy policy:

- task latency
- queue time
- retries
- route decision ID
- provider/model
- token usage
- cost
- execution status
- failure reason

## Conformance

Build automated tests for:

- Agent Card discovery
- version negotiation
- authentication
- authorization failures
- message send
- streaming
- task state transitions
- cancellation
- push notifications
- artifacts
- malformed requests
- duplicate requests
- timeout/failure behavior
- multi-instance failover

Run compatibility tests against independent A2A implementations where practical.

## Security requirements

- HTTPS by default for remote deployments;
- authentication before task admission;
- tenant isolation;
- capability-scoped authorization;
- request size limits;
- artifact limits;
- rate limits;
- SSRF/egress protection for any callback/push endpoint;
- audit logging;
- replay protection;
- secret isolation.

## Non-goals

A2A must not:

- implement ATHENA's lattice;
- grant permissions that the caller does not have;
- bypass DMR-X policy;
- duplicate the model router;
- become an internal workflow scheduler.

## Roadmap

### P0

- A2A v1.x compatibility/conformance suite;
- Agent Card versioning;
- idempotency;
- authentication/authorization hardening;
- distributed task ownership;
- artifact references;
- end-to-end tracing.

### P1

- signed Agent Cards;
- robust push notification handling;
- multi-instance failover;
- artifact store;
- interoperability test matrix.

### P2

- advanced agent reputation/trust scoring;
- cross-instance federation;
- richer capability negotiation.

## Production profile

This section records how the shipped implementation handles security, persistence, and deadlines. It used to live in a separate production-profile document.

### Authentication and tenant isolation

Task operations authenticate at the HTTP boundary. The public Agent Card stays unauthenticated so agents can discover it. Task creation, reads, cancellation, streaming, push configuration, and extended-card access require a credential when production authentication is enabled.

DMRX_A2A_API_KEY holds the A2A credential or credentials (comma-separated). DMRX_MCP_API_KEY also works as a fallback for deployments that already issue MCP credentials. Set DMRX_A2A_REQUIRE_AUTH=true to require authentication explicitly. In production (`NODE_ENV=production`) authentication is required by default. The credential never appears in the Agent Card, which advertises an HTTP Bearer security scheme instead.

Each credential maps to an opaque principal. Tasks, history, cancellation, push configuration, and context reconstruction stay scoped to that principal, and a task owned by someone else reads as not found. A per-principal sliding-minute rate limit guards the HTTP surface (`DMRX_A2A_RATE_LIMIT`, default 120). The limiter is in-process, so multi-replica deployments should also enforce a shared limit at the gateway or load balancer.

### Protocol handling

The HTTP boundary serves `/.well-known/agent-card.json`, accepts `A2A-Version: 1.0` plus 0.3 compatibility headers, and rejects unsupported versions. Responses use the `application/a2a+json` media type. JSON-RPC 2.0, streaming over SSE, polling, cancellation, resubscription, and push notifications are supported, with bounded request bodies and batch sizes. Notifications get no response. The card advertises only capabilities the implementation actually has, and the legacy 0.3 card fields remain for compatibility only.

### Durable task state

Production startup requires `DMRX_A2A_DB_PATH` to point at the A2A SQLite file. The service waits for SQLite initialization before publishing traffic and refuses to start in production without it. The store runs in WAL mode with a busy timeout and full synchronous durability.

That durability has a limit worth stating plainly. The store is single-instance. Task ownership survives restart through a persisted owner field separate from the task payload (the payload never contains the credential), but multiple active replicas need either a single task-owning instance in front or a shared task-store backend first.

### Cancellation and deadlines

Every running task holds an AbortController. `tasks/cancel` aborts the underlying gateway request rather than only changing the visible state, and a late gateway response cannot resurrect a canceled task. Default dispatch deadlines are 60 seconds for a normal task and 120 seconds for longer multi-turn work. Override both with `DMRX_A2A_TASK_TIMEOUT_MS`.

### Push notifications

Push URLs are validated before storage and again before delivery. Production rules require HTTPS, reject localhost and metadata endpoints, and reject loopback, private, link-local, carrier-grade NAT, and private IPv6 ranges after resolving DNS and checking every returned address. Redirects are disabled, webhook calls have a 10-second deadline, and transient failures retry with bounded exponential backoff while 4xx responses do not retry. Deliveries use the A2A media type and carry task and event identifiers so receivers can deduplicate. Get-config never returns webhook credentials.

### Message retry

A2A 1.0 makes Send Message idempotency optional for implementations. DMR-X uses `messageId` as a local duplicate-detection key: retrying the same message under the same principal returns the existing task instead of starting a second execution. This is not advertised as a protocol capability.

### Operating in production

Cover the basics around the service itself: TLS termination at the edge, a shared ingress rate limit for multi-replica setups, structured correlation IDs, centralized logs and metrics, readiness probes that include A2A persistence, backups of the A2A database, and resource limits on CPU, memory, connections, and concurrent tasks. Keep network egress controls as a second layer around webhook SSRF protection, and add a shared task store before running active-active replicas.

### Conformance coverage

The A2A suites cover public card discovery and its v1.0 schema and security declarations, version negotiation, authenticated and unauthorized task access, cross-principal isolation, `messageId` deduplication, cancellation aborting the downstream request, timeout to failed task, terminal-state immutability, streaming order, resubscription, push validation and SSRF rejection, authenticated push delivery with retry and backoff, persistence and owner persistence across restart, malformed and oversized requests, batch limits, notification semantics, and extended-card enforcement.

References: [A2A 1.0 specification](https://a2a-protocol.org/v1.0.0/specification/), [specification source](https://github.com/a2aproject/A2A/blob/main/docs/specification.md), [JavaScript SDK](https://github.com/a2aproject/a2a-js).
