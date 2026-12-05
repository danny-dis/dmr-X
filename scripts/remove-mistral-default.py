#!/usr/bin/env python3
"""Remove Mistral from default routing or lower its priority."""

import json
import requests
import subprocess
from pathlib import Path

GATEWAY_URL = "http://127.0.0.1:47113"
ADMIN_KEY = "05e724b540d7f34f745019ae9f5e1a76989d5f1b3dc5333d"
ENV_FILE = Path.home() / "Documents" / "projects" / "DMR-X" / ".env"

def log(msg):
    print(f"[{msg}]")

def get_mistral_provider_id():
    """Get Mistral provider ID."""
    resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
    providers = resp.json().get("providers", [])
    
    for p in providers:
        if p['name'] == 'mistral':
            return p['id'], p
    
    return None, None

def update_provider_priority(provider_id, new_priority):
    """Update provider priority via admin API."""
    resp = requests.patch(
        f"{GATEWAY_URL}/v1/admin/providers/{provider_id}",
        json={"priority": new_priority},
        headers={"X-API-Key": ADMIN_KEY, "Content-Type": "application/json"},
        timeout=10
    )
    if resp.status_code == 200:
        log(f"  ✓ Updated priority to {new_priority}")
        return True
    else:
        log(f"  ✗ Error: {resp.status_code} - {resp.text[:100]}")
        return False

def remove_from_allowlist():
    """Remove mistral from DMRX_PROVIDER_ALLOWLIST in .env."""
    if not ENV_FILE.exists():
        log(f"  ✗ .env file not found at {ENV_FILE}")
        return False
    
    content = ENV_FILE.read_text()
    
    # Find and replace the ALLOWLIST line
    lines = content.split('\n')
    new_lines = []
    modified = False
    
    for line in new_lines := lines:
        if line.startswith('DMRX_PROVIDER_ALLOWLIST='):
            # Remove mistral from the list
            providers = line.split('=')[1].split(',')
            providers = [p.strip() for p in providers if p.strip() != 'mistral']
            new_line = f"DMRX_PROVIDER_ALLOWLIST={','.join(providers)}"
            new_lines.append(new_line)
            modified = True
            log(f"  ✓ Removed mistral from ALLOWLIST")
        else:
            new_lines.append(line)
    
    if modified:
        ENV_FILE.write_text('\n'.join(new_lines))
        log(f"  ✓ Saved .env changes")
        return True
    else:
        log(f"  ✗ Could not find ALLOWLIST line")
        return False

def main():
    log("="*70)
    log("DMR-X Provider Configuration Update")
    log("="*70)
    
    print("\nOPTIONS:")
    print("1. Remove Mistral from default allowlist (recommended)")
    print("2. Lower Mistral priority to 0 (keep in allowlist but last preference)")
    print("3. View current provider priorities")
    
    choice = input("\nEnter choice (1-3) or 'q' to quit: ").strip()
    
    if choice == 'q':
        log("Cancelled")
        return
    
    if choice == '3':
        # Show current priorities
        log("\n[Current Provider Priorities]")
        resp = requests.get(f"{GATEWAY_URL}/v1/admin/providers", timeout=10)
        providers = resp.json().get("providers", [])
        
        working = [p for p in providers if p.get("is_healthy")]
        for p in sorted(working, key=lambda x: x.get("priority", 0), reverse=True)[:15]:
            star = "★" if p['name'] == 'mistral' else " "
            log(f"  {star} {p['name']:20} priority={p.get('priority', 0):3} tier={p['tier']}")
        return
    
    if choice == '1':
        if remove_from_allowlist():
            log("\n⚠️  RESTART REQUIRED")
            log("   Please restart the gateway for changes to take effect:")
            log("   cd ~/Documents/projects/DMR-X && bun apps/gateway/src/main.ts")
    
    elif choice == '2':
        provider_id, provider = get_mistral_provider_id()
        if provider_id:
            log(f"\n  Current Mistral priority: {provider.get('priority', 0)}")
            new_priority = input("  Enter new priority (0 = lowest): ").strip()
            if new_priority.isdigit():
                update_provider_priority(provider_id, int(new_priority))
                log("\n⚠️  RESTART MAY BE REQUIRED for priority changes to take effect")
        else:
            log("  ✗ Mistral provider not found")
    
    log("\n" + "="*70)

if __name__ == "__main__":
    main()
