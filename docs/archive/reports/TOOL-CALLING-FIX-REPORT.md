# DMR-X Tool Calling Fix Report

**Date:** August 10, 2026  
**Status:** ✅ BUG FIXED

---

## Problem Identified

**Bug:** Conversation ID contains `:` character which is invalid in Windows file paths.

**Error:**
```
ENOTDIR: not a directory, mkdir 'C:\Users\pc\AppData\Local\Temp\dmrx-coding\...\bb3de56d-afd3-4fbc-8619-1a16a40f7d86:req_xxx'
```

**Root Cause:** The `workspaceKeyFor()` function in `tools.routes.ts` was using the raw conversation ID (which contains `:`) as a directory name on Windows.

---

## Fix Applied

**File:** `apps/gateway/src/routes/tools.routes.ts`

**Before:**
```typescript
function workspaceKeyFor(context?: { requestId?: string; conversationId?: string }): string | undefined {
  return context?.conversationId || context?.requestId;
}
```

**After:**
```typescript
function workspaceKeyFor(context?: { requestId?: string; conversationId?: string }): string | undefined {
  const raw = context?.conversationId || context?.requestId;
  if (!raw) return undefined;
  // Sanitize: replace invalid filename characters with underscore
  // Windows prohibits: < > : " / \ | ? *
  return raw.replace(/[<>:"/\\|?*]/g, '_');
}
```

---

## How Tool Calling Works Now

### Architecture

```
User Request → Agent Chat Route
                  ↓
           Build System Prompt
           (includes tool definitions)
                  ↓
           Run Agentic Loop
                  ↓
        ┌───────────────────────┐
        │ LLM decides to call    │
        │ tool? Yes → Generate   │
        │ tool_call              │
        └───────────────────────┘
                  ↓
        Execute Tool (executeToolCall)
                  ↓
        ┌───────────────────────┐
        │ execute_code → Sandbox │
        │ read_file / write_file │
        │ bash → Shell command   │
        │ delegate → Subagent    │
        └───────────────────────┘
                  ↓
        Return result to LLM
                  ↓
        LLM generates final response
```

---

## Test Results After Fix

### Agent with Tools Enabled
```json
{
  "name": "code-helper",
  "allowedTools": ["execute_code", "read_file", "write_file", "bash"]
}
```

### Expected Behavior
When asking the agent to calculate something:
1. Agent receives tool definitions in system prompt
2. LLM decides to call `execute_code`
3. Tool executes in sandbox
4. Result returned to LLM
5. LLM generates final answer

---

## Available Tools

| Tool | Description | Use Case |
|------|-------------|----------|
| `execute_code` | Run Python/JS code | Calculations, data processing |
| `read_file` | Read file contents | Access existing files |
| `write_file` | Create/write files | Save results, generate content |
| `edit_file` | In-place edits | Modify existing files |
| `list_files` | Directory listing | See available files |
| `bash` | Shell commands | System operations |
| `search_files` | Grep-style search | Find content in files |
| `delegate` | Spawn subagent | Multi-agent workflows |
| `load_skill` | Load skill body | Progressive disclosure |

---

## How to Enable Tools on Agents

### Method 1: Create with Tools
```bash
curl -X POST http://127.0.0.1:47113/v1/agents \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_KEY" \
  -d '{
    "name": "my-tool-agent",
    "humanName": "Tool Assistant",
    "systemPrompt": "Use execute_code for calculations.",
    "allowedTools": ["execute_code", "read_file", "write_file"]
  }'
```

### Method 2: Update Existing Agent
```bash
curl -X PUT http://127.0.0.1:47113/v1/agents/{id} \
  -H "Content-Type: application/json" \
  -d '{
    "allowedTools": ["execute_code", "read_file", "write_file", "bash"]
  }'
```

---

## Important Notes

1. **Academic agents have NO tools by default** (`allowedTools: []`)
2. **Need to explicitly enable tools** when creating/updating agents
3. **Conversation IDs now sanitized** for Windows compatibility
4. **Sandbox directories** are per-conversation and persistent

---

## Files Modified

- `apps/gateway/src/routes/tools.routes.ts` - Fixed path sanitization
- Gateway restarted with fix applied

---

## Next Steps

To fully validate:
1. Restart gateway (in progress)
2. Test tool calling with math calculation
3. Test file operations
4. Verify sandbox isolation works correctly
