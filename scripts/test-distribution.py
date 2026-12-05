#!/usr/bin/env python3
"""Test request distribution across providers/models."""

import json
import requests
import time
import threading
from datetime import datetime
from collections import Counter

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def make_request(req_id):
    """Make a single request and return result."""
    try:
        start = time.time()
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": "auto",
                "messages": [{"role": "user", "content": f"Request {req_id}"}],
                "max_tokens": 10
            },
            timeout=30
        )
        elapsed = time.time() - start
        
        if resp.status_code == 200:
            data = resp.json()
            model = data.get("model", "unknown")
            fallback = data.get("dmrx_fallback", {})
            return {
                "id": req_id,
                "success": True,
                "model": model,
                "elapsed": elapsed,
                "fallback": fallback.get("reason", "none") if fallback else "none"
            }
        else:
            return {"id": req_id, "success": False, "error": resp.status_code}
    except Exception as e:
        return {"id": req_id, "success": False, "error": str(e)}

def test_concurrent(num_requests=20, concurrency=5):
    """Send requests concurrently and track distribution."""
    log(f"\n{'='*70}")
    log(f"CONCURRENT REQUEST TEST")
    log(f"Total: {num_requests} requests, Concurrency: {concurrency}")
    log(f"{'='*70}")
    
    results = []
    threads = []
    
    def worker(request_ids):
        for req_id in request_ids:
            result = make_request(req_id)
            results.append(result)
    
    # Create batches
    batch_size = num_requests // concurrency
    batches = []
    for i in range(concurrency):
        start = i * batch_size
        end = start + batch_size if i < concurrency - 1 else num_requests
        batches.append(list(range(start, end)))
    
    # Launch threads
    start_time = time.time()
    for i, batch in enumerate(batches):
        t = threading.Thread(target=worker, args=(batch,))
        threads.append(t)
        t.start()
    
    # Wait for completion
    for t in threads:
        t.join()
    
    total_time = time.time() - start_time
    
    # Analyze distribution
    models = Counter(r.get("model") for r in results if r.get("success"))
    fallback_reasons = Counter(r.get("fallback") for r in results if r.get("success"))
    
    log(f"\n[Results] Total time: {total_time:.2f}s")
    log(f"[Results] Successful: {len([r for r in results if r.get('success')])}/{len(results)}")
    
    log(f"\n[Model Distribution]:")
    for model, count in models.most_common():
        pct = count / len(results) * 100
        bar = "█" * int(pct / 5)
        log(f"  {model:40} {count:3} ({pct:5.1f}%) {bar}")
    
    log(f"\n[Fallback Reasons]:")
    for reason, count in fallback_reasons.most_common():
        pct = count / len([r for r in results if r.get('success')]) * 100
        log(f"  {reason:20} {count:3} ({pct:5.1f}%)")
    
    avg_time = sum(r.get("elapsed", 0) for r in results if r.get("success")) / len([r for r in results if r.get("success")])
    log(f"\n[Average Response Time]: {avg_time:.2f}s")
    
    # Check if requests are distributed
    unique_models = len(models)
    log(f"\n[Analysis]: {unique_models} unique models used across {num_requests} requests")
    
    if unique_models > 1:
        log(f"  ✓ Requests ARE distributed across multiple models")
        log(f"  ✓ Load balancing is working")
    else:
        log(f"  ✗ All requests went to same model (no distribution)")
    
    log(f"{'='*70}\n")

def test_rapid_fire(num_requests=30):
    """Send requests rapidly to see distribution pattern."""
    log(f"\n{'='*70}")
    log(f"RAPID FIRE TEST ({num_requests} sequential requests)")
    log(f"{'='*70}")
    
    results = []
    for i in range(num_requests):
        result = make_request(i)
        results.append(result)
        
        if (i + 1) % 10 == 0:
            log(f"  ... {i+1}/{num_requests}")
    
    models = Counter(r.get("model") for r in results if r.get("success"))
    
    log(f"\n[Model Distribution]:")
    for model, count in models.most_common():
        pct = count / num_requests * 100
        bar = "█" * int(pct / 5)
        log(f"  {model:40} {count:3} ({pct:5.1f}%) {bar}")
    
    log(f"{'='*70}\n")

def main():
    log("="*70)
    log("DMR-X REQUEST DISTRIBUTION ANALYSIS")
    log(f"Time: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log("="*70)
    
    # Test 1: Concurrent requests
    test_concurrent(num_requests=20, concurrency=5)
    
    # Test 2: Rapid sequential
    test_rapid_fire(num_requests=30)
    
    log("="*70)
    log("SUMMARY")
    log("="*70)
    log("""
DMR-X uses a multi-strategy routing approach:

1. PRIMARY ROUTING: Tries best provider first based on:
   - Provider priority (set via Admin API)
   - Quality target (cheap/balanced/premium)
   - Provider health status

2. FALLBACK CHAIN: If primary fails:
   - Rate limited → Try next provider
   - Auth error → Skip provider, try next
   - Model not found → Try different model
   - Timeout → Try next provider

3. LOAD BALANCING: When DMRX_FREE_TIER_STRATEGY=load_balance:
   - Distributes requests across available free providers
   - Each provider gets roughly equal share
   - Prevents any single provider from being overwhelmed

4. CONCURRENT HANDLING:
   - Each request is independent
   - Multiple requests can hit DIFFERENT providers simultaneously
   - No request queue blocking others
   - Timeout per request (not global)

This explains why you see multiple models in responses:
- Request 1: Tries Mistral → rate limited → Falls back to Google
- Request 2: Tries Google directly → Success
- Request 3: Tries Mistral again → Success (if limit reset)
- etc.
""")
    log("="*70)

if __name__ == "__main__":
    main()
