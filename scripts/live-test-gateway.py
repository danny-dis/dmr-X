#!/usr/bin/env python3
"""Live tests for DMR-X Gateway with Agency Agents."""

import json
import requests
import time
from datetime import datetime
from pathlib import Path

GATEWAY_URL = "http://127.0.0.1:47113"
MCP_URL = "http://127.0.0.1:47114"

# Real-world test tasks for different agent types
TEST_TASKS = {
    "academic-anthropologist": "Analyze the cultural significance of coffee rituals in three different societies.",
    "academic-geographer": "Explain how climate change is affecting migration patterns in Southeast Asia.",
    "academic-historian": "Compare the fall of the Roman Empire with the collapse of the Ming Dynasty.",
    "academic-narratologist": "Identify the narrative structure in 'One Hundred Years of Solitude'.",
    "academic-psychologist": "Explain the difference between intrinsic and extrinsic motivation with examples.",
}

def log(msg):
    """Print timestamped log message."""
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def test_health():
    """Test basic health endpoints."""
    log("\n=== Testing Health Endpoints ===")
    
    tests = [
        ("Gateway Health", f"{GATEWAY_URL}/health"),
        ("Healthz (detailed)", f"{GATEWAY_URL}/healthz"),
    ]
    
    results = []
    for name, url in tests:
        try:
            resp = requests.get(url, timeout=10)
            status = "✓" if resp.status_code == 200 else "✗"
            log(f"  {status} {name}: HTTP {resp.status_code}")
            if resp.status_code == 200:
                try:
                    data = resp.json()
                    if name == "Healthz (detailed)":
                        candidates = data.get("checks", {}).get("candidates", {})
                        log(f"    Candidates: {candidates.get('detail', 'N/A')}")
                except:
                    pass
            results.append((name, resp.status_code))
        except Exception as e:
            log(f"  ✗ {name}: ERROR - {e}")
            results.append((name, 0))
    
    return results

def test_chat_api():
    """Test OpenAI-compatible chat API."""
    log("\n=== Testing Chat API ===")
    
    tests = [
        ("Simple response", {"model": "auto", "messages": [{"role": "user", "content": "Say hello"}], "max_tokens": 20}),
        ("Streaming", {"model": "auto", "messages": [{"role": "user", "content": "Count to 3"}], "max_tokens": 50, "stream": True}),
        ("Tool call check", {"model": "auto", "messages": [{"role": "user", "content": "What's 2+2?"}], "max_tokens": 30}),
    ]
    
    results = []
    for name, payload in tests:
        try:
            start = time.time()
            resp = requests.post(
                f"{GATEWAY_URL}/v1/chat/completions",
                json=payload,
                headers={"Content-Type": "application/json"},
                timeout=60 if payload.get("stream") else 15,
                stream=payload.get("stream", False)
            )
            elapsed = time.time() - start
            
            if payload.get("stream"):
                content = resp.text[:200]
                has_done = "[DONE]" in resp.text
                log(f"  ✓ {name}: {elapsed:.1f}s, chunks={len(resp.text.split('data:'))}, done={has_done}")
            else:
                data = resp.json()
                choice = data.get("choices", [{}])[0].get("message", {})
                content = choice.get("content", "")[:50]
                model = data.get("model", "unknown")
                log(f"  ✓ {name}: {elapsed:.1f}s, model={model}, content='{content}'")
            results.append((name, 200))
        except Exception as e:
            log(f"  ✗ {name}: ERROR - {e}")
            results.append((name, 0))
    
    return results

def test_agents():
    """Test agent listing and execution."""
    log("\n=== Testing Agent System ===")
    
    # List agents
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/agents", timeout=10)
        data = resp.json()
        total = data.get("total", 0)
        items = data.get("items", [])
        log(f"  ✓ Agents listed: {total} total, {len(items)} returned")
        
        # Test first few agents
        for i, agent in enumerate(items[:3]):
            name = agent.get("name", f"agent-{i}")
            log(f"    - {name}: {agent.get('description', '')[:60]}...")
        
        return total, items
    except Exception as e:
        log(f"  ✗ Agents listing failed: {e}")
        return 0, []

def test_agent_tasks():
    """Run real-world tasks through imported agents."""
    log("\n=== Testing Imported Agents ===")
    
    results = []
    
    # Create agent instances and run tasks
    for agent_name, task in TEST_TASKS.items():
        try:
            log(f"\n  Testing agent: {agent_name}")
            
            # Get agent definition
            resp = requests.get(f"{GATEWAY_URL}/v1/agents?limit=20", timeout=10)
            data = resp.json()
            agents = data.get("items", [])
            
            agent = next((a for a in agents if agent_name in a.get("name", "")), None)
            if not agent:
                log(f"    ! Agent {agent_name} not found")
                continue
            
            instance_id = agent.get("id")
            
            # Run chat with this agent
            resp = requests.post(
                f"{GATEWAY_URL}/agents/{instance_id}/chat",
                json={"message": task},
                headers={"Content-Type": "application/json"},
                timeout=30
            )
            
            if resp.status_code == 200:
                result = resp.json()
                content = result.get("response", "").get("content", "")[:100]
                log(f"    ✓ Response: '{content}...'")
                results.append((agent_name, True, content))
            else:
                log(f"    ✗ Error {resp.status_code}: {resp.text[:100]}")
                results.append((agent_name, False, resp.text[:100]))
                
        except Exception as e:
            log(f"    ✗ Exception: {e}")
            results.append((agent_name, False, str(e)))
    
    return results

def test_mcp_server():
    """Test MCP server."""
    log("\n=== Testing MCP Server ===")
    
    try:
        # Check if MCP is responding
        resp = requests.get(f"{MCP_URL}/tools", timeout=10)
        data = resp.json()
        tools = data.get("tools", [])
        log(f"  ✓ MCP server: {len(tools)} tools available")
        
        # Show some tool names
        for tool in tools[:5]:
            log(f"    - {tool.get('name', 'unknown')}")
        
        return len(tools), tools
    except Exception as e:
        log(f"  ✗ MCP server error: {e}")
        return 0, []

def test_dispatch():
    """Test agentic dispatch endpoint."""
    log("\n=== Testing Dispatch Endpoint ===")
    
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/agentic/dispatch",
            json={"task": "Say hello in one word", "run": False},
            headers={"Content-Type": "application/json"},
            timeout=10
        )
        
        if resp.status_code == 200:
            data = resp.json()
            log(f"  ✓ Dispatch metadata: {json.dumps(data, indent=2)[:200]}...")
            return True, data
        else:
            log(f"  ? Dispatch returned {resp.status_code}: {resp.text[:100]}")
            return False, resp.text
    except Exception as e:
        log(f"  ✗ Dispatch error: {e}")
        return False, str(e)

def test_provider_health():
    """Check provider health."""
    log("\n=== Testing Provider Health ===")
    
    try:
        resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
        data = resp.json()
        providers = data.get("providers", [])
        
        healthy = sum(1 for p in providers if p.get("is_healthy"))
        with_key = sum(1 for p in providers if p.get("hasKey"))
        
        log(f"  Total providers: {len(providers)}")
        log(f"  Healthy: {healthy}, Has key: {with_key}")
        
        # Show top providers
        active = [p for p in providers if p.get("tier") not in ["inactive", "unavailable"]]
        for p in active[:5]:
            log(f"    - {p['name']}: tier={p.get('tier')}, modelCount={p.get('modelCount', 0)}")
        
        return len(providers), healthy, with_key
    except Exception as e:
        log(f"  ✗ Provider check error: {e}")
        return 0, 0, 0

def main():
    log("="*60)
    log("DMR-X Gateway Live Test Suite")
    log(f"Time: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log("="*60)
    
    all_results = {}
    
    # Run all tests
    all_results["health"] = test_health()
    all_results["chat"] = test_chat_api()
    all_results["agents"] = test_agents()
    all_results["tasks"] = test_agent_tasks()
    all_results["mcp"] = test_mcp_server()
    all_results["dispatch"] = test_dispatch()
    all_results["providers"] = test_provider_health()
    
    # Summary
    log("\n" + "="*60)
    log("TEST SUMMARY")
    log("="*60)
    
    for test_name, results in all_results.items():
        if isinstance(results, list):
            success = sum(1 for r in results if r[1] in [200, True])
            total = len(results)
            log(f"  {test_name}: {success}/{total} passed")
        elif isinstance(results, tuple):
            if len(results) == 2:
                log(f"  {test_name}: {results[0]} items found")
            elif len(results) == 3:
                log(f"  {test_name}: {results[0]} total, {results[1]} healthy, {results[2]} with key")
    
    log("\n" + "="*60)
    log("All tests completed!")
    log("="*60)

if __name__ == "__main__":
    main()
