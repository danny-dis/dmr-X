#!/usr/bin/env python3
"""Bulk import agency agents into DMR-X."""

import json
import os
import requests
import time
from pathlib import Path

AGENTS_DIR = Path("C:/Users/pc/Documents/DMR-X-agents-import")
GATEWAY_URL = "http://127.0.0.1:47113"

def create_agent(agent_data):
    """Create a single agent via DMR-X API."""
    payload = {
        "name": agent_data["name"],
        "humanName": agent_data.get("humanName", agent_data["name"]),
        "description": agent_data.get("description", ""),
        "systemPrompt": agent_data.get("systemPrompt", ""),
        "modelTier": agent_data.get("modelTier", "auto"),
        "tags": agent_data.get("tags", []),
        "category": agent_data.get("category", "general"),
        "icon": agent_data.get("icon", "🤖")
    }
    
    try:
        resp = requests.post(
            f"{GATEWAY_URL}/v1/agents",
            json=payload,
            headers={"Content-Type": "application/json"},
            timeout=10
        )
        if resp.status_code in [200, 201]:
            return True, resp.json()
        else:
            return False, resp.text[:200]
    except Exception as e:
        return False, str(e)

def main():
    agents = list(AGENTS_DIR.glob("*.json"))
    total = len(agents)
    print(f"\n{'='*50}")
    print(f"Importing {total} agents to DMR-X")
    print(f"Gateway: {GATEWAY_URL}")
    print(f"{'='*50}\n")
    
    success = 0
    failed = []
    
    for i, agent_file in enumerate(agents[:5], 1):  # Import first 5 for testing
        with open(agent_file) as f:
            data = json.load(f)
        
        print(f"[{i}/{min(total,5)}] Importing: {data.get('name', agent_file.stem)}")
        ok, result = create_agent(data)
        
        if ok:
            success += 1
            print(f"  ✓ Success: {data.get('name', agent_file.stem)}")
        else:
            failed.append((data.get('name', agent_file.stem), result))
            print(f"  ✗ Failed: {result[:100]}")
        
        time.sleep(0.5)  # Rate limiting
    
    print(f"\n{'='*50}")
    print(f"Results: {success} succeeded, {len(failed)} failed")
    if failed:
        print("\nFailed agents:")
        for name, err in failed[:5]:
            print(f"  - {name}: {err[:80]}")
    print(f"{'='*50}\n")

if __name__ == "__main__":
    main()
