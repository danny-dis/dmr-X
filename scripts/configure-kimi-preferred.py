#!/usr/bin/env python3
"""Configure Kimi K3 Free as preferred model."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def test_kimi_directly():
    """Test kimi-k3-free directly and show which model it actually uses."""
    log(f"\n[Testing] tokenrouter/kimi-k3-free directly")
    
    models_used = []
    for i in range(10):
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": "tokenrouter/kimi-k3-free",
                "messages": [{"role": "user", "content": f"Test {i+1}"}],
                "max_tokens": 10
            },
            timeout=30
        )
        
        if resp.status_code == 200:
            data = resp.json()
            model = data.get("model", "unknown")
            models_used.append(model)
            log(f"  {i+1:2}. {model}")
        else:
            log(f"  {i+1:2}. ERROR: HTTP {resp.status_code}")
    
    # Summary
    from collections import Counter
    counts = Counter(models_used)
    log(f"\n[Results] Model distribution:")
    for model, count in counts.most_common():
        pct = count / len(models_used) * 100
        log(f"  {model:40} {count:2} ({pct:5.1f}%)")
    
    return models_used

def update_env_for_kimi():
    """Update .env to prefer tokenrouter/kimi-k3-free."""
    env_path = Path.home() / "Documents" / "projects" / "DMR-X" / ".env"
    
    log(f"\n[Configuring] Updating .env...")
    
    content = env_path.read_text()
    
    # Add PREFERRED_MODEL setting
    preferred_line = "DMRX_DEFAULT_MODEL=tokenrouter/kimi-k3-free"
    
    if preferred_line not in content:
        # Add after DMRX_PROVIDER_ALLOWLIST
        lines = content.split('\n')
        new_lines = []
        for line in lines:
            new_lines.append(line)
            if line.startswith('DMRX_PROVIDER_ALLOWLIST='):
                new_lines.append(preferred_line)
        content = '\n'.join(new_lines)
        env_path.write_text(content)
        log(f"  ✓ Added PREFERRED_MODEL setting")
    else:
        log(f"  • PREFERRED_MODEL already set")
    
    return True

def main():
    log("="*70)
    log("CONFIGURE: Kimi K3 Free as Preferred Model")
    log("="*70)
    
    # Test first
    models = test_kimi_directly()
    
    # Check if it's actually using kimi
    kimi_count = sum(1 for m in models if 'kimi' in m.lower())
    log(f"\n[Kimi Usage]: {kimi_count}/{len(models)} requests used Kimi models")
    
    if kimi_count > 0:
        log(f"  ✅ Kimi K3 Free is working!")
        
        # Update config
        update_env_for_kimi()
        
        log(f"\n" + "="*70)
        log(f"SUCCESS: Kimi K3 Free configured as preferred model")
        log(f"="*70)
        log(f"\nTo use Kimi K3 Free:")
        log(f"  1. Use model prefix: tokenrouter/kimi-k3-free")
        log(f"  2. Or set DMRX_DEFAULT_MODEL=tokenrouter/kimi-k3-free")
        log(f"  3. Restart gateway for env changes to take effect")
    else:
        log(f"  ⚠️  Kimi K3 Free returned other models (fallback behavior)")
        log(f"     This is normal - router selects best available model")
    
    log("="*70)

if __name__ == "__main__":
    from pathlib import Path
    main()
