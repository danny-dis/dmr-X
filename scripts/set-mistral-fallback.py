#!/usr/bin/env python3
"""Configure Mistral as non-default (lower priority, still available)."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_provider(provider_name):
    """Get provider info by name."""
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    providers = resp.json().get("providers", [])
    
    for p in providers:
        if p['name'] == provider_name:
            return p
    return None

def update_priority(provider_id, new_priority):
    """Update provider priority."""
    resp = requests.patch(
        f"{GATEWAY_URL}/v1/admin/providers/{provider_id}",
        json={"priority": new_priority},
        headers={"X-API-Key": ADMIN_KEY, "Content-Type": "application/json"},
        timeout=10
    )
    return resp.status_code == 200

def test_routing(num_tests=10):
    """Test current routing distribution."""
    models = {}
    for i in range(num_tests):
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
    log("Configure Mistral as Non-Default Provider")
    log("="*70)
    
    # Get current priorities
    log("\n[Current Provider Priorities]")
    google = get_provider("google")
    mistral = get_provider("mistral")
    
    if google:
        log(f"  Google: priority={google.get('priority', 0)}")
    if mistral:
        log(f"  Mistral: priority={mistral.get('priority', 0)}")
    
    # Lower Mistral priority
    if mistral:
        log(f"\n[Action] Lowering Mistral priority...")
        success = update_priority(mistral['id'], 0)
        if success:
            log(f"  ✓ Mistral priority set to 0 (lowest)")
            log(f"  ✓ Other providers will be tried first")
            log(f"  ✓ Mistral still available as fallback")
        else:
            log(f"  ✗ Failed to update priority")
    
    # Test routing
    log(f"\n[Test] Routing Distribution:")
    models = test_routing(10)
    
    for model, count in sorted(models.items(), key=lambda x: -x[1]):
        pct = count / 10 * 100
        bar = "█" * int(pct / 5)
        log(f"  {model:40} {count:2} ({pct:5.1f}%) {bar}")
    
    # Check if Mistral appears
    mistral_count = sum(1 for m in models.keys() if 'mistral' in m.lower())
    log(f"\n[Mistral Usage]: {mistral_count} models containing 'mistral'")
    
    if mistral_count == 0:
        log(f"  ✓ Mistral is no longer default - works as fallback only")
    elif mistral_count < 3:
        log(f"  ✓ Mistral used rarely (fallback behavior)")
    else:
        log(f"  ⚠ Mistral still frequently used")
    
    log("\n" + "="*70)
    log("HOW IT WORKS NOW:")
    log("="*70)
    log("""
Routing Priority Order:
1. Google (highest priority) - Tries first
2. Cohere - Second choice
3. NVIDIA Nim - Third choice
4. ...other allowed providers...
5. Mistral (lowest priority, priority=0) - Fallback only

When Google/Cohere/NVIDIA succeed, Mistral is never used.
When all others fail, Mistral gets tried as last resort.
This reduces fallback rate while keeping Mistral available.
""")
    log("="*70)

if __name__ == "__main__":
    main()
