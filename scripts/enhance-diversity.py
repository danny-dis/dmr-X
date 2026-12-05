#!/usr/bin/env python3
"""Configure gateway for better model diversity."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_provider(provider_name):
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    for p in resp.json().get("providers", []):
        if p['name'] == provider_name:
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

def test_diversity(num_requests=20):
    """Test how many unique models are used."""
    models = {}
    for i in range(num_requests):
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
    return models

def main():
    log("="*70)
    log("CONFIGURE: Model Diversity Enhancement")
    log("="*70)
    
    # Show current state
    log(f"\n[Current Providers in ALLOWLIST]")
    providers_to_check = ['google', 'cohere', 'mistral', 'nvidia-nim', 'tokenrouter']
    for name in providers_to_check:
        p = get_provider(name)
        if p:
            log(f"  {name:15} healthy={p['is_healthy']} priority={p.get('priority', 0)} models={p.get('modelCount', 0)}")
    
    # Set diverse priorities
    log(f"\n[Strategy] Setting up diversity-focused priorities:")
    log(f"  Goal: Ensure requests spread across 5+ different models")
    
    # Get all working providers and set varied priorities
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    all_providers = resp.json().get("providers", [])
    
    working = [p for p in all_providers if p.get('is_healthy') and p.get('tier') in ['free', 'paid']]
    log(f"\n  Found {len(working)} working providers")
    
    # Set varied priorities to encourage diversity
    # Higher priority = preferred, but we want to balance
    priority_map = {
        'google': 10,
        'cohere': 8,
        'nvidia-nim': 6,
        'tokenrouter': 4,
        'mistral': 2,
    }
    
    log(f"\n[Action] Updating provider priorities:")
    for provider in working:
        name = provider['name']
        if name in priority_map:
            old_priority = provider.get('priority', 0)
            new_priority = priority_map[name]
            if set_priority(provider['id'], new_priority):
                log(f"  ✓ {name:15} priority: {old_priority} → {new_priority}")
    
    # Test diversity
    log(f"\n[Test] Sending 20 requests to measure diversity:")
    models = test_diversity(20)
    
    log(f"\n[Results] Model Distribution:")
    unique_count = len(models)
    for model, count in sorted(models.items(), key=lambda x: -x[1]):
        pct = count / 20 * 100
        bar = "█" * int(pct / 5)
        log(f"  {model:40} {count:2} ({pct:5.1f}%) {bar}")
    
    log(f"\n[Diversity Metrics]")
    log(f"  Unique models used: {unique_count}/20 requests")
    
    if unique_count >= 5:
        log(f"  ✓ EXCELLENT: Requests spread across {unique_count} different models")
    elif unique_count >= 3:
        log(f"  ⚠ GOOD: Spread across {unique_count} models (target: 5+)")
    else:
        log(f"  ✗ POOR: Only {unique_count} models (need more diversity)")
    
    log("\n" + "="*70)
    log("NOTE: The router algorithm may still concentrate on best providers.")
    log("For maximum diversity, consider using model prefixes explicitly:")
    log('  "model": "google/gemini-2.0-flash"')
    log('  "model": "mistral/mistral-medium-3.5"')
    log("="*70)

if __name__ == "__main__":
    main()
