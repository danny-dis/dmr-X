#!/usr/bin/env python3
"""
Convert agency-agents repository to DMR-X JSON format and bulk import.
Clones repo if needed, parses markdown frontmatter, creates agents.
"""

import json
import os
import re
import requests
import time
from pathlib import Path
from datetime import datetime

# Configuration
AGENTS_REPO = Path.home() / "Documents" / "projects" / "agency-agents"
DMRX_GW = "http://127.0.0.1:47113"
API_KEY = os.environ.get("DMRX_MCP_AGENT_API_KEY", "")
OUTPUT_DIR = Path.home() / "Documents" / "DMR-X-agents-import"

def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}")

def parse_frontmatter(md_content):
    """Parse YAML-like frontmatter from markdown."""
    fm = {}
    content = md_content.strip()
    
    # Check for --- frontmatter
    if content.startswith("---"):
        end_idx = content.find("---", 3)
        if end_idx > 0:
            fm_text = content[3:end_idx].strip()
            content = content[end_idx+3:].strip()
            
            for line in fm_text.split('\n'):
                line = line.strip()
                if ':' in line:
                    key, _, value = line.partition(':')
                    key = key.strip()
                    value = value.strip().strip('"').strip("'")
                    fm[key] = value
    
    return fm, content

def categorize_agent(filepath):
    """Determine category based on file path."""
    parts = filepath.parts
    for i, part in enumerate(parts):
        if part in ['engineering', 'academic', 'design', 'finance', 
                    'marketing', 'sales', 'support', 'strategy',
                    'healthcare', 'gis', 'security', 'testing',
                    'product', 'project-management', 'game-development',
                    'paid-media', 'integrations', 'spatial-computing',
                    'specialized', 'examples']:
            return part
    return 'general'

def get_icon(emoji_str):
    """Extract emoji from frontmatter or return default."""
    if emoji_str:
        # Try to get first emoji character
        emojis = re.findall(r'[\U00010000-\U0010ffff]', emoji_str)
        if emojis:
            return emojis[0]
    return "ðŸ¤–"

def convert_to_dmrx_agent(filepath, fm, content):
    """Convert agency-agent markdown to DMR-X agent format."""
    category = categorize_agent(filepath)
    name = fm.get('name', filepath.stem).replace('-', '-').lower()
    human_name = fm.get('name', filepath.stem)
    description = fm.get('description', '')[:200]
    emoji = fm.get('emoji', '')
    icon = get_icon(emoji)
    
    # Build system prompt from content (first 4000 chars)
    system_prompt = content[:4000].strip()
    
    return {
        "name": name,
        "humanName": human_name,
        "description": description,
        "systemPrompt": system_prompt,
        "category": category,
        "tags": [category, "agency-agent"],
        "icon": icon,
        "modelTier": "auto",
        "allowedTools": [],  # Will be enabled per agent type
        "visibility": "private"
    }

def import_agents(agents, batch_size=10, delay=0.5):
    """Import agents to DMR-X gateway in batches."""
    headers = {
        "Content-Type": "application/json",
        "X-API-Key": API_KEY
    }
    
    results = {"success": [], "failed": [], "existing": []}
    total = len(agents)
    
    log(f"\nImporting {total} agents to {DMRX_GW}...")
    log(f"Batch size: {batch_size}, Delay: {delay}s\n")
    
    for i, agent in enumerate(agents, 1):
        try:
            resp = requests.post(
                f"{DMRX_GW}/v1/agents",
                headers=headers,
                json=agent,
                timeout=30
            )
            
            if resp.status_code in [200, 201]:
                data = resp.json()
                results["success"].append({
                    "name": agent["name"],
                    "id": data.get("id"),
                    "category": agent.get("category")
                })
                log(f"  [{i:3}/{total}] âœ“ {agent['humanName']} ({agent['category']})")
            elif resp.status_code == 409:
                results["existing"].append(agent["name"])
                log(f"  [{i:3}/{total}] ~ {agent['humanName']} (already exists)")
            else:
                results["failed"].append({
                    "name": agent["name"],
                    "error": resp.text[:100]
                })
                log(f"  [{i:3}/{total}] âœ— {agent['humanName']}: {resp.status_code}")
                
        except Exception as e:
            results["failed"].append({
                "name": agent["name"],
                "error": str(e)[:100]
            })
            log(f"  [{i:3}/{total}] âœ— {agent['humanName']}: {e}")
        
        # Rate limiting
        if i % batch_size == 0:
            log(f"    ... batch complete, waiting...")
            time.sleep(delay * batch_size)
    
    return results

def main():
    log("="*70)
    log("AGENCY-AGENTS IMPORT TO DMR-X")
    log("="*70)
    
    # Check if repo exists
    if not AGENTS_REPO.exists():
        log(f"\nCloning agency-agents repository...")
        import subprocess
        subprocess.run([
            "git", "clone", 
            "https://github.com/msitarzewski/agency-agents.git",
            str(AGENTS_REPO)
        ], check=True)
        log(f"  âœ“ Cloned to {AGENTS_REPO}")
    
    # Find all markdown files
    md_files = list(AGENTS_REPO.rglob("*.md"))
    # Exclude README and CONTRIBUTING files
    md_files = [f for f in md_files if f.name not in ['README.md', 'CONTRIBUTING.md', 'PULL_REQUEST_TEMPLATE.md']]
    
    log(f"\nFound {len(md_files)} agent definitions")
    
    # Create output directory
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    
    # Convert all agents
    agents = []
    conversions = []
    
    for filepath in md_files:
        try:
            content = filepath.read_text(encoding='utf-8')
            fm, body = parse_frontmatter(content)
            
            if fm.get('name'):  # Only convert if has frontmatter
                agent = convert_to_dmrx_agent(filepath, fm, body)
                agents.append(agent)
                conversions.append({
                    "source": str(filepath.relative_to(AGENTS_REPO)),
                    "name": agent["name"],
                    "category": agent["category"]
                })
        except Exception as e:
            log(f"  âš  Skipped {filepath.name}: {e}")
    
    log(f"\nConverted {len(agents)} agents")
    
    # Save converted agents to JSON
    output_file = OUTPUT_DIR / "converted-agents.json"
    with open(output_file, 'w') as f:
        json.dump(conversions, f, indent=2)
    log(f"Saved conversion manifest to {output_file}")
    
    # Import to DMR-X
    results = import_agents(agents)
    
    # Summary
    log(f"\n{'='*70}")
    log(f"IMPORT RESULTS")
    log(f"{'='*70}")
    log(f"\n  Total processed: {len(agents)}")
    log(f"  Successfully imported: {len(results['success'])}")
    log(f"  Already existed: {len(results['existing'])}")
    log(f"  Failed: {len(results['failed'])}")
    
    if results['failed']:
        log(f"\nFailed agents:")
        for f in results['failed'][:5]:
            log(f"  - {f['name']}: {f['error']}")
    
    # Show by category
    log(f"\nImports by Category:")
    categories = {}
    for s in results['success']:
        cat = s.get('category', 'unknown')
        categories[cat] = categories.get(cat, 0) + 1
    for cat, count in sorted(categories.items()):
        log(f"  {cat:20} {count}")
    
    log(f"\n{'='*70}")
    log(f"COMPLETE")
    log(f"{'='*70}")

if __name__ == "__main__":
    main()

