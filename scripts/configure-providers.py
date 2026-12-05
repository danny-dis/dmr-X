#!/usr/bin/env python3
"""Configure preferred providers and models for DMR-X gateway."""

import json
import requests
import time
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_providers():
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    return resp.json().get("providers", [])

def test_model(model_name, num_tests=3):
    log(f"\nTesting model: {model_name}")
    results = []
    for i in range(num_tests):
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={
                    "model": model_name,
                    "messages": [{"role": "user", "content": f"Test {i+1}"}],
                    "max_tokens": 20
                },
                timeout=30
            )
            elapsed = time.time() - start
            if resp.status_code == 200:
                data = resp.json()
                actual_model = data.get("model", "unknown")
                fallback = data.get("dmrx_fallback", {})
                results.append({"success": True, "elapsed": elapsed, "model": actual_model, "fallback": fallback.get("reason", "none") if fallback else "none"})
                log(f"  ✓ Test {i+1}: {elapsed:.2f}s, model={actual_model}, fallback={fallback.get('reason', 'none')}")
            else:
                results.append({"success": False, "error": resp.status_code})
                log(f"  ✗ Test {i+1}: HTTP {resp.status_code}")
        except Exception as e:
            results.append({"success": False, "error": str(e)})
            log(f"  ✗ Test {i+1}: {str(e)[:50]}")
    
    success_rate = sum(1 for r in results if r.get("success")) / len(results) * 100
    avg_time = sum(r.get("elapsed", 0) for r in results) / len(results)
    log(f"  Summary: {success_rate:.0f}% success, avg {avg_time:.2f}s")
    return results

def main():
    log("="*70)
    log("DMR-X Provider/Model Configuration Guide")
    log("="*70)
    
    # Show current config
    log("\n[Current Configuration from .env]")
    config_lines = [
        "DMRX_PROVIDER_ALLOWLIST=google,cohere,mistral,nvidia-nim,openrouter-free,opencode-zen,gitlawb,tencent,pollinations,pollinations-images,tokenrouter",
        "DMRX_FREE_PROVIDERS=openrouter-free,codestral-free,google,mistral,deepseek,tencent,nvidia-nim,routeway,ovhcloud,gitlawb,opencode-zen,cohere,pollinations,pollinations-images,tokenrouter",
        "DMRX_FREE_TIER_STRATEGY=load_balance",
    ]
    for line in config_lines:
        log(f"  {line}")
    
    # List working providers
    log("\n[Available Working Providers]")
    providers = get_providers()
    working = [p for p in providers if p.get("is_healthy")]
    for p in working[:10]:
        tier = p.get("tier", "unknown")
        key_status = "WITH KEY" if p.get("hasKey") else "NO KEY"
        log(f"  ✓ {p['name']:20} tier={tier:10} models={p.get('modelCount', 0)} [{key_status}]")
    
    # Test some models
    log("\n[Test] Preferred Models:")
    test_models = [
        ("auto", "Auto-routed (current default)"),
        ("google/gemini-2.0-flash", "Google Gemini (fast free)"),
        ("mistral/mistral-medium-3.5", "Mistral Medium"),
    ]
    
    for model, desc in test_models:
        log(f"\n  Testing: {desc}")
        test_model(model, num_tests=2)
    
    # Show how to configure
    log("\n" + "="*70)
    log("HOW TO CONFIGURE PREFERRED PROVIDERS/MODELS")
    log("="*70)
    
    methods = """
1. ENVIRONMENT VARIABLES (.env file)
   ---------------------------------
   Edit: ~/Documents/projects/DMR-X/.env
   
   # Limit to specific providers only:
   DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter
   
   # Set quality target:
   DMRX_DEFAULT_QUALITY_TARGET=balanced  # cheap|balanced|premium
   
   # Change free tier strategy:
   DMRX_FREE_TIER_STRATEGY=load_balance  # or fail_fast|prefer_paid
   # load_balance: Distribute across all free providers
   # fail_fast: Use first working provider
   # prefer_paid: Try paid providers first

2. API REQUEST WITH MODEL PREFIX
   ------------------------------
   Format: "{provider}/{model}"
   
   Examples:
   - google/gemini-2.0-flash       → Google's model
   - mistral/mistral-medium-3.5    → Mistral's model
   - tokenrouter/deepseek-v3       → TokenRouter's model
   
   This bypasses auto-routing and goes directly to specified provider.

3. PROVIDER PRIORITY (Admin API)
   ------------------------------
   Higher priority = tried first. Default is 0.
   
   PATCH /v1/admin/providers/{id} with:
   {
     "priority": 10
   }
   
   Example: Set Google as highest priority:
   curl -X PATCH http://127.0.0.1:47113/v1/admin/providers/{google_id} \\
     -H "X-API-Key: {admin_key}" \\
     -H "Content-Type: application/json" \\
     -d '{"priority": 10}'

4. AGENT-SPECIFIC PREFERENCES
   ----------------------------
   When creating/importing agents:
   
   {
     "preferredModel": "google/gemini-2.0-flash",
     "modelTier": "premium",  // or "budget" for cheapest
     "allowedTools": ["tool1", "tool2"]
   }
   
   Agents will prefer their configured model when available.
"""
    log(methods)
    
    log("\n" + "="*70)
    log("RECOMMENDED SETUP FOR YOUR USE CASE")
    log("="*70)
    log("""
To minimize fallback and improve response times:

1. Set DMRX_FREE_TIER_STRATEGY=fail_fast
   - Uses first working provider instead of load balancing
   - Reduces latency by avoiding multi-provider checks
   
2. Limit ALLOWLIST to your favorites:
   DMRX_PROVIDER_ALLOWLIST=google,mistral,tokenrouter
   
3. Or pin specific models:
   curl -X POST http://127.0.0.1:47113/v1/chat/completions \\
     -d '{"model":"google/gemini-2.0-flash",...}'
   
4. For agents, set preferredModel in agent config
""")
    log("="*70)

if __name__ == "__main__":
    main()
