import os
#!/usr/bin/env python3
"""Test DMR-X Agent Runtime Service."""

import json
import requests
import time
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
API_KEY = os.environ.get("DMRX_MCP_AGENT_API_KEY", "")

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def api_call(method, path, data=None):
    """Make API call and return response."""
    headers = {
        "Content-Type": "application/json",
        "X-API-Key": API_KEY
    }
    url = f"{GATEWAY_URL}{path}"
    
    try:
        if method == "GET":
            resp = requests.get(url, headers=headers, timeout=30)
        elif method == "POST":
            resp = requests.post(url, headers=headers, json=data, timeout=60)
        elif method == "PUT":
            resp = requests.put(url, headers=headers, json=data, timeout=30)
        elif method == "DELETE":
            resp = requests.delete(url, headers=headers, timeout=30)
        else:
            return None
        
        return resp.json() if resp.status_code < 500 else {"error": f"HTTP {resp.status_code}", "status": resp.status_code}
    except Exception as e:
        return {"error": str(e)}

def main():
    log("="*70)
    log("DMR-X AGENT RUNTIME TEST")
    log("="*70)
    
    # Step 1: List agents
    log(f"\n[1] Listing agents...")
    agents = api_call("GET", "/v1/agents")
    if agents and "items" in agents:
        log(f"  Found {len(agents['items'])} agents:")
        for a in agents["items"]:
            log(f"    - {a['name']} ({a['id'][:8]}...)")
    else:
        log(f"  Error: {agents}")
        return
    
    # Step 2: Deploy first agent
    log(f"\n[2] Deploying academic-psychologist agent...")
    if agents and "items" in agents and len(agents["items"]) > 0:
        agent_id = agents["items"][0]["id"]
        deploy_result = api_call("POST", f"/v1/agents/{agent_id}/deploy", {})
        log(f"  Deploy result: {json.dumps(deploy_result, indent=2)[:200]}")
        
        if deploy_result and "id" in deploy_result:
            instance_id = deploy_result["id"]
            log(f"  âœ“ Instance created: {instance_id[:8]}...")
        else:
            log(f"  âœ— Failed to deploy")
            return
    else:
        log(f"  No agents to deploy")
        return
    
    # Step 3: Test chat endpoint
    log(f"\n[3] Testing chat with deployed instance...")
    chat_payload = {
        "messages": [{"role": "user", "content": "Describe your approach to understanding character motivation in 3 sentences."}],
        "maxTokens": 150,
        "stream": False
    }
    
    chat_result = api_call("POST", f"/v1/agents/{instance_id}/chat", chat_payload)
    
    if chat_result:
        if "error" in chat_result:
            log(f"  âœ— Chat error: {chat_result['error']}")
        else:
            content = chat_result.get("choices", [{}])[0].get("message", {}).get("content", "")
            model = chat_result.get("model", "unknown")
            tokens = chat_result.get("usage", {}).get("total_tokens", 0)
            
            log(f"  âœ“ Chat successful!")
            log(f"    Model: {model}")
            log(f"    Tokens: {tokens}")
            log(f"    Response: {content[:200]}...")
    else:
        log(f"  âœ— No response from chat endpoint")
    
    # Step 4: Check session persistence
    log(f"\n[4] Checking session store...")
    sessions = api_call("GET", "/v1/agents/sessions")
    if sessions and "sessions" in sessions:
        log(f"  Found {len(sessions['sessions'])} sessions")
    else:
        log(f"  No sessions endpoint or empty")
    
    # Summary
    log(f"\n{'='*70}")
    log(f"TEST COMPLETE")
    log(f"{'='*70}")
    log(f"\nAgent Runtime Status:")
    log(f"  - Agents registered: {len(agents.get('items', []))}")
    log(f"  - Instances deployed: 1")
    log(f"  - Chat endpoint: {'Working' if chat_result and 'error' not in chat_result else 'Failed'}")
    log(f"\nFull response saved for review.")
    log(f"{'='*70}")

if __name__ == "__main__":
    main()

