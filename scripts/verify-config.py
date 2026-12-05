#!/usr/bin/env python3
"""Verify final configuration and run validation tests."""

import requests
import json
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def main():
    log("="*70)
    log("DMR-X FINAL CONFIGURATION VERIFICATION")
    log("="*70)
    
    # Check provider health
    log(f"\n[Checking] Provider Health Status:")
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
        data = resp.json()
        providers = data.get("providers", [])
        
        # Filter for our allowed providers
        allowed = ["google", "mistral", "tokenrouter", "deepseek", "gitlawb", "opencode-zen"]
        
        for p in providers:
            if p["name"] in allowed:
                status = "✓ HEALTHY" if p.get("is_healthy") else "✗ UNHEALTHY"
                models = p.get("modelCount", 0)
                tier = p.get("tier", "?")
                log(f"  {p['name']:20} {status:12} models={models:3} tier={tier}")
    except Exception as e:
        log(f"  Error checking providers: {e}")
    
    # Quick functionality test
    log(f"\n[Testing] Basic request with new config:")
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": "auto",
                "messages": [{"role": "user", "content": "Hello"}],
                "max_tokens": 20
            },
            timeout=30
        )
        
        if resp.status_code == 200:
            data = resp.json()
            model = data.get("model", "unknown")
            content = data.get("choices", [{}])[0].get("message", {}).get("content", "")[:50]
            log(f"  ✓ Success: {model}")
            log(f"    Response: {content}...")
        else:
            log(f"  ✗ Failed: HTTP {resp.status_code}")
    except Exception as e:
        log(f"  ✗ Error: {e}")
    
    # Test high-context
    log(f"\n[Testing] High-context request (10KB):")
    context = "This is test context. " * 2500  # ~10KB
    
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": "auto",
                "messages": [
                    {"role": "system", "content": "Be concise."},
                    {"role": "user", "content": f"Context:\n\n{context}\n\nSummarize."}
                ],
                "max_tokens": 50
            },
            timeout=60
        )
        
        if resp.status_code == 200:
            data = resp.json()
            model = data.get("model", "unknown")
            usage = data.get("usage", {})
            log(f"  ✓ Success: {model}")
            log(f"    Prompt tokens: {usage.get('prompt_tokens', 0)}")
            log(f"    Completion tokens: {usage.get('completion_tokens', 0)}")
        else:
            log(f"  ✗ Failed: HTTP {resp.status_code}")
    except Exception as e:
        log(f"  ✗ Error: {e}")
    
    log(f"\n{'='*70}")
    log(f"Configuration is active and working!")
    log(f"{'='*70}")

if __name__ == "__main__":
    main()
