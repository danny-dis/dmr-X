#!/usr/bin/env python3
"""High-context input tests for DMR-X gateway."""

import json
import requests
import time
import statistics
from datetime import datetime
from collections import Counter

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def generate_context(length_kb=1):
    """Generate a context of approximately length_kb kilobytes."""
    # Each "token" is roughly 4 characters, so ~250 chars per KB
    chars_needed = length_kb * 1024
    filler = "This is a test sentence for context evaluation. " * (chars_needed // 50 + 1)
    return filler[:chars_needed]

def test_single_request(model, context_kb, max_tokens=100):
    """Test a single request with given context size."""
    context = generate_context(context_kb)
    
    start = time.time()
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={
                "model": model,
                "messages": [
                    {"role": "system", "content": "You are a helpful assistant. Always be concise."},
                    {"role": "user", "content": f"Here is some context ({context_kb}KB):\n\n{context}\n\nNow summarize the key points in 2-3 sentences."}
                ],
                "max_tokens": max_tokens,
                "temperature": 0.7
            },
            timeout=120
        )
        
        elapsed = time.time() - start
        
        if resp.status_code == 200:
            data = resp.json()
            actual_model = data.get("model", "unknown")
            fallback = data.get("dmrx_fallback", {})
            usage = data.get("usage", {})
            
            prompt_tokens = usage.get("prompt_tokens", 0)
            completion_tokens = usage.get("completion_tokens", 0)
            
            return {
                "success": True,
                "model": actual_model,
                "elapsed_ms": round(elapsed * 1000),
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "fallback_reason": fallback.get("reason", "none") if fallback else "none",
                "from_provider_id": data.get("fromProviderId", "unknown")
            }
        else:
            return {
                "success": False,
                "error": f"HTTP {resp.status_code}",
                "elapsed_ms": round(elapsed * 1000)
            }
            
    except requests.exceptions.Timeout:
        elapsed = time.time() - start
        return {"success": False, "error": "timeout", "elapsed_ms": int(elapsed * 1000)}
    except Exception as e:
        elapsed = time.time() - start
        return {"success": False, "error": str(e)[:50], "elapsed_ms": int(elapsed * 1000)}

def test_concurrent_models(models, context_kb, num_requests=5):
    """Test multiple models concurrently with same context."""
    log(f"\n{'='*70}")
    log(f"CONCURRENT TEST: {context_kb}KB context, {num_requests} requests each")
    log(f"Models: {', '.join(models)}")
    log(f"{'='*70}")
    
    all_results = []
    
    for model in models:
        log(f"\n--- Testing: {model} ---")
        results = []
        
        for i in range(num_requests):
            result = test_single_request(model, context_kb)
            results.append(result)
            
            status = "✓" if result["success"] else "✗"
            model_used = result.get("model", "ERROR")
            time_ms = result.get("elapsed_ms", 0)
            tokens = result.get("prompt_tokens", 0)
            log(f"  {status} Req {i+1}: {model_used} | {time_ms}ms | {tokens} prompt tokens")
            
            all_results.append({
                "requested_model": model,
                **result
            })
        
        success_count = sum(1 for r in results if r["success"])
        successful_times = [r["elapsed_ms"] for r in results if r["success"]]
        avg_time = statistics.mean(successful_times) if successful_times else 0
        log(f"  Summary: {success_count}/{num_requests} success, avg {avg_time:.0f}ms")
    
    return all_results

def test_context_scaling():
    """Test how different context sizes perform across models."""
    log(f"\n{'='*70}")
    log(f"CONTEXT SCALING TEST")
    log(f"{'='*70}")
    
    context_sizes = [1, 5, 10, 25, 50]  # KB
    models_to_test = ["auto", "google/gemini-2.0-flash", "mistral/mistral-medium-3.5"]
    
    scaling_results = []
    
    for ctx_kb in context_sizes:
        log(f"\n--- Context Size: {ctx_kb}KB ---")
        
        for model in models_to_test:
            result = test_single_request(model, ctx_kb, max_tokens=50)
            
            scaling_results.append({
                "context_kb": ctx_kb,
                "requested_model": model,
                **result
            })
            
            status = "✓" if result["success"] else "✗"
            model_used = result.get("model", "ERROR")
            log(f"  {status} {model}: {model_used} | {result.get('elapsed_ms', 0)}ms | {result.get('prompt_tokens', 0)} tokens")
    
    return scaling_results

def test_fallback_chain():
    """Test which models get used when requesting specific ones."""
    log(f"\n{'='*70}")
    log(f"FALLBACK CHAIN TEST")
    log(f"{'='*70}")
    
    # Request models that might not exist or be rate-limited
    weird_models = [
        "nonexistent-model-xyz",
        "test/fake-model",
        "kimi-k3-free",
        "deepseek-r1",
    ]
    
    log(f"\nTesting invalid/edge-case models with 5KB context:")
    
    for model in weird_models:
        result = test_single_request(model, 5, max_tokens=50)
        status = "✓" if result["success"] else "✗"
        actual = result.get("model", "ERROR")
        fallback = result.get("fallback_reason", "none")
        log(f"  {status} Requested: {model:30} → Used: {actual:40} (fallback: {fallback})")

def main():
    log("="*70)
    log("DMR-X HIGH-CONTEXT INPUT TESTS")
    log("="*70)
    
    # Test 1: Different context sizes with auto-routing
    log(f"\n{'='*70}")
    log(f"TEST 1: CONTEXT SIZE VS PERFORMANCE")
    log(f"{'='*70}")
    
    context_tests = []
    for kb in [1, 2, 5, 10, 20]:
        result = test_single_request("auto", kb, max_tokens=50)
        context_tests.append(result)
        
        status = "✓" if result["success"] else "✗"
        tokens = result.get("prompt_tokens", 0)
        log(f"\n  {status} {kb}KB context:")
        log(f"      Model: {result.get('model', 'N/A')}")
        log(f"      Time: {result.get('elapsed_ms', 0)}ms")
        log(f"      Prompt tokens: {tokens}")
        log(f"      Fallback: {result.get('fallback_reason', 'none')}")
    
    # Test 2: Concurrent load with large context
    log(f"\n{'='*70}")
    log(f"TEST 2: CONCURRENT LOAD (10KB context)")
    log(f"{'='*70}")
    
    models_pool = [
        "auto",
        "google/gemini-2.0-flash",
        "mistral/mistral-medium-3.5",
        "openrouter-free/~deepseek/deepseek-v4-flash-latest",
        "tokenrouter/moonshotai/kimi-k2.5"
    ]
    
    concurrent_results = test_concurrent_models(models_pool, context_kb=10, num_requests=3)
    
    # Test 3: Fallback chain
    test_fallback_chain()
    
    # Summary
    log(f"\n{'='*70}")
    log(f"TEST SUMMARY")
    log(f"{'='*70}")
    
    total_tests = len(context_tests) + len(concurrent_results)
    success_count = sum(1 for r in context_tests + concurrent_results if r.get("success"))
    
    log(f"\nTotal tests: {total_tests}")
    log(f"Successful: {success_count} ({success_count/total_tests*100:.1f}%)")
    
    # Model distribution
    all_models = [r.get("model", "unknown") for r in context_tests + concurrent_results if r.get("success")]
    model_counts = Counter(all_models)
    
    log(f"\nModel Distribution:")
    for model, count in model_counts.most_common():
        pct = count / len(all_models) * 100 if all_models else 0
        log(f"  {model:45} {count:3} ({pct:5.1f}%)")
    
    # Timing stats
    successful_times = [r.get("elapsed_ms", 0) for r in context_tests + concurrent_results if r.get("success")]
    if successful_times:
        log(f"\nTiming Statistics:")
        log(f"  Min: {min(successful_times)}ms")
        log(f"  Max: {max(successful_times)}ms")
        log(f"  Avg: {statistics.mean(successful_times):.0f}ms")
        log(f"  Median: {statistics.median(successful_times):.0f}ms")
    
    log(f"\n{'='*70}")
    log(f"COMPLETED: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log(f"{'='*70}")

if __name__ == "__main__":
    main()
