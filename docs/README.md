# Documentation

This directory holds the living docs first, then the archive. Living docs describe the code as it is now. Archived docs are kept for history and will disagree with the code in places. When the two conflict, the code wins and the living doc should be corrected.

## Start here

- [Quick start](guides/QUICK-START.md) gets a gateway running locally.
- [Configuration](guides/CONFIGURATION.md) is the environment variable reference, including how routing picks a provider.
- [Architecture](architecture/ARCHITECTURE.md) describes how the pieces fit together. The [product definition](architecture/DMRX-PRODUCT-AND-ARCHITECTURE.md) and the [free inference control plane](architecture/DMRX-FREE-INFERENCE-ARCHITECTURE.md) sit next to it.
- [Roadmap](roadmap.md) lists what is still open. Everything else shipped and is recorded in the [changelog](CHANGELOG.md).

## Guides

- [API usage](guides/API_USAGE_GUIDE.md) covers client requests against the gateway.
- [Deployment](guides/DEPLOYMENT.md) covers running the gateway in production.
- [Distribution](guides/DISTRIBUTION.md) covers packaging and release artifacts.
- [Runbook](guides/RUNBOOK.md) covers operational checks and incidents.
- [Testing](guides/TESTING.md) explains the test suites and how to run them.
- [Release gates](guides/CONSTRAINTS.md) is the acceptance contract releases are judged against.

## Architecture

- [Agent runtime](architecture/AGENT-RUNTIME.md) specifies sessions, skills, and subagents.
- [Receptionist](architecture/RECEPTIONIST.md) describes multi-agent job delegation.
- [Terminal contract](architecture/runtime-terminal-contract.md) defines agent terminal and job acceptance.
- [MCP startup discovery](architecture/mcp-startup-discovery.md) records how the gateway discovers MCP server models at boot.
- [SLOs](architecture/SLO.md) lists the service level objectives. The numbers there are targets to measure against, not measured results.

## Reference

- [Provider reference](reference/AI_PROVIDER_REFERENCE.md) is the catalog of providers, models, and adapters.
- [Godmode API](reference/GODMODE-API.md) documents the dedicated godmode endpoints.
- [A2A](reference/A2A.md) covers the Agent2Agent surface, including the production security profile.
- [Company gateway](reference/COMPANY-GATEWAY.md) is the staged rollout guide for shared deployments. It is a staging contract, not a production approval.
- [Agent import](reference/AGENTS_PLUGANDPLAY.md) covers provisioning external agents.
- [Transparency verification](reference/TRANSPARENCY-VERIFICATION.md) records what the gateway claims about requests and how to check it.

## Project records

- [Changelog](CHANGELOG.md) is the release-by-release record.
- [Roadmap](roadmap.md) tracks open work. Day-to-day items live in the root [TODO.md](../TODO.md).
- [Deslop pass](deslop.md) records the architecture lint setup and what it found.
- [Dataset factory RFC](rfcs/dataset-factory-for-model-training.md) proposes a training-data component and covers its licensing boundary.
- [Archive](archive/README.md) holds dated plans, handovers, reports, research snapshots, and verification notes. Read those for history, not for current behavior.

## Keeping docs honest

A feature change should update the guide or reference that describes it, the architecture doc when boundaries move, and the roadmap when priorities change. Research notes under `archive/research/` capture decisions at a point in time. They are useful context and stale by design, so check the date before quoting one.

DMR-X stays independent infrastructure. ATHENA, ARGUS, NOESIS, Ghost Factory, and DANNY are consumers of it, not dependencies. The gateway owns model and provider routing. The runtime owns reusable agent execution. MCP exposes tools. A2A talks to independent agents. Applications keep their own orchestration and governance on top.
