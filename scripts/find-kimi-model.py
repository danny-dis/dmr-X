#!/usr/bin/env python3
"""Find and configure best Kimi model available."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_available_models():
    """Get all available models from gateway."""
    log(f"\n[Querying] Available models...")
    
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/models", timeout=10)
        if resp.status_code == 200:
            data = resp.json()
            models = data.get("data", [])
            
            # Find Kimi models
            kimi_models = [m for m in models if 'kimi' in m.get('id', '').lower() or 'moonshot' in m.get('id', '').lower()]
            
            log(f"  Total models: {len(models)}")
            log(f"  Kimi/Moonshot models: {len(kimi_models)}")
            
            return kimi_models
        else:
            log(f"  Error: HTTP {resp.status_code}")
            return []
    except Exception as e:
        log(f"  Error: {e}")
        return []

def test_model(model_id, num_tests=3):
    """Test a specific model."""
    log(f"\n[Testing] {model_id}")
    
    results = []
    for i in range(num_tests):
        try:
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={
                    "model": model_id,
                    "messages": [{"role": "user", "content": f"Test {i+1}"}],
                    "max_tokens": 20
                },
                timeout=30
            )
            
            if resp.status_code == 200:
                data = resp.json()
                actual_model = data.get("model", "unknown")
                fallback = data.get("dmrx_fallback", {})
                results.append({
                    "success": True,
                    "actual_model": actual_model,
                    "fallback": fallback.get("reason", "none") if fallback else "none"
                })
                log(f"  ✓ Test {i+1}: {actual_model} (fallback: {fallback.get('reason', 'none')})")
            else:
                results.append({"success": False, "error": resp.status_code})
                log(f"  ✗ Test {i+1}: HTTP {resp.status_code}")
                
        except Exception as e:
            results.append({"success": False, "error": str(e)[:50]})
            log(f"  ✗ Test {i+1}: {str(e)[:50]}")
    
    success_count = sum(1 for r in results if r.get("success"))
    log(f"  Result: {success_count}/{num_tests} successful")
    
    return success_count == num_tests, results

def main():
    log("="*70)
    log("KIMI MODEL DISCOVERY & CONFIGURATION")
    log("="*70)
    
    # Get available Kimi models
    kimi_models = get_available_models()
    
    if not kimi_models:
        log("\n  No Kimi models found in gateway catalog")
        log("  Available models might use different naming")
        
        # Try common patterns
        patterns = [
            "moonshotai/kimi-k2",
            "moonshot/kimi-k2",
            "kimi-k2",
            "openrouter-free/moonshotai/kimi-k2",
        ]
        
        log(f"\n[Trying] Common Kimi patterns:")
        for pattern in patterns:
            success, _ = test_model(pattern, num_tests=1)
            if success:
                log(f"  ✅ Found working: {pattern}")
                return
    
    # Test each Kimi model
    log(f"\n[Testing] All available Kimi models:")
    working_model = None
    
    for model in kimi_models[:5]:  # Test top 5
        model_id = model.get('id')
        name = model.get('meta', {}).get('display_name', model_id)
        log(f"\n  Testing: {name}")
        log(f"    ID: {model_id}")
        
        success, results = test_model(model_id, num_tests=3)
        
        if success:
            working_model = model_id
            log(f"  ✅ WORKING: {model_id}")
            break
        else:
            log(f"  ✗ FAILED: {model_id}")
    
    # Summary
    log(f"\n" + "="*70)
    if working_model:
        log(f"SUCCESS: {working_model}")
        log(f"\nTo use this model:")
        log(f"  curl -X POST ... -d '{{\"model\":\"{working_model}\",...}}'")
    else:
        log(f"No working Kimi model found")
        log(f"Available Kimi models in catalog: {len(kimi_models)}")
        log(f"Try using model names exactly as shown in /v1/models")
    log("="*70)

if __name__ == "__main__":
    main()
