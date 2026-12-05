#!/usr/bin/env python3
"""Convert Agency Agents markdown files to DMR-X agent definitions."""

import os
import re
import json
from pathlib import Path

AGENTS_DIR = Path("C:/Users/pc/Documents/projects/agency-agents")
OUTPUT_DIR = Path("C:/Users/pc/Documents/DMR-X-agents-import")

print(f"Scanning: {AGENTS_DIR}")
print(f"Exists: {AGENTS_DIR.exists()}")
print(f"Contents: {list(AGENTS_DIR.iterdir())[:5]}")

def parse_agent_md(filepath):
    """Parse an agent markdown file and extract definition."""
    content = filepath.read_text(encoding='utf-8')
    
    # Extract frontmatter
    name_match = re.search(r'^---\s*\nname:\s*(.+?)\s*\n', content)
    desc_match = re.search(r'^---\s*\n.*?description:\s*(.+?)\s*\n', content, re.DOTALL)
    color_match = re.search(r'^---\s*\n.*?color:\s*(.+?)\s*\n', content, re.DOTALL)
    emoji_match = re.search(r'^---\s*\n.*?emoji:\s*(.+?)\s*\n', content, re.DOTALL)
    
    name = name_match.group(1).strip() if name_match else filepath.stem.replace('-', ' ').title()
    description = desc_match.group(1).strip() if desc_match else ""
    color = color_match.group(1).strip() if color_match else "blue"
    emoji = emoji_match.group(1).strip() if emoji_match else "🤖"
    
    # Extract system prompt (everything after the first --- block)
    body_match = re.search(r'^---\s*\n.*?\n---\s*\n(.*)', content, re.DOTALL)
    system_prompt = body_match.group(1).strip() if body_match else content
    
    # Clean up system prompt - remove the initial headers we already extracted
    system_prompt = re.sub(r'^#.*?\n\n', '', system_prompt, count=1)
    
    return {
        "name": filepath.stem,
        "humanName": name,
        "description": description,
        "systemPrompt": system_prompt[:50000],  # Cap at 50k chars
        "modelTier": "auto",
        "tags": [filepath.parent.name, "agency-agent"],
        "category": filepath.parent.name,
        "icon": emoji
    }

def main():
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    
    agents = []
    for md_file in AGENTS_DIR.rglob("*.md"):
        if md_file.name.startswith("."):
            continue
        try:
            agent = parse_agent_md(md_file)
            agents.append(agent)
            
            # Save individual JSON
            out_path = OUTPUT_DIR / f"{agent['name']}.json"
            out_path.write_text(json.dumps(agent, indent=2), encoding='utf-8')
        except Exception as e:
            print(f"Error parsing {md_file}: {e}")
    
    # Save manifest
    manifest = {
        "total": len(agents),
        "agents": [a["name"] for a in agents]
    }
    (OUTPUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2))
    
    # Print summary
    print(f"\nConverted {len(agents)} agents to DMR-X format")
    print(f"Output directory: {OUTPUT_DIR}")
    
    # Group by category
    categories = {}
    for agent in agents:
        cat = agent.get("category", "unknown")
        if cat not in categories:
            categories[cat] = []
        categories[cat].append(agent["name"])
    
    print("\nAgents by category:")
    for cat, names in sorted(categories.items()):
        print(f"  {cat}: {len(names)} agents")
        for name in names[:3]:
            print(f"    - {name}")
        if len(names) > 3:
            print(f"    ... and {len(names)-3} more")

if __name__ == "__main__":
    main()
