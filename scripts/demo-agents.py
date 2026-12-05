import os
#!/usr/bin/env python3
"""Deploy sample agents and demonstrate API/MCP usage."""

import json
import requests
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
API_KEY = os.environ.get("DMRX_MCP_AGENT_API_KEY", "")

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def main():
    log("="*70)
    log("AGENCY-AGENTS DEPLOYMENT & USAGE DEMO")
    log("="*70)
    
    # Get all agents
    log(f"\n[1] Fetching imported agents...")
    resp = requests.get(f"{GATEWAY_URL}/v1/agents", 
                       headers={"X-API-Key": API_KEY}, timeout=10)
    data = resp.json()
    agents = data.get("items", [])
    log(f"  Total agents: {len(agents)}")
    
    # Deploy one agent from each major category
    categories_to_deploy = [
        ("engineering", "Senior Developer"),
        ("design", "UX Researcher"),
        ("marketing", "SEO Specialist"),
        ("finance", "Financial Analyst"),
        ("security", "Security Architect"),
    ]
    
    deployed = []
    for cat, keyword in categories_to_deploy:
        matching = [a for a in agents if a.get("category") == cat and keyword.lower() in a.get("name", "").lower()]
        if matching:
            agent = matching[0]
            deploy_resp = requests.post(
                f"{GATEWAY_URL}/v1/agents/{agent['id']}/deploy",
                headers={"X-API-Key": API_KEY, "Content-Type": "application/json"},
                json={}
            )
            if deploy_resp.status_code in [200, 201]:
                inst = deploy_resp.json()
                deployed.append({
                    "definition_id": agent["id"],
                    "instance_id": inst["id"],
                    "name": agent["humanName"],
                    "category": cat
                })
                log(f"  âœ“ Deployed: {agent['humanName']} ({cat})")
            else:
                log(f"  âœ— Failed: {agent['humanName']}")
    
    # Demo API usage
    if deployed:
        log(f"\n[2] Demo: Chat with deployed agents...")
        
        # Example 1: Engineering agent
        inst = next((d for d in deployed if d["category"] == "engineering"), None)
        if inst:
            log(f"\n  --- Testing: {inst['name']} ---")
            chat_resp = requests.post(
                f"{GATEWAY_URL}/v1/agents/{inst['instance_id']}/chat",
                headers={"X-API-Key": API_KEY, "Content-Type": "application/json"},
                json={
                    "messages": [{"role": "user", "content": "What is your expertise?"}],
                    "max_tokens": 100
                }
            )
            if chat_resp.status_code == 200:
                result = chat_resp.json()
                content = result.get("content", "")[:150]
                log(f"  Response: {content}...")
            else:
                log(f"  Error: {chat_resp.text[:100]}")
        
        # Example 2: Design agent
        inst = next((d for d in deployed if d["category"] == "design"), None)
        if inst:
            log(f"\n  --- Testing: {inst['name']} ---")
            chat_resp = requests.post(
                f"{GATEWAY_URL}/v1/agents/{inst['instance_id']}/chat",
                headers={"X-API-Key": API_KEY, "Content-Type": "application/json"},
                json={
                    "messages": [{"role": "user", "content": "Explain your design philosophy."}],
                    "max_tokens": 100
                }
            )
            if chat_resp.status_code == 200:
                result = chat_resp.json()
                content = result.get("content", "")[:150]
                log(f"  Response: {content}...")
    
    # MCP Usage Info
    log(f"\n[3] MCP Access...")
    log(f"  MCP Server: http://127.0.0.1:47114")
    log(f"  SSE Endpoint: http://127.0.0.1:47114/sse")
    log(f"  Tools Available: 22 tools (execute_code, read_file, etc.)")
    log(f"  Env Required: DMRX_MCP_AGENT_API_KEY={API_KEY[:16]}...")
    
    # Summary
    log(f"\n{'='*70}")
    log(f"USAGE INSTRUCTIONS")
    log(f"{'='*70}")
    log(f"""
API Usage:
  # List agents
  GET /v1/agents
  
  # Deploy agent
  POST /v1/agents/{{id}}/deploy
  
  # Chat with agent
  POST /v1/agents/{{instanceId}}/chat
  Body: {{
    \"messages\": [{{\"role\": \"user\", \"content\": \"Hello\"}}],
    \"max_tokens\": 200
  }}

MCP Usage:
  # Connect via SSE
  GET http://127.0.0.1:47114/sse
  
  # Then send messages to:
  POST http://127.0.0.1:47114/messages?sessionId={{id}}

Quick Start Script:
  python scripts/test-agent-final.py
""")
    log(f"{'='*70}")

if __name__ == "__main__":
    main()

