# Restart DMR-X Gateway
# This will stop the current gateway and start a new one with updated config

echo "=== Stopping DMR-X Gateway ==="
powershell -Command "Stop-Process -Id 11644 -Force" 2>&1 || taskkill //F //PID 11644 2>&1

sleep 2

echo "=== Starting DMR-X Gateway ==="
cd ~/Documents/projects/DMR-X
nohup bun apps/gateway/src/main.ts > gateway.log 2>&1 &

echo "Waiting for gateway to start..."
sleep 5

echo "=== Checking Health ==="
curl -s http://127.0.0.1:47113/health

echo ""
echo "=== Testing Routing (Mistral should be excluded) ==="
for i in 1 2 3; do
  curl -s -X POST http://127.0.0.1:47113/v1/chat/completions \
    -H "Content-Type: application/json" \
    -d "{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"Test $i\"}],\"max_tokens\":10}" \
    | grep -o '"model":"[^"]*"'
done
