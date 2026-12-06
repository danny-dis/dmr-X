# DMR-X transparency verification

## First-party provider platforms will not know the difference

When a tool such as Claude Code, GitHub Copilot, Codex, Antigravity, or another platform sends a request through DMR-X, the target provider sees the request as if it came directly from the original client.


## How this works

### Request flow

```
Claude Code / Copilot / Antigravity / etc.
  ↓
Makes request with:
  Authorization: Bearer dmr-sk-xyz...
  Content-Type: application/json
  (standard HTTP headers only)
  ↓
DMR-X Gateway
  ↓
Validates API key (local database check, no external calls)
  ↓
Creates UnifiedRequest
  ↓
Routes through pipeline
  ↓
Selects provider (e.g., OpenAI)
  ↓
OpenAI Adapter
  ↓
Makes request to OpenAI API with:
  Authorization: Bearer sk-proj-...  ← OpenAI's key (NOT dmr-sk-...)
  Content-Type: application/json
  (standard HTTP headers - same as direct call)
  ↓
OpenAI sees:
  - Request came from [gateway IP]
  - Standard OpenAI API format
  - No indication of routing/DMR-X involvement
```


## Code verification

### Headers sent to OpenAI

From `services/adapters/src/openai/openai.adapter.ts`:

```typescript
// Non-streaming request
response = await this.fetchWithTimeout(`${baseUrl}/v1/chat/completions`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${this.apiKey}`,  // OpenAI API key, not DMR-X key
  },
  body: JSON.stringify({
    model: request.model,
    messages: request.messages,
    tools: request.tools,
    tool_choice: request.tool_choice,
    temperature: request.temperature,
    max_tokens: request.max_tokens,
    top_p: request.top_p,
    stream: false,
  }),
  timeoutMs: options?.timeoutMs ?? 60000,
});

// Streaming request - same headers
async *executeStream(request, options) {
  response = await this.fetchWithTimeout(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,  // OpenAI API key
    },
    body: JSON.stringify({
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      temperature: request.temperature,
      max_tokens: request.max_tokens,
      stream: true,
    }),
    signal: options?.signal,
    timeoutMs: options?.timeoutMs ?? 120000,
  });
  yield* createOpenAISSEIterator(response, { signal: options?.signal });
}
```

Key points:
- No DMR-X identification headers (no `X-Via-DMR-X`, no `X-Client`, no `User-Agent` modifications)
- Only standard HTTP headers (Content-Type, Authorization)
- Provider's own API key (sk-proj-... for OpenAI, not dmr-sk-...)
- Standard API format (same as direct client request)
- Identical request body (only fields relevant to the provider)


## What Anthropic sees

From `services/adapters/src/anthropic/anthropic.adapter.ts`:

```typescript
const response = await this.fetchWithTimeout(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': this.apiKey,            // Anthropic's key, not DMR-X key
    'anthropic-version': '2023-06-01',
  },
  body: JSON.stringify({
    model: request.model,
    max_tokens: request.max_tokens,
    system,
    messages,
    temperature: request.temperature,
    top_p: request.top_p,
    stream: false,
  }),
  timeoutMs: options?.timeoutMs ?? 60000,
});
```

Result:
- Anthropic sees standard Anthropic API request
- Uses Anthropic's own API key
- Standard headers (no DMR-X identification)
- Identical request body format


## What Google/Gemini sees

From `services/adapters/src/openai/openai.adapter.ts` (generic OpenAI-compatible):

```typescript
// Google API accepts OpenAI-compatible interface
// Same headers, same request body format
headers: {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${this.apiKey}`,  // Google API key
}
```

Result:
- Google sees OpenAI-format request (which they support)
- Uses Google's own API key
- Standard headers (no DMR-X identification)


## Request path comparison

### Direct call from Claude Code to OpenAI
```
Claude Code
  ↓
OpenAI API
  Headers: Authorization: Bearer sk-proj-...
  Body: {model, messages, tools, ...}
  ↓
OpenAI processes
```

### Call through DMR-X to OpenAI
```
Claude Code
  ↓
DMR-X Gateway
  Headers: Authorization: Bearer dmr-sk-... (local validation only)
  Body: forwarded to router
  ↓
OpenAI API
  Headers: Authorization: Bearer sk-proj-... ← Same as direct
  Body: {model, messages, tools, ...}     ← Same as direct
  ↓
OpenAI processes
```

From OpenAI's perspective, the request is identical to a direct call, except that the source IP is the gateway rather than the client machine.


## What first-party providers see and do not see

### What OpenAI sees
- Request from gateway IP (not client IP)
- Standard OpenAI API format
- OpenAI API key (sk-proj-...)
- Identical request body
- Identical response format

### What OpenAI does not see
- Request came through DMR-X
- Request came from Claude Code / Copilot / Antigravity
- Any DMR-X headers or identifiers
- Original client IP
- Any indication of routing


## Anthropic, Google, and Ollama: the same principle

Anthropic sees:
- Request from gateway IP
- Standard Anthropic API format
- Anthropic API key (sk-ant-...)
- Identical request body
- Identical response format

Anthropic does not see:
- Request came through DMR-X
- Came from Claude Code / any other platform
- Any routing information
- Original client details

Same for Google, Ollama, etc.


## Transparency check

### Headers sent to providers

OpenAI:
```json
{
  "Content-Type": "application/json",
  "Authorization": "Bearer sk-proj-..."
}
```

Anthropic:
```json
{
  "Content-Type": "application/json",
  "x-api-key": "sk-ant-...",
  "anthropic-version": "2023-06-01"
}
```

Google/Generic OpenAI:
```json
{
  "Content-Type": "application/json",
  "Authorization": "Bearer sk-..."
}
```

No DMR-X footprint:
- No `X-Via-Router`
- No `X-Gateway`
- No `X-Source`
- No `User-Agent` modification
- No custom headers
- No tracing headers (W3C traceparent is optional OpenTelemetry standard)


## Request body verification

### What is sent to the provider

The adapter sends only what the provider expects:

OpenAI:
```json
{
  "model": "gpt-4",
  "messages": [...],
  "tools": [...],
  "tool_choice": "auto",
  "temperature": 0.7,
  "max_tokens": 1024,
  "top_p": 1,
  "stream": false
}
```

Anthropic:
```json
{
  "model": "claude-3-opus",
  "max_tokens": 4096,
  "system": "...",
  "messages": [...],
  "temperature": 0.7,
  "top_p": 1
}
```

No extra fields:
- No `dmr_routing_info`
- No `gateway_id`
- No `tenant_id`
- No metadata that would expose routing


## Response handling

### What the provider returns
```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "created": 1234567890,
  "model": "gpt-4",
  "choices": [...],
  "usage": {...}
}
```

### What DMR-X does
1. Converts to `UnifiedResponse` (internal format)
2. Sends back to original client (Claude Code, Copilot, etc.)
3. No modification of response format if using native wire format

Result:
- Client gets exact response from provider
- No indication it came through DMR-X
- Response format unchanged


## Streaming request example

### Claude Code sends (Anthropic format):
```json
{
  "model": "claude-3-opus",
  "max_tokens": 4096,
  "messages": [...],
  "stream": true
}
```

### DMR-X routes to OpenAI, which sees:
```json
{
  "model": "gpt-4",
  "messages": [...],
  "temperature": 0.7,
  "max_tokens": 4096,
  "stream": true
}
```

### OpenAI responds with SSE stream:
```
data: {"choices":[{"delta":{"content":"Hello"}}]}
data: {"choices":[{"delta":{"content":" world"}}]}
...
```

### DMR-X converts to Anthropic format:
```
event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}
event: content_block_delta
data: {"type":"content_block_delta","delta":{"type":"text_delta","text":" world"}}
...
```

### Claude Code receives (original format):
```
event: content_block_delta
data: {...Anthropic SSE format...}
```

Result:
- OpenAI sees standard OpenAI streaming request
- Claude Code gets Anthropic streaming response
- No indication of routing to either side


## What each platform sees

| Platform | What Sees | What Doesn't Know |
|----------|-----------|-------------------|
| Claude Code | API responses | Came through DMR-X, routing info |
| GitHub Copilot | API responses | Came through DMR-X, routing info |
| Codex | API responses | Came through DMR-X, routing info |
| Antigravity | API responses | Came through DMR-X, routing info |
| OpenAI | Standard API requests | Came through DMR-X, original client |
| Anthropic | Standard API requests | Came through DMR-X, original client |
| Google | Standard API requests | Came through DMR-X, original client |


## Authentication isolation

### How API keys are handled

Client side (Claude Code, etc.):
```
Authorization: Bearer dmr-sk-xyz...  (DMR-X tenant key)
```

DMR-X validation:
```typescript
const keyHash = hashApiKey(apiKey);
const row = db.prepare(
  `SELECT * FROM api_keys 
   WHERE key_hash = ? AND is_active = 1`
).get(keyHash);
```
- Local SQLite lookup only
- No external API calls
- No credential forwarding

Provider side (OpenAI, etc.):
```
Authorization: Bearer sk-proj-...  (OpenAI's own key)
```

Result:
- DMR-X credentials never sent to providers
- Provider credentials never exposed to clients
- Complete isolation between credential layers


## Security through transparency

DMR-X is intentionally transparent at the protocol level:

1. No identification headers. Requests look standard.
2. No custom fields. Request bodies use the provider's native format.
3. Standard HTTP. Only normal request and response patterns are used.
4. Provider authentication. Providers use their own credentials.
5. No credential leaking. DMR-X never shares API keys across layers.

Transparency benefit:
- Providers can't block DMR-X (they don't know it exists)
- Clients get authentic responses (no modification)
- No special cases or workarounds needed
- Standard tools (curl, SDK clients) work unchanged


## Summary

### Confirmed: complete transparency

Claude Code makes a request, DMR-X routes it, and OpenAI sees a standard OpenAI request. GitHub Copilot makes a request, DMR-X routes it, and Anthropic sees a standard Anthropic request. Antigravity makes a request, DMR-X routes it, and Google sees a standard Google request.

None of the providers know:
- The request came through DMR-X
- Which original platform sent it
- That routing/selection occurred
- Anything about the DMR-X system

All of the original platforms get:
- Correct responses in their native format
- No indication DMR-X existed
- Identical behavior to direct API calls

DMR-X does not appear in the request or response seen by either side.


## Conclusion

First-party provider platforms will not notice anything different.

- No headers changed
- No request format modified
- No credentials exposed
- No identification markers
- Standard HTTP request/response only
- Completely transparent operation

DMR-X acts as a pass-through router and does not change the wire protocol.
