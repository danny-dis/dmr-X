#!/usr/bin/env python3
"""Find working Kimi model and configure it."""

import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_kimi_models():
    """Get all Kimi models from gateway."""
    resp = requests.get(f"{GATEWAY_URL}/v1/models", timeout=10)
    data = resp.json()
    models = data.get("data", [])
    
    kimi_models = []
    for m in models:
        mid = m.get('id', '').lower()
        if 'kimi' in mid or 'moonshot' in mid:
            kimi_models.append(m)
    
    return kimi_models

def test_model(model_id, num_tests=3):
    """Test if a model works."""
    results = []
    for i in range(num_tests):
        try:
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={
                    "model": model_id,
                    "messages": [{"role": "user", "content": f"Test {i+1}"}],
                    "max_tokens": 10
                },
                timeout=30
            )
            
            if resp.status_code == 200:
                data = resp.json()
                actual = data.get("model", "unknown")
                fallback = data.get("dmrx_fallback", {})
                results.append({
                    "success": True,
                    "actual_model": actual,
                    "fallback_reason": fallback.get("reason", "none") if fallback else "none"
                })
                if i < 2:
                    log(f"    Req {i+1}: requested={model_id}, got={actual}, fallback={fallback.get('reason', 'none')}")
            else:
                results.append({"success": False, "error": resp.status_code})
                log(f"    Req {i+1}: HTTP {resp.status_code}")
                
        except Exception as e:
            results.append({"success": False, "error": str(e)[:40]})
            log(f"    Req {i+1}: Error - {str(e)[:40]}")
    
    success_rate = sum(1 for r in results if r.get("success")) / len(results) * 100
    # Check how many returned the requested model vs fallback
    direct_count = sum(1 for r in results if r.get("actual_model") == model_id or model_id.split('/')[-1] in r.get("actual_model", ""))
    
    return success_rate == 100, direct_count > 0, results

def main():
    log("="*70)
    log("KIMI MODEL CONFIGURATION TEST")
    log("="*70)
    
    # Get all Kimi models
    kimi_models = get_kimi_models()
    log(f"\nFound {len(kimi_models)} Kimi/Moonshot models:")
    
    for i, m in enumerate(kimi_models[:10]):
        log(f"  {i+1}. {m['id']} (owned by {m.get('owned_by', 'unknown')})")
    
    # Test each one
    log(f"\n[Testing] Which ones actually work?")
    
    working_models = []
    for model in kimi_models[:8]:  # Test top 8
        model_id = model['id']
        log(f"\n--- Testing: {model_id} ---")
        
        success, uses_directly, results = test_model(model_id, num_tests=3)
        
        if success:
            # Count what models were actually used
            from collections import Counter
            actual_models = [r['actual_model'] for r in results]
            counts = Counter(actual_models)
            
            log(f"  Results: {dict(counts)}")
            
            # Prefer models that actually return Kimi
            has_kimi = any('kimi' in m.lower() or 'moonshot' in m.lower() for m in counts.keys())
            
            if has_kimi or success:
                working_models.append({
                    'id': model_id,
                    'success': success,
                    'has_kimi': has_kimi,
                    'results': counts
                })
                log(f"  ✅ WORKING (Kimi: {has_kimi})")
            else:
                log(f"  ⚠️  Works but returns other models (fallback)")
        else:
            log(f"  ✗ FAILED")
    
    # Summary
    log(f"\n" + "="*70)
    log(f"SUMMARY")
    log(f"="*70)
    
    if working_models:
        # Prefer ones that actually use Kimi
        kimi_workings = [w for w in working_models if w['has_kimi']]
        
        if kimi_workings:
            best = kimi_workings[0]
            log(f"\n✅ BEST: {best['id']}")
            log(f"   Returns Kimi models directly")
            log(f"\nTo use:")
            log(f"   model: \"{best['id']}\"")
        else:
            best = working_models[0]
            log(f"\n⚠️  All working models fall back to other providers")
            log(f"   Best option: {best['id']}")
            log(f"   Actually returns: {dict(best['results'])}")
    else:
        log(f"\n❌ No Kimi models working")
        log(f"   Router is preferring other providers (Google, Mistral, etc.)")
    
    log(f"\nNOTE: DMR-X router auto-selects best provider based on health/speed.")
    log(f"      If Kimi models aren't being selected, it may be due to:")
    log(f"      - Rate limits on Moonshot/Kimi providers")
    log(f"      - Health issues with Kimi endpoints")
    log(f"      - Router preferring faster alternatives")
    log(f"="*70)

if __name__ == "__main__":
    main()
