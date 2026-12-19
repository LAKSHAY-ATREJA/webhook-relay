// HTTP API (node:http, no framework).
//
//   POST /hooks/:source               receive a signed webhook (202 accepted / 200 duplicate)
//   GET  /events/:id                  delivery status of one event
//   GET  /dead-letters                events that exhausted their retries
//   POST /dead-letters/:id/replay     put a dead event back in the queue (needs admin token)
//   GET  /metrics                     Prometheus metrics
//   GET  /health
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Metrics } from "./metrics.ts";
import { SIGNATURE_HEADER, verify } from "./signature.ts";
import type { RelayEvent, Store } from "./store.ts";

export interface AppDeps {
  store: Store;
  metrics: Metrics;
  secrets: Record<string, string>;  // per-source signing secrets
  adminToken: string;
  maxBodyBytes?: number;
  now?: () => number;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  const text = type === "application/json" ? JSON.stringify(body) : String(body);
  res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "payload too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function publicView(e: RelayEvent) {
  const { body: _body, ...rest } = e; // never echo payloads back
  return rest;
}

export function createApp(deps: AppDeps): Server {
  const now = deps.now ?? Date.now;
  const maxBody = deps.maxBodyBytes ?? 1_000_000;

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { status: "ok" });
    if (req.method === "GET" && url.pathname === "/metrics") return send(res, 200, deps.metrics.render(), "text/plain; version=0.0.4");

    if (req.method === "POST" && parts[0] === "hooks" && parts.length === 2) {
      const source = parts[1]!;
      const secret = deps.secrets[source];
      if (!secret) throw new HttpError(404, "unknown source");
      const body = await readBody(req, maxBody);
      const check = verify(secret, body, req.headers[SIGNATURE_HEADER] as string | undefined, Math.floor(now() / 1000));
      if (!check.ok) {
        deps.metrics.inc("relay_rejected_total", { source, reason: check.reason });
        throw new HttpError(401, `signature ${check.reason}`);
      }
      try {
        JSON.parse(body);
      } catch {
        throw new HttpError(400, "body must be JSON");
      }
      const id = (req.headers["idempotency-key"] as string | undefined)?.slice(0, 200) || randomUUID();
      const t = now();
      const event: RelayEvent = { id, source, body, receivedAt: t, status: "pending", attempts: 0, nextAttemptAt: t };
      const inserted = deps.store.insertIfAbsent(event);
      deps.metrics.inc("relay_received_total", { source, duplicate: String(!inserted) });
      return send(res, inserted ? 202 : 200, { id, duplicate: !inserted });
    }

    if (req.method === "GET" && parts[0] === "events" && parts.length === 2) {
      const e = deps.store.get(parts[1]!);
      if (!e) throw new HttpError(404, "event not found");
      return send(res, 200, publicView(e));
    }

    if (req.method === "GET" && url.pathname === "/dead-letters") {
      return send(res, 200, deps.store.byStatus("dead").map(publicView));
    }

    if (req.method === "POST" && parts[0] === "dead-letters" && parts[2] === "replay" && parts.length === 3) {
      const auth = req.headers.authorization ?? "";
      if (!safeEqual(auth, `Bearer ${deps.adminToken}`)) throw new HttpError(401, "admin token required");
      const e = deps.store.get(parts[1]!);
      if (!e) throw new HttpError(404, "event not found");
      if (e.status !== "dead") throw new HttpError(409, `event is ${e.status}, not dead`);
      deps.store.update({ ...e, status: "pending", attempts: 0, nextAttemptAt: now() });
      deps.metrics.inc("relay_replays_total");
      return send(res, 202, { id: e.id, status: "pending" });
    }

    throw new HttpError(404, "not found");
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      console.error(err);
      send(res, 500, { error: "internal error" });
    });
  });
}
