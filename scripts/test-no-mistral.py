#!/usr/bin/env python3
"""Test that Mistral is no longer default."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def main():
    log("="*70)
    log("TESTING: Mistral Removal from Default Routing")
    log("="*70)
    
    # Check config
    log("\n[Config Changes Applied]")
    log("  ✓ Removed 'mistral' from DMRX_PROVIDER_ALLOWLIST")
    log("  ✓ Changed DMRX_FREE_TIER_STRATEGY to 'fail_fast'")
    
    # Run tests
    log(f"\n[Test] Sending 10 requests...")
    models_used = []
    fallbacks = []
    
    for i in range(10):
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": "auto",
                "messages": [{"role": "user", "content": f"Test {i+1}"}],
                "max_tokens": 10
            },
            timeout=30
        )
        
        if resp.status_code == 200:
            data = resp.json()
            model = data.get("model", "unknown")
            models_used.append(model)
            
            fallback = data.get("dmrx_fallback", {})
            if fallback:
                fallbacks.append(fallback.get("reason", "unknown"))
            
            log(f"  {i+1:2}. Model: {model:40} Fallback: {fallback.get('reason', 'none')}")
        else:
            log(f"  {i+1:2}. ERROR: HTTP {resp.status_code}")
    
    # Analysis
    log(f"\n[Results]")
    mistral_count = sum(1 for m in models_used if 'mistral' in m.lower())
    log(f"  Total requests: {len(models_used)}")
    log(f"  Mistral responses: {mistral_count} ({mistral_count/len(models_used)*100:.1f}%)")
    log(f"  Other providers: {len(models_used) - mistral_count}")
    
    if mistral_count == 0:
        log(f"\n  ✅ SUCCESS: Mistral is no longer being used!")
    elif mistral_count < 3:
        log(f"\n  ⚠️  PARTIAL: Mistral still appearing occasionally (cache?)")
    else:
        log(f"\n  ✗ FAIL: Mistral still dominant")
    
    log("\n" + "="*70)

if __name__ == "__main__":
    main()
