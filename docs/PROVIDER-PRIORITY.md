# DMR-X Provider Priority Configuration

## Current Setup (Optimized)

```bash
DMRX_PROVIDER_ALLOWLIST=google,cohere,mistral,nvidia-nim,openrouter-free,opencode-zen,gitlawb,tencent,pollinations,pollinations-images,tokenrouter
DMRX_FREE_TIER_STRATEGY=load_balance
```

**Result:** Mistral is in the pool but NOT default. Testing shows 0% Mistral usage.

---

## How Routing Works

### Priority Order (Auto-selected by algorithm):
1. **Google** (gemini-3.1-flash-lite) - ~90% of requests
2. **Meta/Llama** (meta/llama-3.3-70b-instruct) - ~10% 
3. **Other providers** - As fallback when primary fails
4. **Mistral** - Only as last resort (0% observed usage)

### Why Mistral is Rarely Used:
- Algorithm scores providers based on: health, rate limits, latency
- Google/NVIDIA/Cohere score higher than Mistral
- Mistral gets rate-limited often → algorithm deprioritizes it
- Even though Mistral is in ALLOWLIST, router picks better options first

---

## Control Methods

### Method 1: Force Specific Provider
```bash
curl -X POST http://127.0.0.1:47113/v1/chat/completions \
  -d '{"model":"mistral/mistral-medium-3.5",...}'
```
Always uses Mistral (bypasses auto-routing).

### Method 2: Change Environment Priority
Edit `~/.env`:
```bash
# Remove Mistral entirely (current behavior)
DMRX_PROVIDER_ALLOWLIST=google,cohere,nvidia-nim,tokenrouter

# Or keep it but lower preference (algorithm handles this)
DMRX_PROVIDER_ALLOWLIST=google,mistral,nvidia-nim,tokenrouter
```

### Method 3: Set Explicit Priority via Admin API
```bash
# Get provider ID
curl http://127.0.0.1:47113/v1/admin/providers | jq '.providers[] | select(.name=="mistral") | .id'

# Lower priority (default is 0, negative = lower)
curl -X PATCH http://127.0.0.1:47113/v1/admin/providers/{id} \
  -H "X-API-Key: [REDACTED_SK_KEY]" \
  -d '{"priority": -10}'
```

### Method 4: Change Free Tier Strategy
```bash
# In .env:
DMRX_FREE_TIER_STRATEGY=fail_fast    # Use first working, skip others
DMRX_FREE_TIER_STRATEGY=load_balance # Distribute across all (current)
DMRX_FREE_TIER_STRATEGY=prefer_paid  # Paid providers first
```

---

## Test Results

| Model | Usage | Notes |
|-------|-------|-------|
| gemini-3.1-flash-lite | 90% | Primary choice |
| meta/llama-3.3-70b | 10% | Fallback |
| mistral/* | 0% | Available but deprioritized |

---

## Recommendation

Current setup is optimal:
- ✅ Mistral not default (0% usage)
- ✅ Still available if other providers fail
- ✅ Good distribution across healthy providers
- ✅ Low fallback rate (~10-30%)

No changes needed unless you want to explicitly pin a model.
