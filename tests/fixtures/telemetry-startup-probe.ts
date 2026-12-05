// Fresh native process: observe real compiled package loads, never replace SDKs.
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return (server.address() as { port: number }).port;
}
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
  });
}
async function main() {
const mode = process.argv[2] ?? 'disabled';
const enableMetrics = mode === 'metrics' || mode === 'both';
const enableTracing = mode === 'tracing' || mode === 'both';
const loads: string[] = [];
plugin({
  name: 'telemetry-compiled-boundary-observer',
  setup(build) {
    build.onLoad({ filter: /telemetry[/\\]dist[/\\].*\.js$/ }, args => {
      loads.push(args.path);
      return { contents: readFileSync(args.path, 'utf8'), loader: 'js' };
    });

  },
});
// Use the actual native CommonJS cache, not a transformed/mock SDK module.
const heavy = () => Object.keys(require.cache).filter(p => /@opentelemetry[/\\](sdk-node|exporter-)/.test(p));
const requests: Array<{ path: string; body: string }> = [];
const collector = createServer(async (request, response) => {
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
  requests.push({ path: request.url!, body: Buffer.concat(chunks).toString() });
  response.setHeader('content-type', 'application/json'); response.end('{}');
});
const collectorPort = await listen(collector);
const reservation = createServer(); const metricsPort = await listen(reservation); await close(reservation);
process.env.OTEL_EXPORTER_PROMETHEUS_HOST = '127.0.0.1';
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collectorPort}`;
process.env.OTEL_TRACES_EXPORTER = 'otlp';
process.env.OTEL_METRICS_EXPORTER = 'otlp';
process.env.OTEL_LOGS_EXPORTER = 'otlp';
const startedAt = performance.now();
const api = await import('../../services/telemetry/dist/index.js');
const importedMs = performance.now() - startedAt;
const importedHeavy = heavy();
if (importedHeavy.length) {
  console.log(JSON.stringify({ mode, importedMs, loads, importedHeavy }));
  await close(collector);
  assert.deepEqual(importedHeavy, [], 'public compiled index must not eagerly load SDK/exporters');
}
const service = new api.TelemetryService({ enableMetrics, enableTracing, metricsPort, otlpEndpoint: `http://127.0.0.1:${collectorPort}/v1/traces` });
let scrape = '';
try {
  await Promise.all([service.start(), service.start()]);
  assert.equal(service.isStarted(), true);
  service.recordRequest({ providerId: 'owned', modelId: 'owned', modality: 'text', statusCode: 200 });
  service.recordHealth({ providerId: 'owned', healthy: true });
  if (enableMetrics) {
    const otel = await import('../../services/telemetry/node_modules/@opentelemetry/api/build/src/index.js');
    otel.metrics.getMeter('owned-positive-control').createCounter('owned_counter').add(7);
    scrape = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
    assert.match(scrape, /owned_counter[^\n]* 7/);
  } else {
    await assert.rejects(fetch(`http://127.0.0.1:${metricsPort}/metrics`));
  }
  api.tracer.startSpan('owned-enabled-control').end();
} finally {
  await Promise.all([service.shutdown(), service.shutdown()]);
  await close(collector);
}
assert.equal(service.isStarted(), false);
await assert.rejects(fetch(`http://127.0.0.1:${metricsPort}/metrics`));
const portCheck = createServer();
await new Promise<void>((resolve, reject) => { portCheck.once('error', reject); portCheck.listen(metricsPort, '127.0.0.1', resolve); });
await close(portCheck);
const loadedHeavy = heavy();
assert.equal(loadedHeavy.length > 0, enableMetrics || enableTracing);
assert.equal(requests.filter(request => request.path === '/v1/traces').length > 0, enableTracing);
assert(requests.every(request => request.path === '/v1/traces'), 'disabled/default signals must not send metrics/logs');
assert(loads.some(p => /telemetry[/\\]dist[/\\]index\.js$/.test(p)), 'actual compiled index observed');
console.log(JSON.stringify({ mode, importedMs, loads, importedHeavy, heavy: loadedHeavy, metricsPort, collectorPort, requests, scrape, closed: true }));
}
main().catch(error => { console.error(error); process.exit(1); });
