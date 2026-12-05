#!/usr/bin/env python3
"""Verify Mistral is available but not default."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def main():
    log("="*70)
    log("VERIFY: Mistral Availability & Routing")
    log("="*70)
    
    # Check if Mistral is in allowlist
    log("\n[Step 1] Provider Allowlist Check")
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    data = resp.json()
    
    # Get env config
    with open("~/Documents/projects/DMR-X/.env", "r") as f:
        env_content = f.read()
    
    allowlist_line = [l for l in env_content.split('\n') if 'ALLOWLIST' in l][0]
    providers = allowlist_line.split('=')[1].split(',')
    
    log(f"  ALLOWLIST contains: {len(providers)} providers")
    
    mistral_in_list = 'mistral' in providers
    log(f"  'mistral' in list: {mistral_in_list} ✓" if mistral_in_list else f"  'mistral' in list: {mistral_in_list} ✗")
    
    # Check Mistral provider health
    mistral_providers = [p for p in data['providers'] if p['name'] == 'mistral']
    if mistral_providers:
        p = mistral_providers[0]
        log(f"\n[Step 2] Mistral Provider Status")
        log(f"  Name: {p['name']}")
        log(f"  Healthy: {p['is_healthy']}")
        log(f"  Tier: {p.get('tier', 'unknown')}")
        log(f"  Models: {p.get('modelCount', 0)}")
        log(f"  Priority: {p.get('priority', 0)}")
    else:
        log(f"\n[Step 2] Mistral provider NOT FOUND in gateway")
    
    # Test routing
    log(f"\n[Step 3] Routing Test (10 requests)")
    models = []
    for i in range(10):
        r = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={"model": "auto", "messages": [{"role": "user", "content": f"Test {i}"}], "max_tokens": 10},
            timeout=30
        )
        if r.status_code == 200:
            model = r.json().get("model", "unknown")
            models.append(model)
            log(f"  {i+1:2}. {model}")
    
    # Analysis
    log(f"\n[Results]")
    mistral_count = sum(1 for m in models if 'mistral' in m.lower())
    log(f"  Total requests: {len(models)}")
    log(f"  Mistral used: {mistral_count} ({mistral_count/len(models)*100:.0f}%)")
    log(f"  Other providers: {len(models) - mistral_count}")
    
    log(f"\n[Conclusion]")
    if mistral_in_list and mistral_count == 0:
        log(f"  ✓ Mistral IS in the allowlist (available)")
        log(f"  ✓ Mistral is NOT default (algorithm prefers others)")
        log(f"  ✓ This is CORRECT behavior - Mistral available as fallback")
    elif mistral_in_list and mistral_count > 0:
        log(f"  ⚠ Mistral is being used {mistral_count} times")
        log(f"  → May need to lower priority further")
    else:
        log(f"  ✗ Mistral not in allowlist")
    
    log("\n" + "="*70)

if __name__ == "__main__":
    main()
