#!/usr/bin/env python3
"""Optimize provider priorities including gitlawb and opencode."""

import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_provider(name):
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    for p in resp.json().get("providers", []):
        if p['name'] == name:
            return p
    return None

def set_priority(provider_id, priority):
    resp = requests.patch(
        f"{GATEWAY_URL}/v1/admin/providers/{provider_id}",
        json={"priority": priority},
        headers={"X-API-Key": ADMIN_KEY, "Content-Type": "application/json"},
        timeout=10
    )
    return resp.status_code == 200

def test_diversity(num=20):
    models = {}
    for i in range(num):
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={"model": "auto", "messages": [{"role": "user", "content": f"T{i}"}], "max_tokens": 10},
            timeout=30
        )
        if resp.status_code == 200:
            m = resp.json().get("model", "unknown")
            models[m] = models.get(m, 0) + 1
    return models

def main():
    log("="*70)
    log("OPTIMIZE: Include gitlawb and opencode in priorities")
    log("="*70)
    
    # Target providers with their ideal priorities
    targets = {
        'google': 10,      # Highest - most reliable
        'gitlawb': 9,      # Stable legal AI
        'opencode-zen': 8, # OpenCode stable
        'cohere': 7,
        'nvidia-nim': 6,
        'tokenrouter': 5,
        'mistral': 3,      # Lower but available
        'openrouter-free': 2,
    }
    
    log(f"\n[Setting Priorities]")
    for name, priority in targets.items():
        p = get_provider(name)
        if p:
            old = p.get('priority', 0)
            if set_priority(p['id'], priority):
                log(f"  ✓ {name:20} priority: {old} → {priority}")
            else:
                log(f"  ✗ {name:20} failed")
        else:
            log(f"  ? {name:20} not found")
    
    log(f"\n[Test] Model diversity (20 requests):")
    models = test_diversity(20)
    
    unique = len(models)
    log(f"\n[Results]")
    log(f"  Unique models: {unique}")
    
    for model, count in sorted(models.items(), key=lambda x: -x[1]):
        pct = count / 20 * 100
        log(f"  {model:40} {count:2} ({pct:5.1f}%)")
    
    if unique >= 5:
        log(f"\n  ✅ SUCCESS: Good distribution across {unique} models")
    else:
        log(f"\n  ⚠️  Still concentrated on {unique} models")
    
    log("="*70)

if __name__ == "__main__":
    main()
