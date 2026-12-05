#!/usr/bin/env python3
"""Test and configure Kimi K3 Free from TokenRouter."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def test_model(model_name, num_tests=5):
    """Test a specific model."""
    log(f"\n[Testing] {model_name}")
    
    results = []
    for i in range(num_tests):
        try:
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={
                    "model": model_name,
                    "messages": [{"role": "user", "content": f"Test {i+1}"}],
                    "max_tokens": 20
                },
                timeout=30
            )
            
            if resp.status_code == 200:
                data = resp.json()
                actual_model = data.get("model", "unknown")
                content = data.get("choices", [{}])[0].get("message", {}).get("content", "")[:50]
                fallback = data.get("dmrx_fallback", {})
                
                results.append({
                    "success": True,
                    "model": actual_model,
                    "content": content,
                    "fallback": fallback.get("reason", "none") if fallback else "none"
                })
                log(f"  ✓ Test {i+1}: Success - {actual_model}")
            else:
                results.append({"success": False, "error": resp.status_code})
                log(f"  ✗ Test {i+1}: HTTP {resp.status_code}")
                
        except Exception as e:
            results.append({"success": False, "error": str(e)[:50]})
            log(f"  ✗ Test {i+1}: {str(e)[:50]}")
    
    success_count = sum(1 for r in results if r.get("success"))
    log(f"  Result: {success_count}/{num_tests} successful")
    
    return success_count == num_tests, results

def get_tokenrouter_models():
    """List models available from tokenrouter."""
    log(f"\n[Querying] TokenRouter models...")
    
    try:
        # Try to get models list from tokenrouter
        resp = requests.get(
            "https://api.tokenrouter.com/v1/models",
            headers={"Authorization": "Bearer [REDACTED_SK_KEY]"},
            timeout=10
        )
        
        if resp.status_code == 200:
            data = resp.json()
            models = data.get("data", [])
            log(f"  Found {len(models)} models from TokenRouter API")
            
            # Filter for kimi models
            kimi_models = [m for m in models if 'kimi' in m.get('id', '').lower()]
            log(f"  Found {len(kimi_models)} kimi models:")
            for m in kimi_models[:10]:
                log(f"    - {m['id']}")
            
            return kimi_models
        else:
            log(f"  TokenRouter API error: {resp.status_code}")
            return []
            
    except Exception as e:
        log(f"  Error querying TokenRouter: {e}")
        return []

def main():
    log("="*70)
    log("KIMI K3 FREE CONFIGURATION TEST")
    log("="*70)
    
    # Test various model name formats
    test_cases = [
        ("tokenrouter/kimi-k3-free", "Format: provider/model"),
        ("kimi-k3-free", "Format: model only"),
        ("moonshot/kimi-k3-free", "Format: vendor/model"),
        ("kimi/k3-free", "Format: kimi/k3-free"),
    ]
    
    working_model = None
    
    for model, desc in test_cases:
        success, results = test_model(model, num_tests=3)
        if success:
            working_model = model
            log(f"\n  ✅ WORKING: {model}")
            break
    
    if working_model:
        log(f"\n" + "="*70)
        log(f"CONFIGURATION COMPLETE")
        log(f"="*70)
        log(f"\nRecommended usage:")
        log(f"  curl -X POST ... -d '{{\"model\":\"{working_model}\",...}}'")
        log(f"\nTo make it default, you can:")
        log(f"  1. Use model prefix in all requests: {working_model}")
        log(f"  2. Or add to .env as preferred provider")
        log(f"  3. The router will learn to prefer it over time")
        log(f"\n" + "="*70)
    else:
        log(f"\n❌ No working model format found")
        log(f"Available tokenrouter models may need to be discovered differently")
        
        # List all tokenrouter models
        log(f"\n[Querying] Available TokenRouter models...")
        get_tokenrouter_models()
    
    log("="*70)

if __name__ == "__main__":
    main()
