#!/usr/bin/env python3
"""Test DMR-X gateway fallback behavior."""

import json
import requests
import time
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def test_fallback_rate(num_requests=50):
    """Test how often fallback is triggered."""
    log(f"\n{'='*60}")
    log(f"Testing fallback behavior ({num_requests} requests)")
    log(f"{'='*60}")
    
    fallback_count = 0
    no_fallback = 0
    errors = 0
    models_used = {}
    
    for i in range(num_requests):
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={
                    "model": "auto",
                    "messages": [{"role": "user", "content": f"Response {i}"}],
                    "max_tokens": 20
                },
                timeout=30
            )
            elapsed = time.time() - start
            
            if resp.status_code == 200:
                data = resp.json()
                model = data.get("model", "unknown")
                fallback = data.get("dmrx_fallback", {})
                
                # Track models
                models_used[model] = models_used.get(model, 0) + 1
                
                if fallback:
                    fallback_count += 1
                    if i < 5:  # Log first few
                        log(f"  [{i+1}] FALLBACK: {model} (from {fallback.get('fromModelId', '?')}, reason: {fallback.get('reason', '?')})")
                else:
                    no_fallback += 1
                    if i < 5:  # Log first few
                        log(f"  [{i+1}] DIRECT: {model} ({elapsed:.2f}s)")
            else:
                errors += 1
                log(f"  [{i+1}] ERROR: HTTP {resp.status_code}")
                
        except Exception as e:
            errors += 1
            log(f"  [{i+1}] EXCEPTION: {str(e)[:50]}")
        
        # Progress indicator
        if (i + 1) % 10 == 0:
            log(f"  ... {i+1}/{num_requests} requests processed")
    
    # Summary
    log(f"\n{'='*60}")
    log(f"RESULTS")
    log(f"{'='*60}")
    log(f"  Total requests: {num_requests}")
    log(f"  Fallback triggered: {fallback_count} ({fallback_count/num_requests*100:.1f}%)")
    log(f"  Direct routing: {no_fallback} ({no_fallback/num_requests*100:.1f}%)")
    log(f"  Errors: {errors}")
    
    log(f"\n  Models used:")
    for model, count in sorted(models_used.items(), key=lambda x: -x[1]):
        log(f"    - {model}: {count} times ({count/num_requests*100:.1f}%)")
    
    log(f"{'='*60}\n")
    
    return {
        "total": num_requests,
        "fallback": fallback_count,
        "direct": no_fallback,
        "errors": errors,
        "models": models_used
    }

def main():
    log("="*60)
    log("DMR-X GATEWAY FALLBACK ANALYSIS")
    log(f"Time: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log("="*60)
    
    # Test with different request patterns
    results = []
    
    # Test 1: Rapid sequential requests
    results.append(("rapid_sequential", test_fallback_rate(50)))
    
    # Test 2: Check provider health
    log("\n" + "="*60)
    log("PROVIDER HEALTH SUMMARY")
    log("="*60)
    
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
        data = resp.json()
        providers = data.get("providers", [])
        
        healthy = [p for p in providers if p.get("is_healthy")]
        with_key = [p for p in providers if p.get("hasKey")]
        inactive = [p for p in providers if p.get("tier") in ["inactive", "unavailable"]]
        
        log(f"  Total providers: {len(providers)}")
        log(f"  Healthy: {len(healthy)}")
        log(f"  With API keys: {len(with_key)}")
        log(f"  Inactive: {len(inactive)}")
        
        log(f"\n  Healthy providers with keys:")
        for p in with_key[:10]:
            log(f"    - {p['name']}: {p.get('modelCount', 0)} models")
            
    except Exception as e:
        log(f"  Error checking providers: {e}")
    
    log("\n" + "="*60)
    log("ANALYSIS COMPLETE")
    log("="*60)

if __name__ == "__main__":
    main()
