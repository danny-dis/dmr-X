import os
#!/usr/bin/env python3
"""Create and test an agent WITH tool access."""

import json
import requests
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
        return resp.json() if resp.status_code < 500 else {"error": f"HTTP {resp.status_code}"}
    except Exception as e:
        return {"error": str(e)}

def main():
    log("="*70)
    log("DMR-X TOOL CALLING - ENABLED AGENT TEST")
    log("="*70)
    
    # Step 1: Create an agent WITH tools enabled
    log(f"\n[1] Creating agent with tool access...")
    
    agent_def = {
        "name": "code-helper",
        "humanName": "Code Helper",
        "description": "Helper that uses code execution for calculations",
        "systemPrompt": """You are a helpful coding assistant. You have access to tools:
- execute_code: Run Python code to perform calculations
- read_file / write_file: File operations
- bash: Run shell commands

When asked to calculate something, ALWAYS use the execute_code tool.
Be concise and show your work.""",
        "allowedTools": ["execute_code", "read_file", "write_file", "bash"],
        "modelTier": "auto"
    }
    
    create_result = api_call("POST", "/v1/agents", agent_def)
    
    if create_result and "id" in create_result:
        agent_id = create_result["id"]
        log(f"  âœ“ Created agent: {agent_id}")
        log(f"    Allowed tools: {create_result.get('allowedTools', [])}")
    else:
        log(f"  âœ— Failed to create agent: {create_result}")
        return
    
    # Step 2: Deploy the agent
    log(f"\n[2] Deploying agent...")
    deploy_result = api_call("POST", f"/v1/agents/{agent_id}/deploy", {})
    
    if deploy_result and "id" in deploy_result:
        instance_id = deploy_result["id"]
        log(f"  âœ“ Deployed: {instance_id}")
    else:
        log(f"  âœ— Deploy failed: {deploy_result}")
        return
    
    # Step 3: Test with calculation request
    log(f"\n[3] Testing tool calling with math calculation...")
    
    payload = {
        "messages": [
            {"role": "user", "content": "Calculate the sum of all prime numbers between 1 and 100 using Python."}
        ],
        "max_tokens": 400
    }
    
    result = api_call("POST", f"/v1/agents/{instance_id}/chat", payload)
    
    if result and "content" in result:
        content = result["content"]
        steps = result.get("steps_completed", 0)
        model = result.get("model", "unknown")
        
        log(f"  âœ“ Response received in {steps} steps")
        log(f"    Model: {model}")
        
        # Check for tool usage
        if steps > 1:
            log(f"    âœ… TOOL CALLING WORKING! Used {steps} steps")
        else:
            log(f"    âš  Single step - may not have called tools")
        
        log(f"\n  Response:")
        log(f"  {'-'*60}")
        for line in content.split('\n')[:20]:
            log(f"    {line}")
        log(f"  {'-'*60}")
        
        # Save full response for debugging
        with open("/tmp/tool-test-result.json", "w") as f:
            json.dump(result, f, indent=2)
        log(f"  Full response saved to /tmp/tool-test-result.json")
        
    else:
        error = result.get("error", "No content") if result else "No response"
        log(f"  âœ— Failed: {error}")
    
    # Step 4: Test file operation
    log(f"\n[4] Testing file write tool...")
    
    payload2 = {
        "messages": [
            {"role": "user", "content": "Write 'Hello from DMR-X!' to /tmp/hello.txt using write_file"}
        ],
        "max_tokens": 200
    }
    
    result2 = api_call("POST", f"/v1/agents/{instance_id}/chat", payload2)
    
    if result2 and "content" in result2:
        log(f"  âœ“ File operation response:")
        log(f"    {result2['content'][:200]}...")
    else:
        log(f"  âš  File test: {result2.get('error', 'No content')}")
    
    # Summary
    log(f"\n{'='*70}")
    log(f"TOOL CALLING STATUS")
    log(f"{'='*70}")
    log(f"\n  Agent created: {agent_id}")
    log(f"  Instance: {instance_id}")
    log(f"  Tools enabled: execute_code, read_file, write_file, bash")
    log(f"\n  Key Finding:")
    log(f"    Academic agents have NO tools enabled by default.")
    log(f"    Need to explicitly set 'allowedTools' in agent definition.")
    log(f"\n  To enable tools on existing agents:")
    log(f"    PUT /v1/agents/{{id}}")
    log(f"    {{\"allowedTools\": [\"execute_code\", \"read_file\", ...]}}")
    log(f"\n{'='*70}")

if __name__ == "__main__":
    main()

