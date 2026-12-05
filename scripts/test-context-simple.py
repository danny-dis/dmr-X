#!/usr/bin/env python3
"""High-context input tests for DMR-X gateway - simplified."""

import json
import requests
import time
import statistics
from datetime import datetime
from collections import Counter

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def generate_context(length_kb=1):
    """Generate context text of approximately length_kb kilobytes."""
    chars_needed = length_kb * 1024
    filler = "This is test context for evaluation purposes. " * (chars_needed // 40 + 1)
    return filler[:chars_needed]

def test_request(model, context_kb, max_tokens=50):
    """Test a single request."""
    context = generate_context(context_kb)
    
    start = time.time()
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": model,
                "messages": [
                    {"role": "system", "content": "Be concise."},
                    {"role": "user", "content": f"Context ({context_kb}KB):\n\n{context}\n\nSummarize key points."}
                ],
                "max_tokens": max_tokens,
                "temperature": 0.7
            },
            timeout=120
        )
        
        elapsed = time.time() - start
        
        if resp.status_code == 200:
            data = resp.json()
            usage = data.get("usage", {})
            fallback = data.get("dmrx_fallback", {})
            
            return {
                "success": True,
                "model": data.get("model", "unknown"),
                "elapsed_ms": int(elapsed * 1000),
                "prompt_tokens": usage.get("prompt_tokens", 0),
                "completion_tokens": usage.get("completion_tokens", 0),
                "fallback_reason": fallback.get("reason", "none") if fallback else "none"
            }
        else:
            return {"success": False, "error": f"HTTP {resp.status_code}", "elapsed_ms": int(elapsed * 1000)}
            
    except Exception as e:
        elapsed = time.time() - start
        return {"success": False, "error": str(e)[:60], "elapsed_ms": int(elapsed * 1000)}

def main():
    log("="*70)
    log("DMR-X HIGH-CONTEXT TESTS")
    log("="*70)
    
    # Test 1: Context size scaling with auto-routing
    log(f"\n{'='*70}")
    log("TEST 1: Context Size Scaling (auto model)")
    log(f"{'='*70}")
    
    results = []
    for kb in [1, 2, 5, 10, 20]:
        result = test_request("auto", kb, max_tokens=50)
        results.append(result)
        
        status = "✓" if result["success"] else "✗"
        model = result.get("model", "ERROR")
        time_ms = result.get("elapsed_ms", 0)
        tokens = result.get("prompt_tokens", 0)
        fallback = result.get("fallback_reason", "none")
        
        log(f"\n  {status} {kb:2d}KB context:")
        log(f"      Model:     {model}")
        log(f"      Time:      {time_ms:>6}ms")
        log(f"      Tokens:    {tokens:>5}")
        log(f"      Fallback:  {fallback}")
    
    # Test 2: Specific model performance with 10KB context
    log(f"\n{'='*70}")
    log("TEST 2: Model Performance (10KB context, 3 requests each)")
    log(f"{'='*70}")
    
    models = [
        ("auto", "Auto routing"),
        ("mistral/mistral-medium-3.5", "Mistral Medium"),
        ("google/gemini-2.0-flash", "Google Gemini"),
        ("meta/llama-3.3-70b-instruct", "Meta Llama"),
    ]
    
    all_results = []
    for model_id, label in models:
        log(f"\n--- {label} ({model_id}) ---")
        model_results = []
        
        for i in range(3):
            result = test_request(model_id, 10, max_tokens=50)
            model_results.append(result)
            all_results.append({**result, "requested": model_id})
            
            status = "✓" if result["success"] else "✗"
            actual = result.get("model", "ERROR")
            time_ms = result.get("elapsed_ms", 0)
            tokens = result.get("prompt_tokens", 0)
            
            log(f"  {status} Req{i+1}: {actual:40} | {time_ms:>5}ms | {tokens:>5} tokens")
        
        success = sum(1 for r in model_results if r["success"])
        times = [r["elapsed_ms"] for r in model_results if r["success"]]
        avg = statistics.mean(times) if times else 0
        log(f"  Result: {success}/3 success, avg {avg:.0f}ms")
    
    # Summary
    log(f"\n{'='*70}")
    log("SUMMARY")
    log(f"{'='*70}")
    
    total = len(all_results)
    success = sum(1 for r in all_results if r["success"])
    log(f"\nOverall: {success}/{total} successful ({success/total*100:.1f}%)")
    
    # Model distribution
    successful = [r for r in all_results if r["success"]]
    if successful:
        model_counts = Counter([r["model"] for r in successful])
        log(f"\nModels Used:")
        for model, count in model_counts.most_common():
            pct = count / len(successful) * 100
            log(f"  {model:45} {count:2} ({pct:5.1f}%)")
        
        # Timing stats
        times = [r["elapsed_ms"] for r in successful]
        log(f"\nTiming:")
        log(f"  Min:  {min(times):>6}ms")
        log(f"  Max:  {max(times):>6}ms")
        log(f"  Avg:  {statistics.mean(times):>6.0f}ms")
        log(f"  Median: {statistics.median(times):>5.0f}ms")
    
    # Fallback analysis
    fallbacks = [r for r in successful if r.get("fallback_reason") != "none"]
    if fallbacks:
        log(f"\nFallback Events: {len(fallbacks)}/{len(successful)}")
        fb_counts = Counter([r["fallback_reason"] for r in fallbacks])
        for reason, count in fb_counts.most_common():
            log(f"  {reason}: {count}")
    
    log(f"\n{'='*70}")

if __name__ == "__main__":
    main()
