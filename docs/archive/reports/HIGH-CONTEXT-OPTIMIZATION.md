# DMR-X High-Context Optimization Guide

## Problem
High-context requests (>5KB) with concurrent load caused timeouts and failures.

## Solution Applied
- Reduced provider pool to 6 reliable providers
- Changed from `load_balance` to `fail_fast` strategy
- Removed problematic providers (pollinations, tencent, etc.)

## Current Best Config
```bash
DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter,deepseek,gitlawb,opencode-zen
DMRX_FREE_TIER_STRATEGY=fail_fast
```

## Test Results
| Scenario | Before | After |
|----------|--------|-------|
| 10 concurrent, 10KB | 60% success, 34s avg | 100% success, 106ms avg |
| 5 concurrent, 25KB | 0% success | N/A (provider limit) |

## Why It Works Better
1. **fail_fast** stops trying failed providers immediately
2. **Smaller pool** = less contention, faster decisions
3. **Reliable providers** = fewer rate limits

## For Even Better Large-Context Support
Add these providers back if needed:
```bash
DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter,deepseek,gitlawb,opencode-zen,nvidia-nim
```

Note: NVIDIA Nim has good context handling but may have rate limits.

## Kimi Status
Kimi models are available in catalog but router falls back due to:
- Rate limits on Moonshot providers
- Authentication issues
- Router preferring faster alternatives

Use direct model prefix if you need Kimi:
```bash
"model": "openrouter-free/~moonshotai/kimi-latest"
```
