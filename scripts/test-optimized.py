#!/usr/bin/env python3
"""Re-test high-context with optimized config."""

import requests
import time
import statistics
from datetime import datetime
from collections import Counter

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def generate_context(length_kb=1):
    chars_needed = length_kb * 1024
    filler = "Test context for evaluation purposes. " * (chars_needed // 40 + 1)
    return filler[:chars_needed]

def test_request(model, context_kb, max_tokens=50):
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
                "max_tokens": max_tokens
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
                "fallback_reason": fallback.get("reason", "none") if fallback else "none"
            }
        else:
            return {"success": False, "error": f"HTTP {resp.status_code}", "elapsed_ms": int(elapsed * 1000)}
    except Exception as e:
        elapsed = time.time() - start
        return {"success": False, "error": str(e)[:60], "elapsed_ms": int(elapsed * 1000)}

def main():
    log("="*70)
    log("DMR-X HIGH-CONTEXT TESTS (OPTIMIZED CONFIG)")
    log("="*70)
    log(f"\nConfig: fail_fast strategy, 6 providers (google,mistral,tokenrouter,deepseek,gitlawb,opencode-zen)")
    
    # Test 1: Context scaling
    log(f"\n{'='*70}")
    log("TEST 1: Context Size Scaling")
    log(f"{'='*70}")
    
    results = []
    for kb in [1, 5, 10, 20, 30]:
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
    
    # Test 2: Concurrent load
    log(f"\n{'='*70}")
    log("TEST 2: Concurrent Load (10 requests, 10KB each)")
    log(f"{'='*70}")
    
    import threading
    concurrent_results = []
    lock = threading.Lock()
    
    def make_req(i):
        r = test_request("auto", 10, max_tokens=50)
        with lock:
            concurrent_results.append(r)
    
    start = time.time()
    threads = [threading.Thread(target=make_req, args=(i,)) for i in range(10)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=180)
    total_time = time.time() - start
    
    success = sum(1 for r in concurrent_results if r["success"])
    times = [r["elapsed_ms"] for r in concurrent_results if r["success"]]
    log(f"\n  Result: {success}/10 successful in {total_time:.1f}s")
    if times:
        log(f"  Avg response time: {statistics.mean(times):.0f}ms")
        log(f"  Min: {min(times)}ms, Max: {max(times)}ms")
    
    # Summary
    all_results = results + [r for r in concurrent_results if r.get("success")]
    log(f"\n{'='*70}")
    log("SUMMARY")
    log(f"{'='*70}")
    
    total = len(all_results)
    success = sum(1 for r in all_results if r["success"])
    log(f"\nTotal: {success}/{total} successful ({success/max(total,1)*100:.1f}%)")
    
    if all_results:
        model_counts = Counter([r["model"] for r in all_results if r["success"]])
        log(f"\nModels Used:")
        for model, count in model_counts.most_common():
            pct = count / len([r for r in all_results if r["success"]]) * 100
            log(f"  {model:45} {count:2} ({pct:5.1f}%)")
    
    log(f"\n{'='*70}")

if __name__ == "__main__":
    main()
