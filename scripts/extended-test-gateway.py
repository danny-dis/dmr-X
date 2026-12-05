#!/usr/bin/env python3
"""Extended live tests for DMR-X Gateway."""

import json
import requests
import time
from datetime import datetime
from pathlib import Path

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def test_stress_chat():
    """Stress test chat API with rapid requests."""
    log("\n=== Stress Test: Rapid Chat Requests ===")
    
    results = []
    for i in range(10):
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={"model": "auto", "messages": [{"role": "user", "content": f"Respond with: test {i}"}], "max_tokens": 20},
                timeout=15
            )
            elapsed = time.time() - start
            if resp.status_code == 200:
                results.append(("success", elapsed))
                log(f"  ✓ Request {i+1}: {elapsed:.2f}s")
            else:
                results.append(("error", elapsed))
                log(f"  ✗ Request {i+1}: HTTP {resp.status_code} ({elapsed:.2f}s)")
        except Exception as e:
            results.append(("exception", time.time() - start))
            log(f"  ✗ Request {i+1}: EXCEPTION - {e}")
    
    successes = sum(1 for r in results if r[0] == "success")
    avg_time = sum(r[1] for r in results) / len(results)
    log(f"\n  Summary: {successes}/10 success, avg {avg_time:.2f}s")
    return successes, avg_time

def test_concurrent_requests():
    """Test concurrent request handling."""
    log("\n=== Stress Test: Concurrent Requests ===")
    
    import threading
    
    results = []
    def make_request(i):
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={"model": "auto", "messages": [{"role": "user", "content": f"Concurrent test {i}"}], "max_tokens": 20},
                timeout=30
            )
            elapsed = time.time() - start
            results.append((i, resp.status_code, elapsed))
        except Exception as e:
            results.append((i, 0, time.time() - start))
            log(f"  Thread {i} exception: {e}")
    
    threads = [threading.Thread(target=make_request, args=(i,)) for i in range(5)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    
    successes = sum(1 for r in results if r[1] == 200)
    avg_time = sum(r[2] for r in results) / len(results)
    log(f"  Summary: {successes}/5 success, avg {avg_time:.2f}s")
    
    statuses = [r[1] for r in results]
    if 500 in statuses or 502 in statuses or 503 in statuses:
        log("  ⚠ WARNING: Server errors detected!")
    return successes, avg_time

def test_streaming_long_response():
    """Test streaming with longer responses."""
    log("\n=== Test: Long Streaming Response ===")
    
    try:
        start = time.time()
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={"model": "auto", "messages": [{"role": "user", "content": "Write a short paragraph about AI."}], "max_tokens": 200, "stream": True},
            stream=True,
            timeout=60
        )
        
        chunks = 0
        content = []
        for line in resp.iter_lines():
            if line:
                chunks += 1
                if b'"content"' in line:
                    try:
                        data = json.loads(line.replace(b'data: ', b''))
                        chunk_content = data.get("choices", [{}])[0].get("delta", {}).get("content", "")
                        if chunk_content:
                            content.append(chunk_content)
                    except:
                        pass
        
        elapsed = time.time() - start
        full_text = "".join(content)
        log(f"  ✓ Stream completed: {chunks} chunks, {len(full_text)} chars, {elapsed:.2f}s")
        log(f"  Content preview: '{full_text[:80]}...'")
        return True, elapsed
    except Exception as e:
        log(f"  ✗ Streaming failed: {e}")
        return False, 0

def test_error_handling():
    """Test error handling scenarios."""
    log("\n=== Test: Error Handling ===")
    
    errors_tested = []
    
    # Invalid model
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={"model": "nonexistent-model", "messages": [{"role": "user", "content": "test"}], "max_tokens": 10},
            timeout=10
        )
        log(f"  ✓ Invalid model: HTTP {resp.status_code}")
        errors_tested.append(("invalid_model", resp.status_code))
    except Exception as e:
        log(f"  ✗ Invalid model test: {e}")
        errors_tested.append(("invalid_model", 0))
    
    # Empty message
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={"model": "auto", "messages": [], "max_tokens": 10},
            timeout=10
        )
        log(f"  ✓ Empty messages: HTTP {resp.status_code}")
        errors_tested.append(("empty_messages", resp.status_code))
    except Exception as e:
        log(f"  ✗ Empty messages test: {e}")
        errors_tested.append(("empty_messages", 0))
    
    # Very long prompt
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/chat/completions",
            json={"model": "auto", "messages": [{"role": "user", "content": "x" * 10000}], "max_tokens": 10},
            timeout=30
        )
        log(f"  ✓ Long prompt (10k chars): HTTP {resp.status_code}")
        errors_tested.append(("long_prompt", resp.status_code))
    except Exception as e:
        log(f"  ✗ Long prompt test: {e}")
        errors_tested.append(("long_prompt", 0))
    
    return errors_tested

def test_retry_fallback():
    """Test provider fallback behavior."""
    log("\n=== Test: Provider Fallback ===")
    
    # Make multiple requests to trigger fallback
    results = []
    for i in range(5):
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={"model": "auto", "messages": [{"role": "user", "content": f"Retry test {i}"}], "max_tokens": 20},
                timeout=30
            )
            elapsed = time.time() - start
            data = resp.json()
            model = data.get("model", "unknown")
            fallback = data.get("dmrx_fallback", {})
            if fallback:
                log(f"  ✓ Request {i+1}: model={model}, fallback={fallback.get('reason', 'none')}, {elapsed:.2f}s")
            else:
                log(f"  ✓ Request {i+1}: model={model}, no fallback, {elapsed:.2f}s")
            results.append(("success", model, elapsed))
        except Exception as e:
            log(f"  ✗ Request {i+1}: ERROR - {e}")
            results.append(("error", None, time.time() - start))
    
    return results

def main():
    log("="*60)
    log("DMR-X Gateway Extended Live Test Suite")
    log(f"Time: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log("="*60)
    
    all_results = {}
    
    # Run stress tests
    all_results["stress_rapid"] = test_stress_chat()
    all_results["stress_concurrent"] = test_concurrent_requests()
    all_results["streaming"] = test_streaming_long_response()
    all_results["errors"] = test_error_handling()
    all_results["fallback"] = test_retry_fallback()
    
    # Summary
    log("\n" + "="*60)
    log("TEST SUMMARY")
    log("="*60)
    
    for test_name, result in all_results.items():
        if isinstance(result, tuple):
            if len(result) == 2:
                log(f"  {test_name}: {result[0]} passed")
            elif len(result) == 3:
                log(f"  {test_name}: {result[0]} passed, avg {result[1]:.2f}s")
        elif isinstance(result, list):
            successes = sum(1 for r in result if isinstance(r, tuple) and r[0] == "success")
            log(f"  {test_name}: {successes}/{len(result)} passed")
    
    log("\n" + "="*60)
    log("All extended tests completed!")
    log("="*60)

if __name__ == "__main__":
    main()
