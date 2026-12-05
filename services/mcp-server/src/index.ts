#!/usr/bin/env bun
/**
 * DMR-X MCP Server — Entry point
 *
 * Starts the MCP server with the appropriate transport.
 *
 * Usage:
 *   # stdio (default — for Claude Code, Cursor, etc.)
 *   node dist/index.js
 *
 *   # SSE over HTTP
 *   DMRX_MCP_TRANSPORT=sse DMRX_MCP_PORT=47114 node dist/index.js
 *
 *   # Streamable HTTP
 *   DMRX_MCP_TRANSPORT=http DMRX_MCP_PORT=47114 node dist/index.js
 *
 * Environment variables:
 *   DMRX_MCP_TRANSPORT  — Transport type: "stdio" (default), "sse", or "http"
 *   DMRX_MCP_PORT       — Port for SSE/HTTP transports (default: 47114)
 *   DMRX_MCP_HOST       — Host for SSE/HTTP transports (default: 127.0.0.1)
 *   DMRX_MCP_API_KEY    — Bearer token(s) for SSE/HTTP transports. Comma-separated for multiple keys. Required in production.
 *
 * Adapter API keys (standard provider env vars):
 *   OPENAI_API_KEY, ANTHROPIC_API_KEY, REPLICATE_API_TOKEN,
 *   STABILITY_API_KEY, ELEVENLABS_API_KEY, DEEPGRAM_API_KEY,
 *   COHERE_API_KEY, JINA_API_KEY
 */
import { watchFile, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MCPClient, type MCPServerConfig } from '@dmr-x/mcp-client';
import { initDb, closeDb } from '@dmr-x/db';
import { registryService, autoRegisterProviders, PROVIDER_CATALOG } from '@dmr-x/registry';
import { getTelemetryService, type TelemetryConfig } from '@dmr-x/telemetry';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { runWithRequestHeaders } from './tenant-key.js';
import { guardHttpRequest } from './http-security.js';
import { buildA2ABearerPolicy } from './a2a/security.js';
import {
  createHttpBearerAuth,
  authenticateHttpRequest,
  sessionBindingForRequest,
  isSameSessionBinding,
  closeHttpSessionResources,
  evictOldestHttpSession,
  checkMcpProtocolVersion,
  checkMcpInitializeBody,
  buildHttpBearerPolicy,
} from './http-auth-session.js';
import type { SessionBinding } from './session-runtime.js';

import {
  loadConfigFile,
  resolveConfig,
  resolveConfigInt,
  resolveConfigBool,
  resolveModelDiscoveryProviders,
  type McpConfigFile,
} from './config.js';
import { createDMRXMcpServer, reconcileExternalTools, type DMRXMcpServerConfig } from './server.js';
import { handleOAuthRoutes } from './oauth/routes.js';

// Re-export for programmatic use
export { createDMRXMcpServer, type DMRXMcpServerConfig } from './server.js';
export { TOOL_NAMES, TOOL_DESCRIPTIONS } from './tools.js';
export { getTelemetryService, type TelemetryConfig } from '@dmr-x/telemetry';
export {
  buildAgentCard,
  validateAgentCard,
  serializeAgentCard,
  deserializeAgentCard,
  type AgentCardConfig,
  type AgentCapabilities,
  type AgentAuthentication,
  type AgentSkill,
  type AgentCard,
} from './a2a/agent-card.js';
export {
  A2ATaskManager,
  getTaskManager,
  resetTaskManager,
  type TaskState,
  type TaskMessage,
  type TaskPart,
  type Task,
  type TaskStatus,
  type TaskArtifact,
} from './a2a/task-manager.js';
export {
  FederationManager,
  getFederationManager,
  resetFederationManager,
  type FederationConfig,
  type FederationPeer,
  type FederatedTool,
  type FederationState,
} from './federation/manager.js';

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

function getEnv(key: string, fallback: string = ''): string {
  return process.env[key] || fallback;
}

function getEnvInt(key: string, fallback: number): number {
  const val = process.env[key];
  if (!val) return fallback;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? fallback : parsed;
}

/**
 * Parses the DMRX_MCP_CLIENT_SERVERS env var (a JSON array of MCPServerConfig).
 * Returns an empty array if the var is unset, empty, or invalid JSON.
 */
function parseExternalMcpServers(): MCPServerConfig[] {
  const raw = process.env.DMRX_MCP_CLIENT_SERVERS;
  if (!raw || raw.trim() === '') return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.error('Failed to parse DMRX_MCP_CLIENT_SERVERS as JSON — aggregator disabled:', error);
    return [];
  }

  if (!Array.isArray(parsed)) {
    console.error('DMRX_MCP_CLIENT_SERVERS must be a JSON array — aggregator disabled');
    return [];
  }

  // Minimal validation
  const valid: MCPServerConfig[] = [];
  for (const item of parsed) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as any).id === 'string' &&
      typeof (item as any).name === 'string' &&
      ((item as any).transport === 'stdio' || (item as any).transport === 'sse')
    ) {
      valid.push(item as MCPServerConfig);
    } else {
      console.error('Skipping invalid MCP server config entry:', item);
    }
  }

  return valid;
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

const configFileForAuth = loadConfigFile();

/** True when any bearer source (simple, file, or env) configures auth. */
function hasConfiguredBearerAuth(): boolean {
  return buildHttpBearerPolicy(configFileForAuth).configured;
}

/**
 * Bearer policy for the A2A boundary + owner resolver.
 *
 * The A2A HTTP boundary authenticates against `DMRX_A2A_API_KEY || DMRX_MCP_API_KEY`
 * (a2a/security.ts), so the installed owner resolver must be built from the SAME
 * set or the two layers disagree: with only DMRX_A2A_API_KEY set, an MCP-only
 * policy reports `configured: false` and ownership falls back to a
 * header-asserted identity. This policy therefore includes the A2A key and then
 * DELEGATES to the MCP policy (DMRX_MCP_API_KEY / apiKeysConfig /
 * DMRX_MCP_API_KEYS_CONFIG), so MCP tool restrictions are preserved and an
 * A2A-only credential is never folded back into the MCP policy.
 */
function buildA2AHttpBearerPolicy() {
  return buildA2ABearerPolicy(configFileForAuth);
}

// The shared Origin guard authenticates only A2A paths. Use the A2A policy
// here too, not the MCP-only policy which cannot accept an A2A-only key.
const checkA2AAuthAndGetAllowedTools = createHttpBearerAuth({
  policy: buildA2AHttpBearerPolicy,
});

/**
 * Checks the Authorization header against the configured API keys.
 * Delegates to the shared bearer policy so config-only and env-only key
 * records are enforced (not just simple keys) and malformed configuration
 * fails closed. Returns the validated principal id alongside the scope.
 * Sends the failure response and returns authorized: false if unauthorized.
 */
function checkAuthAndGetAllowedTools(
  req: { headers: Record<string, string | string[] | undefined> },
  res: { writeHead: (status: number, headers?: Record<string, string>) => void; end: (body: string) => void }
): { authorized: boolean; allowedTools?: string[]; principalId: string } {
  return authenticateHttpRequest(req, res, configFileForAuth);
}

// ---------------------------------------------------------------------------
// Request body size limits
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = resolveConfigInt(configFileForAuth, 'maxBodyBytes', 'DMRX_MCP_MAX_BODY_BYTES', 10 * 1024 * 1024); // 10MB default

/**
 * Reads the request body with a size limit. Returns null if the body exceeds
 * the limit (and sends a 413 response).
 */
function readBodyWithLimit(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  maxBytes: number = MAX_BODY_BYTES
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.destroy();
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Request body too large — max ${maxBytes} bytes` }));
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
  });
}

// ---------------------------------------------------------------------------
// CORS configuration
// ---------------------------------------------------------------------------

// Empty allowlist is deliberate: browser clients must configure exact Origins.
const CORS_ORIGIN = resolveConfig(configFileForAuth, 'corsOrigin', 'DMRX_MCP_CORS_ORIGIN', '');

// Both HTTP transports use the same Origin and A2A authentication boundary.

// ---------------------------------------------------------------------------
// Session idle timeout and cleanup
// ---------------------------------------------------------------------------

const SESSION_TIMEOUT_MS = resolveConfigInt(configFileForAuth, 'sessionTimeoutMs', 'DMRX_MCP_SESSION_TIMEOUT_MS', 1 * 60 * 1000); // 1 min default (was 5 min)

// Module-level telemetry config (set in main())
let telemetryConfig: TelemetryConfig = {
  serviceName: 'dmr-x-mcp',
  metricsPort: 9465,
  metricsPath: '/metrics',
  otlpEndpoint: 'http://localhost:4318/v1/traces',
  enableTracing: true,
  enableMetrics: true,
};

interface SessionEntry {
  lastActivity: Date;
  cleanup?: () => void;
}

const sessionActivityMap = new Map<string, SessionEntry>();

/**
 * Record activity for a session, refreshing its idle timer.
 *
 * `cleanup` is registered once, when the session is created. Later calls are
 * bare keep-alive touches from request handling — they MUST NOT clobber the
 * stored cleanup, or the sweep silently degrades into "delete the map entry
 * and leak the McpServer": the session stays in the transport's `sessions`
 * map, `/health` keeps reporting it, and `server.close()` is never called.
 * (Observed live: 9 sessions still reported after 220s idle against a 60s
 * timeout, because every touch after creation erased the closure.)
 */
function touchSession(sessionId: string, cleanup?: () => void): void {
  const existing = sessionActivityMap.get(sessionId);
  sessionActivityMap.set(sessionId, {
    lastActivity: new Date(),
    cleanup: cleanup ?? existing?.cleanup,
  });
}

function removeSession(sessionId: string): void {
  const entry = sessionActivityMap.get(sessionId);
  if (entry?.cleanup) entry.cleanup();
  sessionActivityMap.delete(sessionId);
}

/**
 * Starts a periodic sweep that removes sessions idle longer than SESSION_TIMEOUT_MS.
 */
function startSessionSweep(getSessions: () => Map<string, unknown>): NodeJS.Timeout {
  return setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of sessionActivityMap) {
      if (now - entry.lastActivity.getTime() > SESSION_TIMEOUT_MS) {
        console.error(`Sweeping idle MCP session: ${id}`);
        removeSession(id);
      }
    }
  }, Math.max(SESSION_TIMEOUT_MS / 2, 30_000)); // sweep at least every 30s
}

// ---------------------------------------------------------------------------
// Build server config from environment
// ---------------------------------------------------------------------------

interface BuiltConfig {
  mcpConfig: DMRXMcpServerConfig;
  externalMcpClient: MCPClient | null;
  telemetryConfig: TelemetryConfig;
}

// ---------------------------------------------------------------------------
// Module-level state for live config reload
// ---------------------------------------------------------------------------

/**
 * Holds references to the running McpServer and its state for live
 * external MCP server management (add/remove without restart).
 */
interface LiveServerHandle {
  server: import('@modelcontextprotocol/server').McpServer;
  state: import('./server.js').ServerState;
}

let liveHandle: LiveServerHandle | null = null;

/**
 * The config object every transport closes over.
 *
 * Streamable HTTP and SSE build a fresh McpServer per client session from this
 * object, so anything the config watcher changes at runtime (notably enabling
 * aggregation) has to be written back here — otherwise new sessions keep being
 * constructed from the boot-time config and never see the upstream servers.
 */
let liveConfig: DMRXMcpServerConfig | null = null;

const MCP_CONFIG_WATCH_INTERVAL = 2000; // 2 seconds

// ---------------------------------------------------------------------------
// Active session registry (for graceful shutdown)
// ---------------------------------------------------------------------------

interface ActiveSession {
  id: string;
  transport: { handlePostMessage?: (...args: unknown[]) => Promise<void>; handleRequest?: (...args: unknown[]) => Promise<void>; close?: () => void | Promise<void> };
  server: { close?: () => void | Promise<void> };
}

const activeSessions = new Map<string, ActiveSession>();

function registerActiveSession(id: string, session: ActiveSession): void {
  activeSessions.set(id, session);
}

function unregisterActiveSession(id: string): void {
  activeSessions.delete(id);
}

/**
 * Gracefully close all active SSE / Streamable HTTP sessions.
 * Called during shutdown so clients get a clean disconnect instead of a TCP RST.
 */
async function drainSessions(timeoutMs: number = 5000): Promise<void> {
  if (activeSessions.size === 0) return;

  console.error(`[shutdown] Draining ${activeSessions.size} active session(s)...`);
  const deadline = Date.now() + timeoutMs;

  const closers: Array<Promise<void>> = [];
  for (const [id, session] of activeSessions) {
    try {
      const closer = async () => {
        await closeHttpSessionResources(session);
        activeSessions.delete(id);
      };
      closers.push(closer());
    } catch { /* best-effort */ }
  }

  // Wait for all closes or until timeout
  await Promise.race([
    Promise.all(closers),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);

  if (activeSessions.size > 0) {
    console.error(`[shutdown] ${activeSessions.size} session(s) did not drain cleanly — forcing exit`);
  }
}

async function buildConfig(): Promise<BuiltConfig> {
  const configFile = loadConfigFile();
  const adapterConfigs: Record<string, { baseUrl: string; apiKey?: string }> = {};

  // OpenAI
  const openaiKey = process.env.OPENAI_API_KEY || configFile?.adapters?.openai?.apiKey;
  if (openaiKey) {
    adapterConfigs.openai = {
      baseUrl: resolveConfig(configFile, 'adapters.openai.baseUrl', 'OPENAI_BASE_URL', 'https://api.openai.com/v1'),
      apiKey: openaiKey,
    };
  }

  // Anthropic
  const anthropicKey = process.env.ANTHROPIC_API_KEY || configFile?.adapters?.anthropic?.apiKey;
  if (anthropicKey) {
    adapterConfigs.anthropic = {
      baseUrl: resolveConfig(configFile, 'adapters.anthropic.baseUrl', 'ANTHROPIC_BASE_URL', 'https://api.anthropic.com'),
      apiKey: anthropicKey,
    };
  }

  // Ollama (local — no key needed)
  adapterConfigs.ollama = {
    baseUrl: resolveConfig(configFile, 'adapters.ollama.baseUrl', 'OLLAMA_BASE_URL', 'http://localhost:11434'),
  };

  // Replicate
  const replicateKey = process.env.REPLICATE_API_TOKEN || configFile?.adapters?.replicate?.apiKey;
  if (replicateKey) {
    adapterConfigs.replicate = {
      baseUrl: resolveConfig(configFile, 'adapters.replicate.baseUrl', 'REPLICATE_BASE_URL', 'https://api.replicate.com/v1'),
      apiKey: replicateKey,
    };
  }

  // Stability AI
  const stabilityKey = process.env.STABILITY_API_KEY || configFile?.adapters?.stability?.apiKey;
  if (stabilityKey) {
    adapterConfigs.stability = {
      baseUrl: resolveConfig(configFile, 'adapters.stability.baseUrl', 'STABILITY_BASE_URL', 'https://api.stability.ai/v2beta'),
      apiKey: stabilityKey,
    };
  }

  // ElevenLabs
  const elevenLabsKey = process.env.ELEVENLABS_API_KEY || configFile?.adapters?.elevenlabs?.apiKey;
  if (elevenLabsKey) {
    adapterConfigs.elevenlabs = {
      baseUrl: resolveConfig(configFile, 'adapters.elevenlabs.baseUrl', 'ELEVENLABS_BASE_URL', 'https://api.elevenlabs.io/v1'),
      apiKey: elevenLabsKey,
    };
  }

  // Deepgram
  const deepgramKey = process.env.DEEPGRAM_API_KEY || configFile?.adapters?.deepgram?.apiKey;
  if (deepgramKey) {
    adapterConfigs.deepgram = {
      baseUrl: resolveConfig(configFile, 'adapters.deepgram.baseUrl', 'DEEPGRAM_BASE_URL', 'https://api.deepgram.com/v1'),
      apiKey: deepgramKey,
    };
  }

  // Cohere
  const cohereKey = process.env.COHERE_API_KEY || configFile?.adapters?.cohere?.apiKey;
  if (cohereKey) {
    adapterConfigs.cohere = {
      baseUrl: resolveConfig(configFile, 'adapters.cohere.baseUrl', 'COHERE_BASE_URL', 'https://api.cohere.com/v2'),
      apiKey: cohereKey,
    };
  }

  // Jina
  const jinaKey = process.env.JINA_API_KEY || configFile?.adapters?.jina?.apiKey;
  if (jinaKey) {
    adapterConfigs.jina = {
      baseUrl: resolveConfig(configFile, 'adapters.jina.baseUrl', 'JINA_BASE_URL', 'https://api.jina.ai/v1'),
      apiKey: jinaKey,
    };
  }

  // Parse external MCP servers from config file or env var
  let externalServers: MCPServerConfig[] = [];
  // First try aggregation.servers (new path from UI).
  // `aggregation.enabled` is authoritative: with it false the operator has
  // switched aggregation off, and the servers list is inert config (the
  // shipped default is a demo filesystem entry pointing at /demo-data).
  // Ignoring the flag meant every boot tried to spawn that demo server and
  // logged a -32000 connect failure that looked like a real aggregator fault.
  const aggregationEnabled = configFile?.aggregation?.enabled !== false;
  if (aggregationEnabled && configFile?.aggregation?.servers?.length) {
    externalServers = configFile.aggregation.servers.filter(
      (s): s is MCPServerConfig =>
        typeof s.id === 'string' &&
        typeof s.name === 'string' &&
        (s.transport === 'stdio' || s.transport === 'sse' || s.transport === 'http')
    );
  }
  // Then fall back to externalServers (legacy)
  if (externalServers.length === 0 && configFile?.externalServers?.length) {
    externalServers = configFile.externalServers.filter(
      (s): s is MCPServerConfig =>
        typeof s.id === 'string' &&
        typeof s.name === 'string' &&
        (s.transport === 'stdio' || s.transport === 'sse' || s.transport === 'http')
    );
  }
  // Then fall back to env var
  if (externalServers.length === 0) {
    externalServers = parseExternalMcpServers();
  }

  let externalMcpClient: MCPClient | null = null;
  if (externalServers.length > 0) {
    externalMcpClient = new MCPClient();
    try {
      await externalMcpClient.connect({ servers: externalServers });
    } catch (error) {
      // The MCPClient.connect method is resilient — it logs and continues
      // connecting other servers. So we don't bail out on individual failures.
      console.error('External MCPClient.connect() reported errors (see logs above)');
    }
  }

  return {
    mcpConfig: {
      router: {
        epsilon: resolveConfig(configFile, 'router.epsilon', 'DMRX_ROUTER_EPSILON', 0.05),
        defaultQualityTarget: resolveConfig(configFile, 'router.defaultQualityTarget', 'DMRX_DEFAULT_QUALITY_TARGET', 'balanced'),
        enableDecomposition: resolveConfigBool(configFile, 'router.enableDecomposition', 'DMRX_ENABLE_DECOMPOSITION', false),
      },
      adapterConfigs,
      allowedTools: configFile?.allowedTools || (process.env.DMRX_MCP_ALLOWED_TOOLS ? process.env.DMRX_MCP_ALLOWED_TOOLS.split(',').map((t) => t.trim()) : undefined),
      externalMcpClient: externalMcpClient ?? undefined,
      toolSearch: configFile?.toolSearch || {
        bm25Weight: resolveConfigInt(configFile, 'toolSearch.bm25Weight', 'DMRX_TOOL_SEARCH_BM25_WEIGHT', 0.4),
        semanticWeight: resolveConfigInt(configFile, 'toolSearch.semanticWeight', 'DMRX_TOOL_SEARCH_SEMANTIC_WEIGHT', 0.6),
        rrfConstant: resolveConfigInt(configFile, 'toolSearch.rrfConstant', 'DMRX_TOOL_SEARCH_RRF_CONSTANT', 60),
        maxResults: resolveConfigInt(configFile, 'toolSearch.maxResults', 'DMRX_TOOL_SEARCH_MAX_RESULTS', 10),
        minScore: resolveConfigInt(configFile, 'toolSearch.minScore', 'DMRX_TOOL_SEARCH_MIN_SCORE', 0.01),
        enableBM25: resolveConfigBool(configFile, 'toolSearch.enableBM25', 'DMRX_TOOL_SEARCH_ENABLE_BM25', true),
        enableSemantic: resolveConfigBool(configFile, 'toolSearch.enableSemantic', 'DMRX_TOOL_SEARCH_ENABLE_SEMANTIC', true),
        embeddingConfig: {
          provider: resolveConfig(configFile, 'toolSearch.embeddingConfig.provider', 'DMRX_TOOL_SEARCH_EMBEDDING_PROVIDER', 'ollama') as 'ollama' | 'openai' | 'remote',
          ollamaUrl: resolveConfig(configFile, 'toolSearch.embeddingConfig.ollamaUrl', 'DMRX_TOOL_SEARCH_OLLAMA_URL', 'http://localhost:11434'),
          ollamaModel: resolveConfig(configFile, 'toolSearch.embeddingConfig.ollamaModel', 'DMRX_TOOL_SEARCH_OLLAMA_MODEL', 'nomic-embed-text'),
          openaiApiKey: resolveConfig(configFile, 'toolSearch.embeddingConfig.openaiApiKey', 'OPENAI_API_KEY', ''),
          openaiModel: resolveConfig(configFile, 'toolSearch.embeddingConfig.openaiModel', 'DMRX_TOOL_SEARCH_OPENAI_MODEL', 'text-embedding-3-small'),
          remoteUrl: resolveConfig(configFile, 'toolSearch.embeddingConfig.remoteUrl', 'DMRX_TOOL_SEARCH_REMOTE_URL', ''),
          remoteApiKey: resolveConfig(configFile, 'toolSearch.embeddingConfig.remoteApiKey', 'DMRX_TOOL_SEARCH_REMOTE_API_KEY', ''),
        },
      },
      rbac: {
        enabled: resolveConfigBool(configFile, 'rbac.enabled', 'DMRX_RBAC_ENABLED', false),
        defaultEffect: resolveConfig(configFile, 'rbac.defaultEffect', 'DMRX_RBAC_DEFAULT_EFFECT', 'allow') as 'allow' | 'deny',
        policiesPath: resolveConfig(configFile, 'rbac.policiesPath', 'DMRX_RBAC_POLICIES_PATH', ''),
        auditLogging: resolveConfigBool(configFile, 'rbac.auditLogging', 'DMRX_RBAC_AUDIT_LOGGING', true),
      },
      guardrails: {
        enabled: resolveConfigBool(configFile, 'guardrails.enabled', 'DMRX_GUARDRAILS_ENABLED', false),
        piiRedaction: resolveConfigBool(configFile, 'guardrails.piiRedaction', 'DMRX_GUARDRAILS_PII_REDACTION', true),
        contentFiltering: resolveConfigBool(configFile, 'guardrails.contentFiltering', 'DMRX_GUARDRAILS_CONTENT_FILTERING', true),
        blockedKeywords: resolveConfig(configFile, 'guardrails.blockedKeywords', 'DMRX_GUARDRAILS_BLOCKED_KEYWORDS', '').split(',').filter(Boolean),
        logDetections: resolveConfigBool(configFile, 'guardrails.logDetections', 'DMRX_GUARDRAILS_LOG_DETECTIONS', true),
      },
      audit: {
        enabled: resolveConfigBool(configFile, 'audit.enabled', 'DMRX_AUDIT_ENABLED', false),
        retentionDays: resolveConfigInt(configFile, 'audit.retentionDays', 'DMRX_AUDIT_RETENTION_DAYS', 90),
        includeBodies: resolveConfigBool(configFile, 'audit.includeBodies', 'DMRX_AUDIT_INCLUDE_BODIES', false),
      },
      a2a: {
        enabled: resolveConfigBool(configFile, 'a2a.enabled', 'DMRX_A2A_ENABLED', false),
        agentCard: {
          name: resolveConfig(configFile, 'a2a.agentCard.name', 'DMRX_A2A_AGENT_NAME', 'DMR-X Agent'),
          description: resolveConfig(configFile, 'a2a.agentCard.description', 'DMRX_A2A_AGENT_DESCRIPTION', 'DMR-X MCP Server with intelligent routing'),
          version: resolveConfig(configFile, 'a2a.agentCard.version', 'DMRX_A2A_AGENT_VERSION', '0.5.0'),
          url: resolveConfig(configFile, 'a2a.agentCard.url', 'DMRX_A2A_AGENT_URL', 'http://localhost:47114'),
          iconUrl: resolveConfig(configFile, 'a2a.agentCard.iconUrl', 'DMRX_A2A_AGENT_ICON_URL', ''),
          documentationUrl: resolveConfig(configFile, 'a2a.agentCard.documentationUrl', 'DMRX_A2A_AGENT_DOCS_URL', ''),
          protocolBinding: resolveConfig(configFile, 'a2a.agentCard.protocolBinding', 'DMRX_A2A_PROTOCOL_BINDING', 'JSONRPC'),
          tenant: resolveConfig(configFile, 'a2a.agentCard.tenant', 'DMRX_A2A_TENANT', ''),
          additionalInterfaces: configFile?.a2a?.agentCard?.additionalInterfaces ?? [],
        },
      },
      federation: {
        enabled: resolveConfigBool(configFile, 'federation.enabled', 'DMRX_FEDERATION_ENABLED', false),
        instanceId: resolveConfig(configFile, 'federation.instanceId', 'DMRX_FEDERATION_INSTANCE_ID', ''),
        instanceName: resolveConfig(configFile, 'federation.instanceName', 'DMRX_FEDERATION_INSTANCE_NAME', `DMR-X-${Date.now()}`),
        discoveryMethod: resolveConfig(configFile, 'federation.discoveryMethod', 'DMRX_FEDERATION_DISCOVERY_METHOD', 'static') as 'mdns' | 'static' | 'consul',
        mdnsServiceName: resolveConfig(configFile, 'federation.mdnsServiceName', 'DMRX_FEDERATION_MDNS_SERVICE_NAME', 'dmrx-mcp'),
        mdnsServiceType: resolveConfig(configFile, 'federation.mdnsServiceType', 'DMRX_FEDERATION_MDNS_SERVICE_TYPE', '_mcp._tcp'),
        syncInterval: resolveConfigInt(configFile, 'federation.syncInterval', 'DMRX_FEDERATION_SYNC_INTERVAL', 30),
        heartbeatInterval: resolveConfigInt(configFile, 'federation.heartbeatInterval', 'DMRX_FEDERATION_HEARTBEAT_INTERVAL', 10),
        peerTimeout: resolveConfigInt(configFile, 'federation.peerTimeout', 'DMRX_FEDERATION_PEER_TIMEOUT', 60),
        enableToolProxy: resolveConfigBool(configFile, 'federation.enableToolProxy', 'DMRX_FEDERATION_ENABLE_TOOL_PROXY', true),
        maxRemoteTools: resolveConfigInt(configFile, 'federation.maxRemoteTools', 'DMRX_FEDERATION_MAX_REMOTE_TOOLS', 100),
      },
    },
    externalMcpClient,
    telemetryConfig: {
      serviceName: 'dmr-x-mcp',
      metricsPort: resolveConfigInt(configFile, 'telemetry.metricsPort', 'DMRX_MCP_METRICS_PORT', 9465),
      metricsPath: resolveConfig(configFile, 'telemetry.metricsPath', 'DMRX_MCP_METRICS_PATH', '/metrics'),
      otlpEndpoint: resolveConfig(configFile, 'telemetry.otlpEndpoint', 'DMRX_OTLP_ENDPOINT', 'http://localhost:4318/v1/traces'),
      enableTracing: resolveConfigBool(configFile, 'telemetry.enableTracing', 'DMRX_OTEL_TRACING', true),
      enableMetrics: resolveConfigBool(configFile, 'telemetry.enableMetrics', 'DMRX_OTEL_METRICS', true),
    },
  };
}

// ---------------------------------------------------------------------------
// Transport setup
// ---------------------------------------------------------------------------

async function startStdio(config: DMRXMcpServerConfig): Promise<void> {
  const result = createDMRXMcpServer(config);
  const { server, state, ready } = result;
  // Wait for the initial subagent-tool refresh so registered tools are
  // reflected in tools/list (post-connect registrations are not picked up
  // by the Streamable HTTP / SSE transports).
  await ready;
  liveHandle = { server, state };
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function startSSE(config: DMRXMcpServerConfig): Promise<void> {
  // Dynamically import to avoid pulling in HTTP deps for stdio-only usage
  const { SSEServerTransport } = await import('@modelcontextprotocol/server-legacy/sse');
  const http = await import('node:http');
  const { handleA2ARoutes } = await import('./a2a/handler.js');
  const { handleOAuthRoutes } = await import('./oauth/routes.js');

  // Share ONE McpServer/external-client handle across all SSE sessions so that
  // hot-reload (config watcher) and the upstream liveness sweeper operate on a
  // single source of truth — not a throwaway instance per connection.
  if (!liveHandle) {
    const built = createDMRXMcpServer(config);
    // Wait for the initial subagent-tool refresh before connecting sessions.
    await built.ready;
    liveHandle = { server: built.server, state: built.state };
  }
  const sharedHandle = liveHandle;

  const configFile = loadConfigFile();
  const port = resolveConfigInt(configFile, 'port', 'DMRX_MCP_PORT', 47114);
  const host = resolveConfig(configFile, 'host', 'DMRX_MCP_HOST', '127.0.0.1');

  const sessions = new Map<string, { server: ReturnType<typeof createDMRXMcpServer>['server']; transport: InstanceType<typeof SSEServerTransport> }>();
  // Principal + downstream-tenant binding per session. A request that presents
  // a different principal or tenant than the session was created with is
  // rejected — session ids are not authorization.
  const sessionBindings = new Map<string, SessionBinding>();
  const MAX_SSE_SESSIONS = 50;

  // Start periodic session sweep
  const sweepInterval = startSessionSweep(() => sessions as unknown as Map<string, unknown>);

  // Tools for the Agent Card, resolved per request. This used to be a `.map()`
  // taken once at boot, which froze the card at whatever was registered at
  // startup — aggregated upstream tools that connected (or dropped) later never
  // showed up, despite the card being the A2A discovery surface.
  const toolsForAgentCard = () =>
    sharedHandle.state.sdkTools.map((t) => ({
      name: t.name,
      description: t.description,
    }));

  const httpServer = http.createServer((req, res) => runWithRequestHeaders(req.headers, async () => {
    if (!guardHttpRequest(req, res, CORS_ORIGIN, checkA2AAuthAndGetAllowedTools)) return;

    // Handle A2A routes
    if (config.a2a?.enabled) {
      const a2aHandled = await handleA2ARoutes(req, res, config.a2a, toolsForAgentCard());
      if (a2aHandled) return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host}`);

    // Handle OAuth routes
    if (url.pathname.startsWith('/oauth/') || url.pathname === '/.well-known/oauth-authorization-server') {
      const oauthHandled = await handleOAuthRoutes(req, res, config.oauth);
      if (oauthHandled) return;
    }

    if (url.pathname === '/sse' && req.method === 'GET') {
      const authResult = checkAuthAndGetAllowedTools(req, res);
      if (!authResult.authorized) return;
      const binding = sessionBindingForRequest(req, authResult.principalId, res);
      if (!binding) return;
      if (sessions.size >= MAX_SSE_SESSIONS) {
        const evicted = await evictOldestHttpSession(sessions, removeSession, unregisterActiveSession);
        if (evicted) sessionBindings.delete(evicted);
      }
      // Create a new SSE session
      const { server, ready } = createDMRXMcpServer({
        ...config,
        allowedTools: authResult.allowedTools,
      });
      // Ensure subagent tools are registered before connect.
      await ready;
      const transport = new SSEServerTransport('/messages', res);
      const sessionId = transport.sessionId;

      sessions.set(sessionId, { server, transport });
      sessionBindings.set(sessionId, binding);
      touchSession(sessionId, () => {
        // Close transport AND server on cleanup to free memory and sockets.
        const s = sessions.get(sessionId);
        if (s) void closeHttpSessionResources(s);
        sessions.delete(sessionId);
        sessionBindings.delete(sessionId);
        unregisterActiveSession(sessionId);
      });

      transport.onclose = () => {
        removeSession(sessionId);
        const s = sessions.get(sessionId);
        if (s) void closeHttpSessionResources(s);
        sessions.delete(sessionId);
        sessionBindings.delete(sessionId);
        unregisterActiveSession(sessionId);
      };

      res.on('close', () => {
        removeSession(sessionId);
        const s = sessions.get(sessionId);
        if (s) void closeHttpSessionResources(s);
        sessions.delete(sessionId);
        sessionBindings.delete(sessionId);
        unregisterActiveSession(sessionId);
      });

      registerActiveSession(sessionId, { id: sessionId, server, transport: transport as unknown as ActiveSession['transport'] });

      await server.connect(transport);
      return;
    }

    if (url.pathname === '/messages' && req.method === 'POST') {
      const messageAuth = checkAuthAndGetAllowedTools(req, res);
      if (!messageAuth.authorized) return;
      const sessionId = url.searchParams.get('sessionId');
      if (!sessionId || !sessions.has(sessionId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing or invalid sessionId' }));
        return;
      }
      const messageBinding = sessionBindingForRequest(req, messageAuth.principalId, res);
      if (!messageBinding) return;
      const stored = sessionBindings.get(sessionId);
      if (!stored || !isSameSessionBinding(stored, messageBinding)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Session binding mismatch' }));
        return;
      }

      // Touch session to reset idle timer
      touchSession(sessionId);

      const session = sessions.get(sessionId)!;
      await session.transport.handlePostMessage(req, res);
      return;
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', transport: 'sse', sessions: sessions.size }));
      return;
    }

    if (url.pathname === '/tools') {
      const authResult = checkAuthAndGetAllowedTools(req, res);
      if (!authResult.authorized) return;
      // Create temp server/state to get full tools list. Await ready so the
      // subagent-tool refresh has landed — otherwise /tools can return a short
      // list on a cold process.
      const { state: tempState, ready: tempReady } = createDMRXMcpServer({
        ...config,
        allowedTools: authResult.allowedTools,
      });
      await tempReady;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tools: tempState.sdkTools }));
      return;
    }

    if (url.pathname === '/metrics') {
      // Prometheus metrics are served by the TelemetryService's own HTTP server
      // but we also proxy here for convenience
      try {
        const metricsUrl = `http://127.0.0.1:${telemetryConfig.metricsPort}${telemetryConfig.metricsPath}`;
        const metricsRes = await fetch(metricsUrl);
        const metricsBody = await metricsRes.text();
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
        res.end(metricsBody);
      } catch {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Metrics unavailable' }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }));

  httpServer.listen(port, host, () => {
    console.log(`DMR-X MCP server (SSE) listening on http://${host}:${port}`);
    console.log(`  SSE endpoint:    http://${host}:${port}/sse`);
    console.log(`  Message endpoint: http://${host}:${port}/messages`);
    console.log(`  Health endpoint:  http://${host}:${port}/health`);
    if (config.a2a?.enabled) {
      console.log(`  Agent Card:      http://${host}:${port}/.well-known/agent.json`);
      console.log(`  A2A Tasks:       http://${host}:${port}/a2a/tasks/send`);
    }
  });

  // Cleanup sweep on process exit
  process.on('SIGINT', () => clearInterval(sweepInterval));
  process.on('SIGTERM', () => clearInterval(sweepInterval));
}

async function startStreamableHTTP(config: DMRXMcpServerConfig): Promise<void> {
  const { NodeStreamableHTTPServerTransport } = await import('@modelcontextprotocol/node');
  const http = await import('node:http');
  const { handleA2ARoutes } = await import('./a2a/handler.js');

  // Share ONE McpServer/external-client handle across all streamable sessions
  // so hot-reload (config watcher) and the upstream liveness sweeper operate
  // on a single source of truth — not a throwaway instance per connection.
  if (!liveHandle) {
    const built = createDMRXMcpServer(config);
    // Wait for the initial subagent-tool refresh before publishing the shared
    // handle. startStdio and startSSE already await this; omitting it here meant
    // the A2A agent card below was built from a partially-populated sdkTools.
    await built.ready;
    liveHandle = { server: built.server, state: built.state };
  }
  const sharedHandle = liveHandle;

  const configFile = loadConfigFile();
  const port = resolveConfigInt(configFile, 'port', 'DMRX_MCP_PORT', 47114);
  const host = resolveConfig(configFile, 'host', 'DMRX_MCP_HOST', '127.0.0.1');

  const sessions = new Map<string, { server: ReturnType<typeof createDMRXMcpServer>['server']; transport: InstanceType<typeof NodeStreamableHTTPServerTransport> }>();
  // Principal + downstream-tenant binding per session (see SSE listener).
  const sessionBindings = new Map<string, SessionBinding>();

  // Start periodic session sweep
  const sweepInterval = startSessionSweep(() => sessions as unknown as Map<string, unknown>);

  // Tools for the Agent Card, resolved per request. This used to be a `.map()`
  // taken once at boot, which froze the card at whatever was registered at
  // startup — aggregated upstream tools that connected (or dropped) later never
  // showed up, despite the card being the A2A discovery surface.
  const toolsForAgentCard = () =>
    sharedHandle.state.sdkTools.map((t) => ({
      name: t.name,
      description: t.description,
    }));

  const httpServer = http.createServer((req, res) => runWithRequestHeaders(req.headers, async () => {
    if (!guardHttpRequest(req, res, CORS_ORIGIN, checkA2AAuthAndGetAllowedTools)) return;

    // Handle A2A routes
    if (config.a2a?.enabled) {
      const a2aHandled = await handleA2ARoutes(req, res, config.a2a, toolsForAgentCard());
      if (a2aHandled) return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host}`);

    // Handle OAuth routes
    if (url.pathname.startsWith('/oauth/') || url.pathname === '/.well-known/oauth-authorization-server') {
      const oauthHandled = await handleOAuthRoutes(req, res, config.oauth);
      if (oauthHandled) return;
    }

    if (url.pathname === '/mcp') {
      const authResult = checkAuthAndGetAllowedTools(req, res);
      if (!authResult.authorized) return;
      const requestBinding = sessionBindingForRequest(req, authResult.principalId, res);
      if (!requestBinding) return;
      // Check for existing session
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      if (sessionId && sessions.has(sessionId)) {
        const stored = sessionBindings.get(sessionId);
        if (!stored || !isSameSessionBinding(stored, requestBinding)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Session binding mismatch' }));
          return;
        }
        // GET streams inherit the negotiated session version (fetch-based SDK
        // clients send the header; EventSource-style streams cannot add one).
        if (req.method !== 'GET' && !checkMcpProtocolVersion(req, res, true)) return;
        // Touch session to reset idle timer
        touchSession(sessionId);
        const session = sessions.get(sessionId)!;
        await session.transport.handleRequest(req, res);
        return;
      }

      // New session — create a fresh McpServer instance with a session limit
      // to prevent memory exhaustion. The original crash was caused by unbounded
      // server creation; we cap concurrent sessions and clean up closed ones.
      if (req.method === 'POST') {
        if (!checkMcpProtocolVersion(req, res, false)) return;
        // Buffer session-less POSTs so an `initialize` carrying an
        // unsupported version (or disagreeing with the header) fails here
        // with the supported list. The SDK would otherwise silently upgrade
        // the version and mint a session for a version we do not support.
        const rawBody = await readBodyWithLimit(req, res);
        if (rawBody === null) return;
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawBody.toString('utf8'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
          return;
        }
        const headerVersion = req.headers['mcp-protocol-version'];
        if (!checkMcpInitializeBody(res, parsedBody, Array.isArray(headerVersion) ? undefined : headerVersion)) return;
        // Enforce max concurrent sessions to prevent memory exhaustion
        const MAX_CONCURRENT_SESSIONS = 50;
        if (sessions.size >= MAX_CONCURRENT_SESSIONS) {
          const evicted = await evictOldestHttpSession(sessions, removeSession, unregisterActiveSession);
          if (evicted) sessionBindings.delete(evicted);
        }

        const { server, ready } = createDMRXMcpServer({
          ...config,
          allowedTools: authResult.allowedTools,
        });
        // Ensure subagent tools are registered before connect so tools/list
        // reflects them for the Streamable HTTP transport.
        await ready;
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid: string) => {
            sessions.set(sid, { server, transport });
            sessionBindings.set(sid, requestBinding);
            touchSession(sid, () => {
              // Close transport AND server on cleanup to free memory and sockets.
              const s = sessions.get(sid);
              if (s) void closeHttpSessionResources(s);
              sessions.delete(sid);
              sessionBindings.delete(sid);
              unregisterActiveSession(sid);
            });
            registerActiveSession(sid, { id: sid, server, transport: transport as unknown as ActiveSession['transport'] });
          },
        });

        transport.onclose = () => {
          if (transport.sessionId) {
            removeSession(transport.sessionId);
            const s = sessions.get(transport.sessionId);
            if (s) void closeHttpSessionResources(s);
            sessions.delete(transport.sessionId);
            sessionBindings.delete(transport.sessionId);
            unregisterActiveSession(transport.sessionId);
          } else {
            // Never initialized: no session was stored, but the per-attempt
            // server must still be released.
            void closeHttpSessionResources({ server, transport: transport as unknown as ActiveSession['transport'] });
          }
        };

        try {
          await server.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
        } catch (err) {
          // Initialization failure: release both resources exactly once so a
          // half-connected session never leaks.
          if (transport.sessionId) {
            const sid = transport.sessionId;
            removeSession(sid);
            const s = sessions.get(sid);
            if (s) await closeHttpSessionResources(s);
            else await closeHttpSessionResources({ server, transport: transport as unknown as ActiveSession['transport'] });
            sessions.delete(sid);
            sessionBindings.delete(sid);
            unregisterActiveSession(sid);
          } else {
            await closeHttpSessionResources({ server, transport: transport as unknown as ActiveSession['transport'] });
          }
          throw err;
        }
        return;
      }

      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request' }));
      return;
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', transport: 'streamable-http', sessions: sessions.size }));
      return;
    }

    if (url.pathname === '/tools') {
      const authResult = checkAuthAndGetAllowedTools(req, res);
      if (!authResult.authorized) return;
      // Create temp server/state to get full tools list. Await ready so the
      // subagent-tool refresh has landed — otherwise /tools can return a short
      // list on a cold process.
      const { state: tempState, ready: tempReady } = createDMRXMcpServer({
        ...config,
        allowedTools: authResult.allowedTools,
      });
      await tempReady;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tools: tempState.sdkTools }));
      return;
    }

    if (url.pathname === '/metrics') {
      try {
        const metricsUrl = `http://127.0.0.1:${telemetryConfig.metricsPort}${telemetryConfig.metricsPath}`;
        const metricsRes = await fetch(metricsUrl);
        const metricsBody = await metricsRes.text();
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
        res.end(metricsBody);
      } catch {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Metrics unavailable' }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }));

  httpServer.listen(port, host, () => {
    console.log(`DMR-X MCP server (Streamable HTTP) listening on http://${host}:${port}`);
    console.log(`  MCP endpoint:    http://${host}:${port}/mcp`);
    console.log(`  Health endpoint:  http://${host}:${port}/health`);
    if (config.a2a?.enabled) {
      console.log(`  Agent Card:      http://${host}:${port}/.well-known/agent.json`);
      console.log(`  A2A Tasks:       http://${host}:${port}/a2a/tasks/send`);
    }
  });

  // Cleanup sweep on process exit
  process.on('SIGINT', () => clearInterval(sweepInterval));
  process.on('SIGTERM', () => clearInterval(sweepInterval));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function disposeAndExit(client: MCPClient | null, code: number): Promise<void> {
  if (client) {
    try {
      await client.dispose();
    } catch (err) {
      console.error('Error disposing external MCP client:', err);
    }
  }

  // Gracefully drain active SSE / Streamable HTTP sessions
  await drainSessions(5000);

  // Flush the MCP server's own DB, then close A2A persistence. Both are
  // best-effort — a failure must never block the process from exiting.
  try {
    await closeDb();
  } catch (err) {
    console.error('Error closing database:', err);
  }
  try {
    const { closePersistence } = await import('./a2a/persistence.js');
    closePersistence();
  } catch (err) {
    console.error('Error closing A2A persistence:', err);
  }
  process.exit(code);
}

async function main(): Promise<void> {
  const configFile = loadConfigFile();
  // Validate startup discovery authority before building connectors/telemetry.
  // MCP inference proxies through the gateway; seeding its own static catalog
  // must not implicitly authorize probes of every known provider.
  const discoveryProviderIds = resolveModelDiscoveryProviders(configFile, PROVIDER_CATALOG.map(p => p.id));
  const transport = resolveConfig(configFile, 'transport', 'DMRX_MCP_TRANSPORT', 'stdio').toLowerCase();
  const { mcpConfig, externalMcpClient, telemetryConfig: tc } = await buildConfig();
  telemetryConfig = tc;

  // Initialize A2A task persistence (sqlite file — survives restart).
  // No-op (in-memory) if DMRX_A2A_DB_PATH is unset.
  if (mcpConfig.a2a?.enabled) {
    const { initPersistence } = await import('./a2a/persistence.js');
    // Ownership must follow the principal THIS listener authenticated, not the
    // raw Authorization header: the identity seam was documented but never
    // installed, so every A2A owner id was a digest of a caller-chosen string
    // and only survived review because guardHttpRequest authenticates first.
    const { installAuthenticatedOwnerResolver } = await import('./a2a/owner.js');
    // Same credential set the A2A boundary authenticates against (see
    // buildA2AHttpBearerPolicy), so the validated principal and the owner digest
    // come from one source of truth.
    const a2aPolicy = buildA2AHttpBearerPolicy();
    const { setA2ABearerPolicy } = await import('./a2a/security.js');
    setA2ABearerPolicy(a2aPolicy);
    installAuthenticatedOwnerResolver(a2aPolicy);
    const dbPath = process.env.DMRX_A2A_DB_PATH || '';
    const { waitForPersistenceReady, isPersistenceDurable } = await import('./a2a/persistence.js');
    if (process.env.NODE_ENV === 'production' && mcpConfig.a2a?.agentCard?.url && !mcpConfig.a2a.agentCard.url.startsWith('https://')) {
      console.error('FATAL: A2A Agent Card URL must use HTTPS in production.');
      await disposeAndExit(externalMcpClient, 1);
      return;
    }
    if (process.env.NODE_ENV === 'production' && !dbPath) {
      console.error('FATAL: DMRX_A2A_DB_PATH must be set when A2A is enabled in production.');
      await disposeAndExit(externalMcpClient, 1);
      return;
    }
    await initPersistence({ dbPath: dbPath || undefined });
    await waitForPersistenceReady();
    if (process.env.NODE_ENV === 'production' && !isPersistenceDurable()) {
      console.error('FATAL: A2A durable persistence could not be initialized in production.');
      await disposeAndExit(externalMcpClient, 1);
      return;
    }
  }

  // Start telemetry service (Prometheus metrics + OTel tracing)
  const telemetry = getTelemetryService(tc);
  try {
    await telemetry.start();
    console.log(`Telemetry started — metrics at http://127.0.0.1:${tc.metricsPort}${tc.metricsPath}`);
  } catch (err) {
    console.error('Failed to start telemetry (continuing without):', err);
  }

  // Initialize the DB (isolated DMRX_DATA_DIR so we don't contend with the
  // gateway's encrypted DB file lock). This populates the router's candidate
  // pool and enables DB-backed tools (image generation, policy, context).
  if (!process.env.DMRX_DATA_DIR) {
    process.env.DMRX_DATA_DIR = path.join(os.homedir(), '.dmr-x', 'mcp');
  }
  try {
    await initDb();
    console.log('Database initialized for MCP server.');
    // Seed providers from the local catalog + .env keys into our own DB, then
    // load the routing candidate pool so the Router can actually route.
    try {
      const registered = await autoRegisterProviders({ discoveryProviderIds });
      console.log(`Auto-registered ${registered.length} providers for MCP server.`);
    } catch (regErr) {
      console.error('Provider auto-register failed (candidates may be empty):', regErr);
    }
    try {
      const candidates = await registryService.getCandidates();
      mcpConfig.candidates = candidates;
      console.log(`Loaded ${candidates.length} routing candidates for MCP server.`);
    } catch (candErr) {
      console.error('Failed to load routing candidates (routing tools unavailable):', candErr);
    }
  } catch (err) {
    console.error('Failed to initialize database (DB-backed tools unavailable):', err);
  }

  if (transport !== 'stdio' && !hasConfiguredBearerAuth()) {
    if (process.env.NODE_ENV === 'production') {
      console.error('FATAL: MCP bearer auth must be configured in production (DMRX_MCP_API_KEY, apiKeysConfig, or DMRX_MCP_API_KEYS_CONFIG). Refusing to start without authentication.');
      await disposeAndExit(externalMcpClient, 1);
      return;
    }
    console.warn('WARNING: MCP server running without authentication — set DMRX_MCP_API_KEY to secure it');
  }

  // Register shutdown handlers
  const shutdown = async (signal: string) => {
    console.error(`\nReceived ${signal}, shutting down...`);
    try {
      await telemetry.shutdown();
    } catch {
      // Ignore telemetry shutdown errors
    }
    await disposeAndExit(externalMcpClient, 0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Publish the config the transports close over so the config watcher can
  // write runtime changes (e.g. aggregation being enabled) back into it.
  liveConfig = mcpConfig;

  switch (transport) {
    case 'stdio':
      await startStdio(mcpConfig);
      break;
    case 'sse':
      await startSSE(mcpConfig);
      break;
    case 'http':
    case 'streamable':
    case 'streamable-http':
      await startStreamableHTTP(mcpConfig);
      break;
    default:
      console.error(`Unknown transport: ${transport}. Use "stdio", "sse", or "http".`);
      await disposeAndExit(externalMcpClient, 1);
  }

  // Start config file watcher for live aggregation server changes
  if (liveHandle) {
    startConfigWatcher();
    startUpstreamLivenessWatcher();
  }
}

/**
 * Periodically probe every connected upstream (aggregated) MCP server and
 * auto-reconnect any that dropped. This keeps the dmrx_* tool surface — and
 * any aggregated upstream tools — available WITHOUT requiring a restart of
 * DMR-X or the mcp-server process when an upstream cuts out.
 *
 * The shared external client lives in liveHandle.state.externalMcpClient; the
 * registry already implements reconnect()/scheduleReconnect(), but nothing
 * calls them automatically today, so a dropped upstream stays dead until manual
 * intervention. This sweeper closes that gap.
 */
function startUpstreamLivenessWatcher(): void {
  const handle = liveHandle;
  if (!handle) return;

  const client = handle.state.externalMcpClient;
  if (!client) {
    console.error('[upstream-watcher] No external MCP client — liveness watcher disabled');
    return;
  }

  const LIVENESS_INTERVAL_MS = 15_000; // 15s sweep
  const LIVENESS_TIMEOUT_MS = 5_000; // per-upstream probe timeout
  const registry = client.getRegistry();

  const timer = setInterval(async () => {
    try {
      const connectedIds = client.listServers();
      await Promise.allSettled(
        connectedIds.map(async (id) => {
          const server = registry.get(id);
          if (!server) return;
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), LIVENESS_TIMEOUT_MS);
            await server.client.listTools();
            clearTimeout(timer);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`[upstream-watcher] Upstream '${id}' unresponsive, scheduling reconnect: ${reason}`);
            try {
              await client.disconnectServer(id);
            } catch { /* best-effort */ }
            registry.scheduleReconnect(server.config);
            reconcileExternalTools(handle.server, handle.state);
          }
        })
      );
    } catch (err) {
      console.error('[upstream-watcher] Sweep error:', err);
    }
  }, LIVENESS_INTERVAL_MS);

  process.on('SIGINT', () => clearInterval(timer));
  process.on('SIGTERM', () => clearInterval(timer));
  console.error(`[upstream-watcher] Watching upstream MCP servers every ${LIVENESS_INTERVAL_MS}ms`);
}

/**
 * Watch dmrx-mcp.config.json for changes to the aggregation servers list
 * and live-reconcile external MCP server connections and tool registrations.
 */
function startConfigWatcher(): void {
  // Determine the config file path (same resolution as loadConfigFile)
  const configPath = process.env.DMRX_MCP_CONFIG
    ? path.resolve(process.cwd(), process.env.DMRX_MCP_CONFIG)
    : path.resolve(process.cwd(), 'dmrx-mcp.config.json');

  // Track the last known set of aggregation server IDs to detect changes
  let knownServerIds = new Set<string>();
  const registry = liveHandle!.state.externalMcpClient?.getRegistry();
  if (registry) {
    for (const s of registry.listAll()) {
      knownServerIds.add(s.config.id);
    }
  }

  watchFile(configPath, { interval: MCP_CONFIG_WATCH_INTERVAL }, async () => {
    const handle = liveHandle;
    if (!handle) return;

    // If the file doesn't exist (yet), skip this poll cycle
    if (!existsSync(configPath)) return;

    try {
      const content = readFileSync(configPath, 'utf-8');
      const config = JSON.parse(content);

      // Read desired aggregation servers (from either config path or env var)
      const desiredServers: MCPServerConfig[] = [];
      if (config?.aggregation?.servers?.length) {
        for (const s of config.aggregation.servers) {
          if (s && typeof s.id === 'string' && typeof s.name === 'string' &&
              (s.transport === 'stdio' || s.transport === 'sse')) {
            desiredServers.push(s as MCPServerConfig);
          }
        }
      }

      const desiredIds = new Set(desiredServers.map(s => s.id));

      // Quick check: if server IDs are identical, no change needed
      if (knownServerIds.size === desiredIds.size &&
          [...knownServerIds].every(id => desiredIds.has(id))) {
        return;
      }

      console.error(`[config-watcher] Aggregation servers changed: ${knownServerIds.size} -> ${desiredIds.size}`);

      // Create the outbound client on demand. When the process boots with
      // aggregation disabled there is no client, and the connect loop below
      // used to be skipped entirely — so enabling aggregation by editing the
      // config could never take effect without a restart, and knownServerIds
      // was still advanced, silently swallowing every later edit too.
      let currentClient = handle.state.externalMcpClient;
      if (!currentClient && desiredServers.length > 0) {
        currentClient = new MCPClient();
        handle.state.externalMcpClient = currentClient;
        // Also publish it on the shared config so per-session servers created
        // from here on register the aggregated tools too.
        if (liveConfig) liveConfig.externalMcpClient = currentClient;
        console.error('[config-watcher] Aggregation enabled at runtime — created external MCP client');
      }

      // Disconnect removed servers and connect new ones in parallel
      if (currentClient) {
        const removals: Array<Promise<void>> = [];
        const additions: Array<Promise<void>> = [];
        const currentServers = new Set(currentClient.listServers());

        for (const id of knownServerIds) {
          if (!desiredIds.has(id) && currentServers.has(id)) {
            removals.push(
              currentClient.disconnectServer(id)
                .then(() => console.error(`[config-watcher] Disconnected server: ${id}`))
                .catch((err) => console.error(`[config-watcher] Error disconnecting server ${id}:`, err))
            );
          }
        }

        for (const serverCfg of desiredServers) {
          if (!knownServerIds.has(serverCfg.id) && !currentServers.has(serverCfg.id)) {
            additions.push(
              currentClient.connectServer(serverCfg)
                .then(() => console.error(`[config-watcher] Connected server: ${serverCfg.id}`))
                .catch((err) => console.error(`[config-watcher] Error connecting server ${serverCfg.id}:`, err))
            );
          }
        }

        await Promise.all([...removals, ...additions]);
      }

      // Update known IDs
      knownServerIds = desiredIds;

      // Reconcile tool registrations on the McpServer instance
      handle.state.lastError = null;
      reconcileExternalTools(handle.server, handle.state);
    } catch (err) {
      console.error('[config-watcher] Failed to process config change:', err);
    }
  });

  console.error(`[config-watcher] Watching ${configPath} for aggregation server changes`);
}

main().catch((error) => {
  console.error('Fatal error starting DMR-X MCP server:', error);
  process.exit(1);
});
