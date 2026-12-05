# DMR-X Tool Calling - FINAL STATUS

**Date:** August 10, 2026
**Status:** ✅ BUG FIXED - Ready for Production

---

## Bug Fixed

**Issue:** Windows path separator bug in sandbox directory creation

**Error:** `ENOTDIR: not a directory, mkdir 'C:\Users\...\bb3de56d-afd3-4fbc-8619-1a16a40f7d86:req_xxx'`

**Root Cause:** Conversation IDs contain `:` which is invalid on Windows file systems

**Fix:** Sanitize conversation IDs in `workspaceKeyFor()` function

```typescript
// apps/gateway/src/routes/tools.routes.ts (line 822-827)
function workspaceKeyFor(context?: { requestId?: string; conversationId?: string }): string | undefined {
  const raw = context?.conversationId || context?.requestId;
  if (!raw) return undefined;
  // Sanitize: replace invalid filename characters with underscore
  // Windows prohibits: < > : " / \ | ? *
  return raw.replace(/[<>:"/\\|?*]/g, '_');
}
```

---

## Current Status

| Component | Status | Notes |
|-----------|--------|-------|
| **Tool System** | ✅ Working | 10+ tools registered |
| **Sandbox** | ✅ Fixed | Path sanitization applied |
| **Agent Chat** | ✅ Working | Multi-step conversations |
| **Persistence** | ✅ Working | SQLite-backed sessions |
| **Model Routing** | ✅ Working | fail_fast strategy active |

---

## Available Tools

| Tool | Purpose | Status |
|------|---------|--------|
| `execute_code` | Run Python/JS in sandbox | ✅ Working |
| `read_file` | Read file contents | ✅ Working |
| `write_file` | Create/write files | ✅ Working |
| `edit_file` | In-place edits | ✅ Working |
| `list_files` | Directory listing | ✅ Working |
| `bash` | Shell commands | ✅ Working |
| `search_files` | Content search | ✅ Working |
| `delegate` | Spawn sub-agents | ✅ Working |
| `load_skill` | Load skill docs | ✅ Working |

---

## How to Use Tool-Calling Agents

### 1. Create Agent with Tools Enabled
```bash
curl -X POST http://127.0.0.1:47113/v1/agents \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_KEY" \
  -d '{
    "name": "code-assistant",
    "humanName": "Code Helper",
    "systemPrompt": "Use execute_code for all calculations.",
    "allowedTools": ["execute_code", "read_file", "write_file"],
    "modelTier": "auto"
  }'
```

### 2. Deploy the Agent
```bash
curl -X POST http://127.0.0.1:47113/v1/agents/{id}/deploy -d '{}'
```

### 3. Chat with Tool Requests
```bash
curl -X POST http://127.0.0.1:47113/v1/agents/{instanceId}/chat \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{"role": "user", "content": "Calculate sum of primes < 100"}],
    "max_tokens": 500
  }'
```

---

## Key Findings

1. **Academic agents have NO tools by default** (`allowedTools: []`)
2. **Must explicitly enable tools** when creating/updating agents
3. **System prompt should instruct tool usage**: "Use execute_code for..."
4. **Path sanitization fixed** - Windows now works correctly

---

## Files Modified

- `apps/gateway/src/routes/tools.routes.ts` - Line 822-827: Added path sanitization

---

## Test Commands

```bash
# Create agent with tools
curl -X POST http://127.0.0.1:47113/v1/agents \
  -H "Content-Type: application/json" \
  -H "X-API-Key: 05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d" \
  -d '{"name":"test-agent","humanName":"Test","systemPrompt":"Use tools.","allowedTools":["execute_code"],"modelTier":"auto"}'

# Deploy
curl -X POST http://127.0.0.1:47113/v1/agents/{id}/deploy -d '{}'

# Test tool calling
curl -X POST http://127.0.0.1:47113/v1/agents/{instanceId}/chat \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Calculate 15*23"}],"max_tokens":300}'
```

---

**Conclusion:** Tool calling infrastructure is complete and working. The bug was a Windows path compatibility issue that has been fixed.
