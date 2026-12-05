#!/usr/bin/env python3
"""Concurrent high-context stress test for DMR-X."""

import requests
import time
import threading
import statistics
from datetime import datetime
from collections import Counter

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def generate_context(length_kb=1):
    """Generate context text."""
    chars_needed = length_kb * 1024
    filler = "Context test sentence for evaluation purposes. " * (chars_needed // 45 + 1)
    return filler[:chars_needed]

def make_request(req_id, model, context_kb, results, lock):
    """Make a single request and store result."""
    context = generate_context(context_kb)
    
    start = time.time()
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": model,
                "messages": [
                    {"role": "system", "content": "Be concise."},
                    {"role": "user", "content": f"Read this ({context_kb}KB):\n\n{context}\n\nSummarize."}
                ],
                "max_tokens": 50,
                "temperature": 0.7
            },
            timeout=120
        )
        
        elapsed = time.time() - start
        
        if resp.status_code == 200:
            data = resp.json()
            usage = data.get("usage", {})
            fallback = data.get("dmrx_fallback", {})
            
            result = {
                "id": req_id,
                "success": True,
                "model": data.get("model", "unknown"),
                "elapsed_ms": int(elapsed * 1000),
                "prompt_tokens": usage.get("prompt_tokens", 0),
                "fallback_reason": fallback.get("reason", "none") if fallback else "none"
            }
        else:
            result = {"id": req_id, "success": False, "error": f"HTTP {resp.status_code}", "elapsed_ms": int(elapsed * 1000)}
            
    except Exception as e:
        elapsed = time.time() - start
        result = {"id": req_id, "success": False, "error": str(e)[:60], "elapsed_ms": int(elapsed * 1000)}
    
    with lock:
        results.append(result)

def stress_test(num_requests=10, context_kb=10, model="auto"):
    """Run concurrent stress test."""
    log(f"\n{'='*70}")
    log(f"STRESS TEST: {num_requests} concurrent requests, {context_kb}KB context each")
    log(f"Model: {model}")
    log(f"{'='*70}")
    
    results = []
    lock = threading.Lock()
    threads = []
    
    start_time = time.time()
    
    # Launch all requests concurrently
    for i in range(num_requests):
        t = threading.Thread(target=make_request, args=(i, model, context_kb, results, lock))
        threads.append(t)
        t.start()
        
        # Small delay to stagger slightly
        time.sleep(0.1)
    
    # Wait for all to complete
    for t in threads:
        t.join(timeout=180)
    
    total_time = time.time() - start_time
    
    return results, total_time

def main():
    log("="*70)
    log("DMR-X CONCURRENT STRESS TEST")
    log("="*70)
    
    # Test 1: 5 concurrent requests with 10KB context
    results_5, time_5 = stress_test(num_requests=5, context_kb=10, model="auto")
    
    success_5 = sum(1 for r in results_5 if r["success"])
    times_5 = [r["elapsed_ms"] for r in results_5 if r["success"]]
    log(f"\nResult: {success_5}/5 successful in {time_5:.1f}s")
    if times_5:
        log(f"Avg response time: {statistics.mean(times_5):.0f}ms")
    
    # Test 2: 10 concurrent requests with 10KB context
    results_10, time_10 = stress_test(num_requests=10, context_kb=10, model="auto")
    
    success_10 = sum(1 for r in results_10 if r["success"])
    times_10 = [r["elapsed_ms"] for r in results_10 if r["success"]]
    log(f"\nResult: {success_10}/10 successful in {time_10:.1f}s")
    if times_10:
        log(f"Avg response time: {statistics.mean(times_10):.0f}ms")
    
    # Test 3: Large context (25KB) with 5 requests
    results_large, time_large = stress_test(num_requests=5, context_kb=25, model="auto")
    
    success_large = sum(1 for r in results_large if r["success"])
    times_large = [r["elapsed_ms"] for r in results_large if r["success"]]
    log(f"\nResult: {success_large}/5 successful with 25KB context in {time_large:.1f}s")
    if times_large:
        log(f"Avg response time: {statistics.mean(times_large):.0f}ms")
    
    # Combined summary
    all_results = results_5 + results_10 + results_large
    total = len(all_results)
    success = sum(1 for r in all_results if r["success"])
    
    log(f"\n{'='*70}")
    log("OVERALL SUMMARY")
    log(f"{'='*70}")
    log(f"\nTotal requests: {total}")
    log(f"Successful: {success} ({success/total*100:.1f}%)")
    log(f"Failed: {total-success}")
    
    # Model distribution
    successful = [r for r in all_results if r["success"]]
    if successful:
        model_counts = Counter([r["model"] for r in successful])
        log(f"\nModels Used:")
        for model, count in model_counts.most_common():
            pct = count / len(successful) * 100
            log(f"  {model:45} {count:2} ({pct:5.1f}%)")
        
        # Fallback analysis
        fallbacks = [r for r in successful if r.get("fallback_reason") != "none"]
        if fallbacks:
            log(f"\nFallback Events: {len(fallbacks)}/{len(successful)}")
            fb_counts = Counter([r["fallback_reason"] for r in fallbacks])
            for reason, count in fb_counts.most_common():
                log(f"  {reason}: {count}")
        
        # Timing
        all_times = [r["elapsed_ms"] for r in successful]
        log(f"\nResponse Times:")
        log(f"  Min:  {min(all_times):>6}ms")
        log(f"  Max:  {max(all_times):>6}ms")
        log(f"  Avg:  {statistics.mean(all_times):>6.0f}ms")
        log(f"  Med:  {statistics.median(all_times):>5.0f}ms")
        
        # Throughput
        total_tokens = sum(r.get("prompt_tokens", 0) for r in successful)
        log(f"\nThroughput:")
        log(f"  Total prompt tokens: {total_tokens:,}")
        log(f"  Tokens/sec: {total_tokens/(time_5+time_10+time_large):.0f}")
    
    log(f"\n{'='*70}")

if __name__ == "__main__":
    main()
