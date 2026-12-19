import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { DeliveryWorker, backoffDelay, isRetryable, type Fetch } from "../src/delivery.ts";
import { Metrics } from "../src/metrics.ts";
import { createApp } from "../src/server.ts";
import { SIGNATURE_HEADER, sign, verify } from "../src/signature.ts";
import { MemoryStore, type RelayEvent } from "../src/store.ts";

const SECRET = "test-secret";
const NOW_S = 1_797_000_000;

describe("signatures", () => {
  const body = '{"order":42}';
  test("valid signature verifies", () => {
    assert.deepEqual(verify(SECRET, body, sign(SECRET, body, NOW_S), NOW_S), { ok: true, timestamp: NOW_S });
  });
  test("tampered body, wrong secret, old timestamp and garbage are rejected", () => {
    const header = sign(SECRET, body, NOW_S);
    assert.deepEqual(verify(SECRET, '{"order":43}', header, NOW_S), { ok: false, reason: "mismatch" });
    assert.deepEqual(verify("other", body, header, NOW_S), { ok: false, reason: "mismatch" });
    assert.deepEqual(verify(SECRET, body, header, NOW_S + 301), { ok: false, reason: "expired" });
    assert.deepEqual(verify(SECRET, body, "t=abc,v1=zz", NOW_S), { ok: false, reason: "malformed" });
    assert.deepEqual(verify(SECRET, body, undefined, NOW_S), { ok: false, reason: "missing" });
  });
});

describe("backoff", () => {
  const opts = { baseDelayMs: 1000, maxDelayMs: 60_000 };
  test("ceiling doubles per attempt and is capped", () => {
    const top = () => 0.999999;
    assert.equal(backoffDelay(1, opts, top), 999);
    assert.equal(backoffDelay(3, opts, top), 3999);
    assert.equal(backoffDelay(10, opts, top), 59_999);
    assert.equal(backoffDelay(10, opts, () => 0), 0); // full jitter
  });
  test("only timeouts, rate limits and server errors are retried", () => {
    assert.deepEqual([408, 429, 500, 503, 400, 401, 404, 422].map(isRetryable), [true, true, true, true, false, false, false, false]);
  });
});

function pending(id: string, t: number): RelayEvent {
  return { id, source: "shop", body: "{}", receivedAt: t, status: "pending", attempts: 0, nextAttemptAt: t };
}

describe("delivery worker", () => {
  const opts = { destination: "http://dest.test/hook", maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000, timeoutMs: 1000, batchSize: 10 };

  test("retries a failing destination, then dead-letters it", async () => {
    let clock = 0;
    const store = new MemoryStore();
    store.insertIfAbsent(pending("e1", 0));
    const calls: string[] = [];
    const failing: Fetch = async (url, init) => {
      calls.push(`${url} ${(init.headers as Record<string, string>)["x-relay-event-id"]}`);
      return { ok: false, status: 503 };
    };
    const metrics = new Metrics();
    const worker = new DeliveryWorker(store, opts, metrics, failing, () => clock, () => 0.5);

    await worker.tick();
    assert.equal(store.get("e1")?.attempts, 1);
    assert.equal(store.get("e1")?.nextAttemptAt, 500); // 0.5 * 1000
    assert.equal(await worker.tick(), 0, "not due yet");

    clock = 500;
    await worker.tick();
    clock = 10_000;
    await worker.tick();
    const e = store.get("e1")!;
    assert.equal(e.status, "dead");
    assert.equal(e.attempts, 3);
    assert.equal(e.lastError, "HTTP 503");
    assert.equal(calls.length, 3);
    assert.equal(metrics.counter("relay_deliveries_total", { result: "retry" }), 2);
    assert.equal(metrics.counter("relay_deliveries_total", { result: "dead_letter" }), 1);
  });

  test("a 4xx rejection is dead-lettered immediately; network errors are retried", async () => {
    const store = new MemoryStore();
    store.insertIfAbsent(pending("bad", 0));
    store.insertIfAbsent(pending("flaky", 0));
    const fetchFn: Fetch = async (_url, init) => {
      const id = (init.headers as Record<string, string>)["x-relay-event-id"];
      if (id === "bad") return { ok: false, status: 422 };
      throw new TypeError("fetch failed");
    };
    await new DeliveryWorker(store, opts, new Metrics(), fetchFn, () => 0, () => 0).tick();
    assert.equal(store.get("bad")?.status, "dead");
    assert.equal(store.get("flaky")?.status, "pending");
    assert.match(store.get("flaky")?.lastError ?? "", /fetch failed/);
  });

  test("success marks the event delivered and records latency", async () => {
    const store = new MemoryStore();
    store.insertIfAbsent(pending("ok", 0));
    const metrics = new Metrics();
    await new DeliveryWorker(store, opts, metrics, async () => ({ ok: true, status: 200 }), () => 2000).tick();
    assert.equal(store.get("ok")?.status, "delivered");
    assert.match(metrics.render(), /relay_delivery_latency_seconds_bucket\{le="2.5"\} 1/);
  });
});

describe("HTTP API", () => {
  const store = new MemoryStore();
  const metrics = new Metrics();
  const server = createApp({ store, metrics, secrets: { shop: SECRET }, adminToken: "admin", now: () => NOW_S * 1000 });
  let base = "";

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/hooks/shop`, { method: "POST", body, headers: { [SIGNATURE_HEADER]: sign(SECRET, body, NOW_S), ...headers } });

  test("accepts a signed event once per idempotency key", async () => {
    const first = await post('{"order":1}', { "idempotency-key": "order-1" });
    assert.equal(first.status, 202);
    const again = await post('{"order":1}', { "idempotency-key": "order-1" });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { id: "order-1", duplicate: true });

    const status = await (await fetch(`${base}/events/order-1`)).json();
    assert.equal(status.status, "pending");
    assert.equal(status.body, undefined, "payload is not echoed");
  });

  test("rejects bad signatures, unknown sources and non-JSON", async () => {
    const forged = await fetch(`${base}/hooks/shop`, { method: "POST", body: "{}", headers: { [SIGNATURE_HEADER]: sign("wrong", "{}", NOW_S) } });
    assert.equal(forged.status, 401);
    assert.equal((await fetch(`${base}/hooks/nope`, { method: "POST", body: "{}" })).status, 404);
    assert.equal((await post("not json")).status, 400);
    assert.match(await (await fetch(`${base}/metrics`)).text(), /relay_rejected_total\{reason="mismatch",source="shop"\} 1/);
  });

  test("dead letters can be listed and replayed with the admin token only", async () => {
    store.insertIfAbsent({ ...pending("dead-1", 0), status: "dead", attempts: 8, lastError: "HTTP 500" });
    const list = await (await fetch(`${base}/dead-letters`)).json();
    assert.deepEqual(list.map((e: RelayEvent) => e.id), ["dead-1"]);

    assert.equal((await fetch(`${base}/dead-letters/dead-1/replay`, { method: "POST" })).status, 401);
    const ok = await fetch(`${base}/dead-letters/dead-1/replay`, { method: "POST", headers: { authorization: "Bearer admin" } });
    assert.equal(ok.status, 202);
    assert.equal(store.get("dead-1")?.status, "pending");
    assert.equal(store.get("dead-1")?.attempts, 0);
    const twice = await fetch(`${base}/dead-letters/dead-1/replay`, { method: "POST", headers: { authorization: "Bearer admin" } });
    assert.equal(twice.status, 409);
  });
});
