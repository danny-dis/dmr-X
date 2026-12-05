import os
#!/usr/bin/env python3
"""
DMR-X Tool Calling Integration Test
Tests the complete agent-to-tool pipeline.
"""

import json
import requests
import time
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
API_KEY = os.environ.get("DMRX_MCP_AGENT_API_KEY", "")

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def api_call(method, path, data=None, timeout=90):
    headers = {"Content-Type": "application/json", "X-API-Key": API_KEY}
    url = f"{GATEWAY_URL}{path}"
    try:
        if method == "GET":
            resp = requests.get(url, headers=headers, timeout=timeout)
        elif method == "POST":
            resp = requests.post(url, headers=headers, json=data, timeout=timeout)
        return resp.json() if resp.status_code < 500 else {"error": f"HTTP {resp.status_code}", "status": resp.status_code}
    except Exception as e:
        return {"error": str(e)}

def main():
    log("="*70)
    log("DMR-X TOOL CALLING INTEGRATION TEST")
    log("="*70)
    
    # Step 1: Get deployed agents
    log(f"\n[1] Setting up test environment...")
    agents = api_call("GET", "/v1/agents")
    agent_list = agents.get("items", [])
    log(f"  Found {len(agent_list)} registered agents")
    
    # Deploy first agent if needed
    instances = api_call("GET", "/v1/agents/instances")
    active_instances = [i for i in instances.get("items", []) if i.get("status") == "active"]
    
    if active_instances:
        instance = active_instances[0]
        instance_id = instance["id"]
        log(f"  âœ“ Using existing instance: {instance['definitionName']} ({instance_id[:8]}...)")
    elif agent_list:
        log(f"  Deploying new agent instance...")
        agent = agent_list[0]
        deploy_result = api_call("POST", f"/v1/agents/{agent['id']}/deploy", {})
        
        if deploy_result and "id" in deploy_result:
            instance_id = deploy_result["id"]
            log(f"  âœ“ Deployed: {instance_id}")
        else:
            log(f"  âœ— Deploy failed: {deploy_result}")
            return
    else:
        log(f"  âœ— No agents available")
        return
    
    # Step 2: Test basic chat (no tools expected)
    log(f"\n[2] Testing basic agent chat...")
    basic_test = api_call("POST", f"/v1/agents/{instance_id}/chat", {
        "messages": [{"role": "user", "content": "Hello, who are you?"}],
        "max_tokens": 100
    })
    
    if basic_test and "content" in basic_test:
        log(f"  âœ“ Basic chat works")
        log(f"    Response: {basic_test['content'][:100]}...")
    else:
        log(f"  âš  Basic chat issue: {basic_test.get('error', 'No content')}")
    
    # Step 3: Test tool-requiring task
    log(f"\n[3] Testing tool calling (math calculation)...")
    tool_test = api_call("POST", f"/v1/agents/{instance_id}/chat", {
        "messages": [
            {"role": "system", "content": "You have access to tools. Use execute_code for all calculations."},
            {"role": "user", "content": "Calculate the factorial of 10 (10!) using Python code. Show each step."}
        ],
        "max_tokens": 500
    })
    
    if tool_test and "content" in tool_test:
        content = tool_test["content"]
        steps = tool_test.get("steps_completed", 0)
        model = tool_test.get("model", "unknown")
        tokens = tool_test.get("usage", {}).get("total_tokens", 0)
        
        log(f"  âœ“ Tool test completed")
        log(f"    Steps: {steps}")
        log(f"    Model: {model}")
        log(f"    Tokens: {tokens}")
        
        # Check if tool was actually called
        if steps > 1 or "tool_call" in str(tool_test).lower():
            log(f"    âœ… Tool calling ACTIVE!")
        else:
            log(f"    âš  May not have used tools (check response)")
        
        log(f"\n  Response preview:")
        log(f"  {'-'*60}")
        for line in content.split('\n')[:20]:
            log(f"    {line}")
        if '\n' in content and len(content.split('\n')) > 20:
            log(f"    ... ({len(content.split(chr(10))) - 20} more lines)")
        log(f"  {'-'*60}")
    else:
        error = tool_test.get("error", "No content") if tool_test else "No response"
        log(f"  âœ— Tool test failed: {error}")
    
    # Step 4: Test file operations
    log(f"\n[4] Testing file operation tools...")
    file_test = api_call("POST", f"/v1/agents/{instance_id}/chat", {
        "messages": [
            {"role": "user", "content": "Write the text 'Test successful!' to /tmp/dmr_x_test.txt using write_file tool."}
        ],
        "max_tokens": 200
    })
    
    if file_test and "content" in file_test:
        log(f"  âœ“ File operation request sent")
        log(f"    Response: {file_test['content'][:150]}...")
    else:
        log(f"  âš  File test: {file_test.get('error', 'No content')}")
    
    # Step 5: Summary
    log(f"\n{'='*70}")
    log(f"TOOL CALLING STATUS REPORT")
    log(f"{'='*70}")
    log(f"\n  Agent Instance: {instance_id}")
    log(f"  Basic Chat: {'âœ“ Working' if basic_test and 'content' in basic_test else 'âœ— Failed'}")
    log(f"  Tool Calling: {'âœ“ Active' if tool_test and 'content' in tool_test and tool_test.get('steps_completed', 0) > 1 else 'âš  Needs verification'}")
    log(f"  File Operations: {'âœ“ Tested' if file_test and 'content' in file_test else 'âœ— Failed'}")
    
    log(f"\n  Available Tools (registered):")
    log(f"    â€¢ execute_code - Python/JS sandbox execution")
    log(f"    â€¢ read_file / write_file / edit_file")
    log(f"    â€¢ bash - Shell command execution")
    log(f"    â€¢ search_files - Content search")
    log(f"    â€¢ delegate - Subagent spawning")
    log(f"    â€¢ load_skill - Skill documentation loading")
    
    log(f"\n  Note: Agents may not automatically use tools.")
    log(f"  Instructions: Add 'Use the {{tool_name}} tool...' to prompts.")
    log(f"\n{'='*70}")

if __name__ == "__main__":
    main()

