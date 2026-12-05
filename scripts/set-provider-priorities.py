#!/usr/bin/env python3
"""Configure provider priorities for better diversity."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_provider(name):
    """Get provider info by name."""
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    for p in resp.json().get("providers", []):
        if p['name'] == name:
            return p
    return None

def set_priority(provider_id, priority):
    """Set provider priority via admin API."""
    # Try different endpoint formats
    endpoints = [
        f"{GATEWAY_URL}/v1/admin/providers/{provider_id}",
        f"{GATEWAY_URL}/v1/providers/{provider_id}",
    ]
    
    for url in endpoints:
        try:
            resp = requests.patch(
                url,
                json={"priority": priority},
                headers={"X-API-Key": ADMIN_KEY, "Content-Type": "application/json"},
                timeout=10
            )
            if resp.status_code == 200:
                return True, resp.json()
            else:
                log(f"  {url}: HTTP {resp.status_code} - {resp.text[:100]}")
        except Exception as e:
            log(f"  {url}: Error - {str(e)[:50]}")
    
    return False, None

def main():
    log("="*70)
    log("Configure Provider Priorities")
    log("="*70)
    
    # Get target providers
    targets = ['google', 'gitlawb', 'opencode-zen', 'mistral', 'nvidia-nim', 'tokenrouter']
    
    log(f"\n[Step 1] Finding Providers:")
    providers = {}
    for name in targets:
        p = get_provider(name)
        if p:
            providers[name] = p
            log(f"  ✓ {name:20} id={p['id'][:12]}... priority={p.get('priority', 0)} models={p.get('modelCount', 0)}")
        else:
            log(f"  ✗ {name:20} not found")
    
    if len(providers) < 3:
        log("\n  Not enough providers found. Check if gateway is running.")
        return
    
    # Set priorities (higher = preferred)
    priority_map = {
        'google': 10,
        'gitlawb': 8,
        'opencode-zen': 7,
        'nvidia-nim': 6,
        'tokenrouter': 5,
        'mistral': 3,
    }
    
    log(f"\n[Step 2] Setting Priorities:")
    for name, new_priority in priority_map.items():
        if name in providers:
            old_priority = providers[name].get('priority', 0)
            success, result = set_priority(providers[name]['id'], new_priority)
            if success:
                log(f"  ✓ {name:20} {old_priority} → {new_priority}")
            else:
                log(f"  ✗ {name:20} failed to update")
        else:
            log(f"  ? {name:20} skipped (not found)")
    
    # Test routing
    log(f"\n[Step 3] Testing Distribution (20 requests):")
    models = {}
    for i in range(20):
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
            model = resp.json().get("model", "unknown")
            models[model] = models.get(model, 0) + 1
    
    # Show results
    unique_count = len(models)
    log(f"\n[Results]")
    log(f"  Unique models: {unique_count}")
    
    for model, count in sorted(models.items(), key=lambda x: -x[1]):
        pct = count / 20 * 100
        log(f"  {model:40} {count:2} ({pct:5.1f}%)")
    
    if unique_count >= 5:
        log(f"\n  ✅ SUCCESS: Good diversity across {unique_count} models")
    else:
        log(f"\n  ⚠️  Limited diversity: {unique_count} models (target: 5+)")
    
    log("\n" + "="*70)
    log("NOTE: Priority changes may require gateway restart to take effect.")
    log("="*70)

if __name__ == "__main__":
    main()
