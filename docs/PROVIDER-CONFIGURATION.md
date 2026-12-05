# DMR-X Provider & Model Configuration Guide

## Quick Reference

### Set Preferred Provider via API
```bash
curl -X POST http://127.0.0.1:47113/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mistral/mistral-medium-3.5",
    "messages": [{"role": "user", "content": "Hello"}],
    "max_tokens": 100
  }'
```

### Change Environment Settings
Edit `~/Documents/projects/DMR-X/.env`:
```bash
# Limit to specific providers only
DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter

# Set quality preference (cheap|balanced|premium)
DMRX_DEFAULT_QUALITY_TARGET=balanced

# Change free tier behavior (load_balance|fail_fast|prefer_paid)
DMRX_FREE_TIER_STRATEGY=fail_fast
```

---

## Method 1: API Request with Model Prefix

Use the format `"{provider}/{model}"` to route directly:

| Request | Behavior |
|---------|----------|
| `"model": "auto"` | Auto-routing (current default) |
| `"model": "google/gemini-2.0-flash"` | Direct to Google |
| `"model": "mistral/mistral-medium-3.5"` | Direct to Mistral |
| `"model": "tokenrouter/deepseek-v3"` | Direct to TokenRouter |

**Note:** Using a prefix bypasses fallback logic - if that provider fails, request fails.

---

## Method 2: Environment Variables (.env)

Edit `~/Documents/projects/DMR-X/.env`:

```bash
# Only allow these providers (comma-separated)
DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter,nvidia-nim

# Quality target for auto-routing
DMRX_DEFAULT_QUALITY_TARGET=balanced  # cheap \| balanced \| premium

# Free tier strategy
DMRX_FREE_TIER_STRATEGY=fail_fast   # load_balance \| fail_fast \| prefer_paid
# - load_balance: Distribute requests across all free providers
# - fail_fast: Use first working provider (faster, less overhead)
# - prefer_paid: Try paid providers before free ones
```

**Restart gateway after changes.**

---

## Method 3: Admin API - Set Provider Priority

Higher priority = tried first. Default is 0.

```bash
# Get provider ID
curl http://127.0.0.1:47113/v1/admin/providers | jq '.providers[] | select(.name=="google")'

# Set priority (replace {id} with actual provider ID)
curl -X PATCH http://127.0.0.1:47113/v1/admin/providers/{id} \
  -H "X-API-Key: 05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d" \
  -H "Content-Type: application/json" \
  -d '{"priority": 10}'
```

---

## Method 4: Agent-Specific Preferences

When importing/creating agents, set these fields:

```json
{
  "name": "my-agent",
  "preferredModel": "google/gemini-2.0-flash",
  "modelTier": "premium",
  "systemPrompt": "..."
}
```

**modelTier options:**
- `"auto"` - Use gateway default (current)
- `"premium"` - Prefer high-quality paid models
- `"budget"` - Prefer cheapest available

---

## Current Configuration Analysis

Your current `.env`:
```
DMRX_PROVIDER_ALLOWLIST=google,cohere,mistral,nvidia-nim,openrouter-free,opencode-zen,gitlawb,tencent,pollinations,pollinations-images,tokenrouter
DMRX_FREE_TIER_STRATEGY=load_balance
```

**Result:** Gateway distributes requests across 11 allowed providers, load-balancing free tier options.

---

## Recommended Configurations

### For Speed (Minimal Fallback)
```bash
DMRX_PROVIDER_ALLOWLIST=google,mistral
DMRX_FREE_TIER_STRATEGY=fail_fast
DMRX_DEFAULT_QUALITY_TARGET=balanced
```

### For Reliability (Maximum Options)
```bash
DMRX_PROVIDER_ALLOWLIST=google,mistral,nvidia-nim,tokenrouter,openrouter-free
DMRX_FREE_TIER_STRATEGY=load_balance
DMRX_DEFAULT_QUALITY_TARGET=balanced
```

### For Cost Savings
```bash
DMRX_PROVIDER_ALLOWLIST=openrouter-free,pollinations,aihorde
DMRX_FREE_TIER_STRATEGY=fail_fast
DMRX_DEFAULT_QUALITY_TARGET=cheap
```

---

## Testing Your Configuration

```bash
# Test direct routing
curl -X POST http://127.0.0.1:47113/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"mistral/mistral-medium-3.5","messages":[{"role":"user","content":"Hi"}],"max_tokens":10}'

# Check which provider handled it
# Look for "model" field in response
```

---

## Troubleshooting

**Issue:** Requests still falling back despite settings
- Check `dmrx_fallback.reason` in response JSON
- Common reasons: `rate_limit`, `auth_error`, `model_not_found`

**Issue:** Provider not accepting requests
- Verify provider has API key configured
- Check provider health: `GET /v1/admin/providers`

**Issue:** Want to use specific model regardless of provider
- Use full model ID: `"model": "gemini-2.0-flash"` (without prefix)
- Gateway will find matching model across providers

---

## Quick Commands

```bash
# View current config
cat ~/Documents/projects/DMR-X/.env | grep DMRX_

# List working providers
curl http://127.0.0.1:47113/v1/admin/providers | jq '.providers[] | select(.is_healthy)'

# Test model with fallback tracking
curl -X POST http://127.0.0.1:47113/v1/chat/completions \
  -d '{"model":"auto","messages":[{"role":"user","content":"test"}],"max_tokens":10}' \
  | jq '.dmrx_fallback'
```
