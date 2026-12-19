// Entry point: configuration from environment variables, graceful shutdown.
import { DeliveryWorker } from "./delivery.ts";
import { Metrics } from "./metrics.ts";
import { createApp } from "./server.ts";
import { FileStore, MemoryStore } from "./store.ts";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required environment variable ${name}`);
  return v;
}

// SOURCE_SECRETS="github=abc123,stripe=def456"
function parseSecrets(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const [source, secret] = pair.split("=");
    if (!source || !secret) throw new Error(`bad SOURCE_SECRETS entry: ${pair}`);
    out[source.trim()] = secret.trim();
  }
  return out;
}

const metrics = new Metrics();
const store = process.env.STORE_PATH ? new FileStore(process.env.STORE_PATH) : new MemoryStore();
const worker = new DeliveryWorker(store, {
  destination: required("DESTINATION_URL"),
  maxAttempts: Number(process.env.MAX_ATTEMPTS ?? 8),
  baseDelayMs: Number(process.env.BASE_DELAY_MS ?? 1000),
  maxDelayMs: Number(process.env.MAX_DELAY_MS ?? 300_000),
  timeoutMs: Number(process.env.TIMEOUT_MS ?? 10_000),
  batchSize: Number(process.env.BATCH_SIZE ?? 20),
}, metrics);

const server = createApp({
  store,
  metrics,
  secrets: parseSecrets(required("SOURCE_SECRETS")),
  adminToken: required("ADMIN_TOKEN"),
});

const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`webhook-relay listening on :${port}`));
worker.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`${signal} received, draining`);
    worker.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
