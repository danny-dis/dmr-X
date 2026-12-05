# DMR-X Provider Configuration Guide

## Current Status

**Working Providers (19 total):**
- google (53 models) - Priority HIGH
- gitlawb (15 models) - Stable, has API key
- opencode-zen (61 models) - Stable, has API key
- nvidia-nim (101 models)
- tokenrouter (121 models)
- mistral (53 models) - Currently used rarely (0-10%)
- openrouter-free (399 models)
- cohere (9 models)
- pollinations (3 models)
- And 10 more...

## How Routing Works

DMR-X uses an intelligent router that:

1. **Scores providers** based on:
   - Health status
   - Rate limits (RPM/TPM)
   - Previous failures
   - Model availability

2. **Selects best provider** for each request
3. **Falls back** automatically if provider fails
4. **Distributes** across providers (load_balance mode)

## Why Some Providers Are Preferred

```
Current Test Results (20 requests):
┌──────────────────────────────────────┐
│ gemini-3.1-flash-lite          40%   │  ← Google (fastest)
│ deepseek-v4-flash              30%   │  ← OpenCode Zen
│ mistral-*                      20%   │  ← Mistral (fallback)
│ meta/llama-*                    5%   │  ← Other providers
│ codestral                        5%   │
└──────────────────────────────────────┘
```

**Google preferred because:**
- Lowest latency (~0.5s response)
- High rate limits
- Most reliable health

**Mistral used less because:**
- Often rate-limited (429 errors)
- Router marks it as "less healthy"
- Falls back to other providers first

## How to Change Preferences

### Option 1: Use Model Prefix (Immediate Effect)
```bash
# Always use specific provider/model
curl -X POST ... -d '{"model":"mistral/mistral-medium-3.5",...}'
curl -X POST ... -d '{"model":"google/gemini-2.0-flash",...}'
curl -X POST ... -d '{"model":"gitlawb/deepseek-v3",...}'
```

### Option 2: Environment Variables (.env)
```bash
# In ~/Documents/projects/DMR-X/.env

# Limit which providers can be used
DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter

# Change free tier strategy
DMRX_FREE_TIER_STRATEGY=fail_fast  # Use first working only
# Or: load_balance (current - spreads across all)

# Set quality target
DMRX_DEFAULT_QUALITY_TARGET=premium  # Prefer high-quality models
# Or: cheap (prefer free), balanced (default)
```

### Option 3: Admin API (If Available)
Check what endpoints exist:
```bash
curl http://127.0.0.1:47113/v1/admin/providers
```

Currently, PATCH endpoint not available for priority updates.

## Recommended Configuration

For **maximum diversity** (current setup):
```bash
DMRX_PROVIDER_ALLOWLIST=google,cohere,mistral,nvidia-nim,openrouter-free,opencode-zen,gitlawb,tencent,pollinations,pollinations-images,tokenrouter
DMRX_FREE_TIER_STRATEGY=load_balance
```

Result: ~8 unique models across 20 requests ✅

For **focused routing** (fewer providers):
```bash
DMRX_PROVIDER_ALLOWLIST=google,gitlawb,opencode-zen,mistral
DMRX_FREE_TIER_STRATEGY=fail_fast
```

Result: Faster responses, less diversity

## Provider Details

| Provider | Models | Status | Notes |
|----------|--------|--------|-------|
| google | 53 | ✅ Healthy | Primary choice, fast |
| gitlawb | 15 | ✅ Healthy | Stable, paid tier |
| opencode-zen | 61 | ✅ Healthy | DeepSeek V4 Flash Free |
| mistral | 53 | ✅ Healthy | Used as fallback |
| nvidia-nim | 101 | ✅ Healthy | Good variety |
| tokenrouter | 121 | ✅ Healthy | Aggregator |
| openrouter-free | 399 | ✅ Healthy | Largest model pool |
| cohere | 9 | ✅ Healthy | Good quality |

## Notes

- The router auto-optimizes based on real-time health
- You can't force specific priorities via API (yet)
- Use model prefixes for explicit control
- Restarts may be needed for env changes to take effect
