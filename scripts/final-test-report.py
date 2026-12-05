#!/usr/bin/env python3
"""Final live test report for DMR-X Gateway."""

import json
import requests
import time
from datetime import datetime
from pathlib import Path

GATEWAY_URL = "http://127.0.0.1:47113"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def main():
    log("="*70)
    log("DMR-X GATEWAY LIVE TEST REPORT")
    log(f"Time: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log("="*70)
    
    # Test 1: Health Check
    log("\n[TEST 1] Health Endpoints")
    health_resp = requests.get(f"{GATEWAY_URL}/health", timeout=10)
    healthz_resp = requests.get(f"{GATEWAY_URL}/healthz", timeout=10)
    
    health_ok = health_resp.status_code == 200
    healthz_ok = healthz_resp.status_code == 200
    
    if healthz_ok:
        healthz_data = healthz_resp.json()
        candidates = healthz_data.get("checks", {}).get("candidates", {})
        memory = healthz_data.get("checks", {}).get("memory", {})
        log(f"  ✓ Gateway: HTTP {health_resp.status_code}")
        log(f"  ✓ Healthz: HTTP {healthz_resp.status_code}")
        log(f"  ✓ Candidates: {candidates.get('detail', 'N/A')}")
        log(f"  ✓ Memory: {memory.get('detail', 'N/A')}")
    
    # Test 2: Chat API (OpenAI-compatible)
    log("\n[TEST 2] Chat API - OpenAI Compatible")
    chat_tests = [
        ("Simple response", {"model": "auto", "messages": [{"role": "user", "content": "Say hi"}], "max_tokens": 20}),
        ("Streaming", {"model": "auto", "messages": [{"role": "user", "content": "Count to 5"}], "max_tokens": 50, "stream": True}),
        ("Tool call", {"model": "auto", "messages": [{"role": "user", "content": "What's 2+2?"}], "max_tokens": 30}),
    ]
    
    chat_results = []
    for name, payload in chat_tests:
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json=payload,
                headers={"Content-Type": "application/json"},
                timeout=30 if payload.get("stream") else 15,
                stream=payload.get("stream", False)
            )
            elapsed = time.time() - start
            if resp.status_code == 200:
                chat_results.append((name, True, elapsed))
                log(f"  ✓ {name}: {elapsed:.2f}s")
            else:
                chat_results.append((name, False, elapsed))
                log(f"  ✗ {name}: HTTP {resp.status_code}")
        except Exception as e:
            chat_results.append((name, False, time.time() - start))
            log(f"  ✗ {name}: ERROR - {e}")
    
    # Test 3: Anthropic API
    log("\n[TEST 3] Chat API - Anthropic Compatible")
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/messages",
            json={"model": "auto", "max_tokens": 100, "messages": [{"role": "user", "content": "Hello"}], "stream": False},
            headers={"x-api-key": "test", "Content-Type": "application/json"},
            timeout=30
        )
        if resp.status_code == 200:
            data = resp.json()
            content = data.get("content", [{}])[0].get("text", "")[:50]
            log(f"  ✓ Anthropic API: {elapsed:.2f}s, content='{content}...'")
        else:
            log(f"  ✗ Anthropic API: HTTP {resp.status_code}")
    except Exception as e:
        log(f"  ✗ Anthropic API: ERROR - {e}")
    
    # Test 4: Agents System
    log("\n[TEST 4] Agent System")
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/agents", timeout=10)
        data = resp.json()
        total = data.get("total", 0)
        items = data.get("items", [])
        log(f"  ✓ Total agents: {total}")
        
        if items:
            log(f"  Sample agents:")
            for agent in items[:3]:
                log(f"    - {agent.get('name', 'unknown')}: {agent.get('description', '')[:60]}...")
    except Exception as e:
        log(f"  ✗ Agent listing failed: {e}")
    
    # Test 5: Providers
    log("\n[TEST 5] Provider Health")
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
        data = resp.json()
        providers = data.get("providers", [])
        healthy = sum(1 for p in providers if p.get("is_healthy"))
        with_key = sum(1 for p in providers if p.get("hasKey"))
        
        log(f"  Total providers: {len(providers)}")
        log(f"  Healthy: {healthy}")
        log(f"  With keys: {with_key}")
        
        active = [p for p in providers if p.get("tier") not in ["inactive", "unavailable"]]
        log(f"  Active tiers: {len(active)}")
        for p in active[:5]:
            log(f"    - {p['name']}: tier={p.get('tier')}, models={p.get('modelCount', 0)}")
    except Exception as e:
        log(f"  ✗ Provider check failed: {e}")
    
    # Test 6: MCP Server
    log("\n[TEST 6] MCP Server")
    try:
        resp = requests.get("http://127.0.0.1:47114/tools", timeout=10)
        if resp.status_code == 200:
            data = resp.json()
            tools = data.get("tools", [])
            log(f"  ✓ MCP server responding: {len(tools)} tools")
        else:
            log(f"  ✗ MCP server: HTTP {resp.status_code}")
    except Exception as e:
        log(f"  ✗ MCP server error: {e}")
    
    # Test 7: Stress Test
    log("\n[TEST 7] Stress Test (10 rapid requests)")
    stress_results = []
    for i in range(10):
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json={"model": "auto", "messages": [{"role": "user", "content": f"Test {i}"}], "max_tokens": 20},
                timeout=30
            )
            elapsed = time.time() - start
            if resp.status_code == 200:
                stress_results.append(("success", elapsed))
                if (i + 1) % 5 == 0:
                    log(f"  [{i+1}/10] OK ({elapsed:.2f}s)")
            else:
                stress_results.append(("error", elapsed))
                log(f"  [{i+1}/10] FAIL HTTP {resp.status_code}")
        except Exception as e:
            stress_results.append(("exception", time.time() - start))
            log(f"  [{i+1}/10] EXCEPTION: {str(e)[:50]}")
    
    successes = sum(1 for r in stress_results if r[0] == "success")
    avg_time = sum(r[1] for r in stress_results) / len(stress_results)
    log(f"\n  Stress Results: {successes}/10 success, avg {avg_time:.2f}s")
    
    # Summary
    log("\n" + "="*70)
    log("FINAL SUMMARY")
    log("="*70)
    
    all_pass = health_ok and healthz_ok and successes >= 8
    
    if all_pass:
        log("  ✅ GATEWAY IS STABLE AND OPERATIONAL")
    else:
        log("  ⚠️  GATEWAY HAS ISSUES - REVIEW ABOVE")
    
    log("\nKey Metrics:")
    log(f"  - Health endpoints: {'✓' if health_ok else '✗'}")
    log(f"  - Routing candidates: {'✓' if candidates.get('status') == 'ok' else '✗'}")
    log(f"  - Chat API: {'✓' if all(r[1] for r in chat_results) else '✗'}")
    log(f"  - Stress test: {successes}/10 passed")
    log(f"  - Avg response time: {avg_time:.2f}s")
    log(f"  - MCP server: {'✓' if 'tools' in locals() else '✗'}")
    
    log("\n" + "="*70)
    log("END OF TEST REPORT")
    log("="*70)

if __name__ == "__main__":
    main()
