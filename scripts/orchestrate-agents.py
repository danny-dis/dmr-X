#!/usr/bin/env python3
"""Use DMR-X agents to build GitHub project dashboard."""

import json
import requests
import time
from datetime import datetime

GATEWAY_URL = "http://127.0.0.1:47113"
GITHUB_TOKEN = ""  # Set if needed

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def get_agents():
    """Get list of available agents."""
    resp = requests.get(f"{GATEWAY_URL}/v1/agents?limit=50", timeout=10)
    data = resp.json()
    return data.get("items", [])

def assign_task_to_agent(agent_id, task_description, agent_name=""):
    """Assign a task to an agent via the gateway."""
    payload = {
        "message": task_description,
        "context": {
            "project": "github-dashboard",
            "timestamp": datetime.now().isoformat()
        }
    }
    
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/agents/{agent_id}/chat",
            json=payload,
            headers={"Content-Type": "application/json"},
            timeout=60
        )
        if resp.status_code == 200:
            result = resp.json()
            response_text = result.get("response", {}).get("content", "")[:200]
            log(f"  ✓ Agent '{agent_name}' responded: {response_text}...")
            return True, result
        else:
            log(f"  ✗ Agent '{agent_name}' error {resp.status_code}: {resp.text[:100]}")
            return False, resp.text
    except Exception as e:
        log(f"  ✗ Agent '{agent_name}' exception: {e}")
        return False, str(e)

def main():
    log("="*70)
    log("DMR-X Agent Orchestration: GitHub Dashboard Builder")
    log(f"Time: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    log("="*70)
    
    # Get available agents
    log("\n[STEP 1] Discovering available agents...")
    agents = get_agents()
    log(f"  Found {len(agents)} agents")
    
    # Select relevant agents for dashboard building
    dashboard_agents = []
    for agent in agents:
        name = agent.get("name", "").lower()
        if any(kw in name for kw in ["engineer", "developer", "frontend", "ui", "dashboard", "web", "design"]):
            dashboard_agents.append(agent)
    
    log(f"\n  Selected {len(dashboard_agents)} agents for dashboard task:")
    for agent in dashboard_agents[:5]:
        log(f"    - {agent.get('name', 'unknown')}")
    
    if not dashboard_agents:
        # Fallback to first few agents
        dashboard_agents = agents[:3]
        log(f"\n  Using first {len(dashboard_agents)} agents as fallback")
    
    # Task descriptions for different aspects
    tasks = [
        ("dashboard-architecture", "Design architecture for a GitHub projects monitoring dashboard showing repos, commits, PRs, issues"),
        ("frontend-components", "Create React components for repo cards, commit timeline, progress bars"),
        ("api-integration", "Build API service to fetch GitHub data using DMR-X gateway"),
        ("realtime-updates", "Implement WebSocket or SSE for real-time updates"),
    ]
    
    results = []
    for i, (task_name, task_desc) in enumerate(tasks):
        log(f"\n[STEP {i+2}] Assigning task: {task_name}")
        
        # Distribute tasks across agents
        agent_idx = i % len(dashboard_agents)
        agent = dashboard_agents[agent_idx]
        agent_id = agent.get("id")
        agent_label = agent.get("humanName", agent.get("name", "unknown"))
        
        success, result = assign_task_to_agent(agent_id, task_desc, agent_label)
        results.append({
            "task": task_name,
            "agent": agent_label,
            "success": success,
            "result": result
        })
    
    # Summary
    log("\n" + "="*70)
    log("ORCHESTRATION SUMMARY")
    log("="*70)
    
    for r in results:
        status = "✓" if r["success"] else "✗"
        log(f"  {status} {r['task']}: {r['agent']}")
    
    successes = sum(1 for r in results if r["success"])
    log(f"\nTotal: {successes}/{len(results)} tasks completed")
    log("="*70)

if __name__ == "__main__":
    main()
