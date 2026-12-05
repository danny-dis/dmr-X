#!/usr/bin/env python3
"""Find and configure best working Kimi model."""

import json
import requests
from datetime import datetime
from collections import Counter

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_kimi_models():
    """Get all Kimi-related models."""
    resp = requests.get(f"{GATEWAY_URL}/v1/models", timeout=10)
    data = resp.json()
    models = data.get("data", [])
    
    # Filter for kimi/moonshot
    kimi_models = []
    for m in models:
        mid = m.get('id', '').lower()
        if 'kimi' in mid or 'moonshot' in mid:
            kimi_models.append(m)
    
    return kimi_models

def test_model(model_id, num_tests=5):
    """Test a model and track which one actually responds."""
    actual_models = []
    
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
                actual_models.append(actual)
                
                if i < 2:  # Show first 2 results
                    log(f"    Req {i+1}: requested={model_id}, got={actual}, fallback={fallback.get('reason', 'none')}")
            else:
                log(f"    Req {i+1}: HTTP {resp.status_code}")
                
        except Exception as e:
            log(f"    Req {i+1}: Error - {str(e)[:30]}")
    
    # Count what actually got used
    counts = Counter(actual_models)
    return counts

def main():
    log("="*70)
    log("KIMI MODEL TESTING")
    log("="*70)
    
    # Get Kimi models
    kimi_models = get_kimi_models()
    log(f"\nFound {len(kimi_models)} Kimi/Moonshot models:")
    
    for m in kimi_models[:10]:
        log(f"  - {m['id']} (owned by {m.get('owned_by', 'unknown')})")
    
    # Test each one
    log(f"\n[Testing] Which Kimi models actually work?")
    
    best_model = None
    best_score = 0
    
    for model in kimi_models[:8]:  # Test top 8
        model_id = model['id']
        log(f"\n--- Testing: {model_id} ---")
        
        counts = test_model(model_id, num_tests=5)
        
        # Check if this model actually returned Kimi
        kimi_count = sum(v for k, v in counts.items() if 'kimi' in k.lower() or 'moonshot' in k.lower())
        direct_count = counts.get(model_id, 0)
        
        log(f"  Results:")
        for m, c in counts.most_common():
            marker = " ← DIRECT" if m == model_id else ""
            log(f"    {m}: {c} times{marker}")
        
        # Score: prefer models that actually return the requested model
        score = direct_count + (kimi_count * 0.5)  # Partial credit for any kimi
        
        if score > best_score:
            best_score = score
            best_model = model_id
        
        log(f"  Score: {score:.1f}" + (" ← BEST" if score == best_score else ""))
    
    log(f"\n" + "="*70)
    log(f"RECOMMENDATION")
    log(f"="*70)
    
    if best_model:
        log(f"\nBest working model: {best_model}")
        log(f"Score: {best_score:.1f}")
        log(f"\nUsage:")
        log(f"  curl -X POST http://127.0.0.1:47113/v1/chat/completions \\")
        log(f"    -H 'Content-Type: application/json' \\")
        log(f"    -d '{{\"model\":\"{best_model}\",...}}'")
        
        # Update env
        env_path = Path.home() / "Documents" / "projects" / "DMR-X" / ".env"
        content = env_path.read_text()
        
        pref_line = f"DMRX_DEFAULT_MODEL={best_model}"
        if pref_line not in content:
            lines = content.split('\n')
            new_lines = []
            for line in lines:
                new_lines.append(line)
                if line.startswith('DMRX_PROVIDER_ALLOWLIST='):
                    new_lines.append(pref_line)
            env_path.write_text('\n'.join(new_lines))
            log(f"\n✓ Updated .env with preferred model")
    else:
        log(f"No suitable Kimi model found")
    
    log(f"\nNOTE: Router may still choose other models based on health/speed.")
    log(f"      Use exact model ID in requests for guaranteed routing.")
    log("="*70)

if __name__ == "__main__":
    from pathlib import Path
    main()
