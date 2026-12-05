#!/usr/bin/env python3
"""Kill all node processes and restart servers."""

import subprocess
import time
import sys

def kill_node_processes():
    """Kill all node.exe processes."""
    print("Killing all node processes...")
    try:
        result = subprocess.run(
            ["taskkill", "/F", "/IM", "node.exe"],
            capture_output=True,
            text=True
        )
        print(result.stdout)
        if result.stderr:
            print(result.stderr)
    except Exception as e:
        print(f"Error killing nodes: {e}")

def wait_for_port(port, timeout=10):
    """Wait for port to be free."""
    import socket
    start = time.time()
    while time.time() - start < timeout:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(('127.0.0.1', port)) != 0:
                return True
        time.sleep(0.5)
    return False

def main():
    kill_node_processes()
    print("\nWaiting for ports to clear...")
    wait_for_port(47113, 5)
    wait_for_port(47200, 5)
    print("Ports cleared!")
    
    # Restart gateway
    print("\nStarting DMR-X Gateway...")
    gw = subprocess.Popen(
        ["bun", "apps/gateway/src/main.ts"],
        cwd=r"C:\Users\pc\Documents\projects\DMR-X",
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE
    )
    print(f"Gateway PID: {gw.pid}")
    time.sleep(3)
    
    # Start dashboard
    print("\nStarting Dashboard Server...")
    dash = subprocess.Popen(
        ["node", "dmr-x-dashboard-server.mjs"],
        cwd=r"C:\Users\pc\Documents\projects",
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE
    )
    print(f"Dashboard PID: {dash.pid}")
    time.sleep(2)
    
    # Test
    import urllib.request
    import json
    
    print("\nTesting...")
    try:
        resp = urllib.request.urlopen("http://127.0.0.1:47113/health", timeout=5)
        print(f"Gateway: {resp.status} OK")
    except Exception as e:
        print(f"Gateway error: {e}")
    
    try:
        resp = urllib.request.urlopen("http://127.0.0.1:47200/api/agents", timeout=5)
        data = json.loads(resp.read())
        print(f"Dashboard: {len(data.get('agents', []))} agents loaded")
    except Exception as e:
        print(f"Dashboard error: {e}")

if __name__ == "__main__":
    main()
