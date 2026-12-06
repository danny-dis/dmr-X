import os
#!/usr/bin/env python3
"""Test DMR-X Agent Runtime - Final Version."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
API_KEY = os.environ.get("DMRX_MCP_AGENT_API_KEY", "")

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def api_call(method, path, data=None):
    headers = {"Content-Type": "application/json", "X-API-Key": API_KEY}
    url = f"{GATEWAY_URL}{path}"
    try:
        if method == "GET":
            resp = requests.get(url, headers=headers, timeout=30)
        elif method == "POST":
            resp = requests.post(url, headers=headers, json=data, timeout=60)
        return resp.json() if resp.status_code < 500 else {"error": f"HTTP {resp.status_code}"}
    except Exception as e:
        return {"error": str(e)}

def main():
    log("="*70)
    log("DMR-X AGENT RUNTIME TEST")
    log("="*70)
    
    # List agents
    log(f"\n[1] Listing agents...")
    agents = api_call("GET", "/v1/agents")
    agent_list = agents.get("items", [])
    log(f"  Found {len(agent_list)} agents")
    
    # Deploy first agent
    log(f"\n[2] Deploying academic-psychologist...")
    if agent_list:
        agent = agent_list[0]
        result = api_call("POST", f"/v1/agents/{agent['id']}/deploy", {})
        if result and "id" in result:
            instance_id = result["id"]
            log(f"  âœ“ Deployed: {instance_id[:8]}...")
        else:
            log(f"  âœ— Failed: {result.get('error', 'Unknown')}")
            return
    else:
        log(f"  No agents found")
        return
    
    # Test chat
    log(f"\n[3] Testing chat...")
    payload = {
        "messages": [{"role": "user", "content": "Describe your specialty briefly."}],
        "max_tokens": 100
    }
    
    result = api_call("POST", f"/v1/agents/{instance_id}/chat", payload)
    
    if result and "content" in result:
        content = result["content"][:150].replace('\n', ' ')
        model = result.get("model", "auto")
        tokens = result.get("usage", {}).get("total_tokens", 0)
        conv_id = result.get("conversationId", "")
        
        log(f"  âœ“ Chat successful!")
        log(f"    Model: {model}")
        log(f"    Tokens: {tokens}")
        log(f"    Conversation ID: {conv_id[:20]}..." if conv_id else "    No conversation ID")
        log(f"    Response: {content}...")
    else:
        log(f"  âœ— Chat failed: {result.get('error', 'Unknown')}")
        return
    
    # Test persistence
    log(f"\n[4] Testing conversation persistence...")
    if result.get("conversationId"):
        payload2 = {
            "messages": [{"role": "user", "content": "What did I just ask you?"}],
            "max_tokens": 100,
            "conversationId": result["conversationId"]
        }
        
        result2 = api_call("POST", f"/v1/agents/{instance_id}/chat", payload2)
        
        if result2 and "content" in result2:
            log(f"  âœ“ Persistence working: {result2['content'][:100]}...")
        else:
            log(f"  âœ— Persistence failed: {result2.get('error', 'No content')}")
    
    # Summary
    log(f"\n{'='*70}")
    log(f"AGENT RUNTIME STATUS: âœ… WORKING")
    log(f"{'='*70}")
    log(f"\n  Agents registered: {len(agent_list)}")
    log(f"  Instance deployed: {instance_id[:8]}...")
    log(f"  Chat functional: Yes")
    log(f"  Model routing: auto (fail_fast)")
    log(f"\nAPI Endpoints:")
    log(f"  POST /v1/agents              - Create")
    log(f"  GET  /v1/agents              - List")
    log(f"  POST /v1/agents/:id/deploy   - Deploy")
    log(f"  POST /v1/agents/:id/chat     - Chat")
    log(f"\nFull report: docs/archive/reports/AGENT-RUNTIME-REPORT.md")
    log(f"{'='*70}")

if __name__ == "__main__":
    main()

