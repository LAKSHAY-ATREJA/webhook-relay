# webhook-relay

A small, production-minded service that **receives webhooks, verifies them, and delivers them reliably** to an internal endpoint. Written in TypeScript on Node's standard library only: no web framework and zero runtime dependencies.

It deals with the failures that appear once webhooks run in production. Senders retry, so duplicates arrive. Receivers go down, so deliveries have to be retried without hammering them. Attackers replay or forge requests. And someone needs to see what failed and replay it.

```
 sender ──POST /hooks/:source──▶  verify HMAC + timestamp ──▶ idempotent insert ──▶ store
                                     │ 401 if forged/expired        │ 200 if duplicate
                                                                     ▼
                                    delivery worker ── POST ──▶ destination
                                     │ 2xx → delivered
                                     │ 408/429/5xx/network → retry (exp. backoff + full jitter)
                                     │ other 4xx or max attempts → dead-letter
                                     ▼
                         GET /dead-letters · POST /dead-letters/:id/replay · GET /metrics
```

## Features

| Concern | How it is handled |
|---|---|
| Authenticity | HMAC-SHA256 over `timestamp.body`, `t=…,v1=…` header, constant-time comparison |
| Replay attacks | Signed timestamp must be within ±5 minutes |
| Duplicates | `Idempotency-Key` header: first request returns `202`, repeats return `200 {duplicate:true}` |
| Unreliable receivers | Exponential backoff with full jitter, capped; per-request timeout |
| Poison messages | Non-retryable 4xx goes straight to dead-letter; others after `MAX_ATTEMPTS` |
| Recovery | Dead letters listed via API and replayed with an admin bearer token |
| Observability | Prometheus counters (received, rejected by reason, retries, dead letters) and a delivery-latency histogram |
| Safety | Body size limit, payloads never echoed back by the status API, graceful shutdown on SIGTERM |
| Persistence | In-memory store, optional atomic JSON snapshot (`STORE_PATH`), behind a `Store` interface ready for a database |

## Run it

Requires Node 22.18+, which runs TypeScript directly, so there is no build step.

```bash
cp .env.example .env    # then edit
export $(grep -v '^#' .env | xargs)
npm start
```

Or with Docker:

```bash
docker build -t webhook-relay .
docker run -p 8080:8080 -e DESTINATION_URL=https://example.internal/hook \
  -e SOURCE_SECRETS=shop=change-me -e ADMIN_TOKEN=change-me webhook-relay
```

### Sending a signed webhook

```bash
BODY='{"event":"order.created","id":7}'
SIG=$(node --input-type=module -e "import {sign} from './src/signature.ts'; \
  console.log(sign('change-me', process.argv[1], Math.floor(Date.now()/1000)))" "$BODY")

curl -X POST localhost:8080/hooks/shop -H "x-relay-signature: $SIG" \
  -H 'idempotency-key: order-7' -d "$BODY"
# {"id":"order-7","duplicate":false}   (202)
```

Output from a local run whose destination was unreachable (`MAX_ATTEMPTS=2`):

```
POST same key again          → {"id":"order-7","duplicate":true}   [200]
POST forged signature        → {"error":"signature malformed"}     [401]
GET  /events/order-7         → {"status":"dead","attempts":2,"lastError":"TypeError: fetch failed",...}
GET  /metrics
relay_deliveries_total{result="dead_letter"} 1
relay_deliveries_total{result="retry"} 1
relay_received_total{duplicate="false",source="demo"} 1
relay_received_total{duplicate="true",source="demo"} 1
relay_rejected_total{reason="malformed",source="demo"} 1
```

## API

| Method | Path | Description |
|---|---|---|
| `POST` | `/hooks/:source` | Receive a signed JSON webhook from a configured source |
| `GET` | `/events/:id` | Delivery status (attempts, last error, next attempt) |
| `GET` | `/dead-letters` | Events that will not be retried automatically |
| `POST` | `/dead-letters/:id/replay` | Re-queue a dead event (`Authorization: Bearer $ADMIN_TOKEN`) |
| `GET` | `/metrics` | Prometheus text format |
| `GET` | `/health` | Liveness |

## Configuration

| Variable | Default | |
|---|---|---|
| `DESTINATION_URL` | required | Where events are forwarded |
| `SOURCE_SECRETS` | required | `source=secret,source2=secret2` |
| `ADMIN_TOKEN` | required | Bearer token for replay |
| `MAX_ATTEMPTS` | 8 | Including the first try |
| `BASE_DELAY_MS` / `MAX_DELAY_MS` | 1000 / 300000 | Backoff base and cap |
| `TIMEOUT_MS` | 10000 | Per delivery attempt |
| `STORE_PATH` | unset | Persist events to a JSON file |

## Tests

```bash
npm test          # node:test, 10 tests: signatures, backoff, worker state machine, HTTP API
npm run typecheck # tsc --noEmit (strict, noUncheckedIndexedAccess)
```

The worker takes an injected clock, random source and `fetch`, so retry timing and failure paths are tested deterministically without sleeping or a network. The HTTP tests start the real server on an ephemeral port.

CI runs typecheck and tests on Node 22 and 24, then builds the Docker image and smoke-tests `/health` and `/metrics`.

## Design notes and limits

- **At-least-once delivery.** The destination receives `x-relay-event-id`, so it can de-duplicate on its side.
- **No ordering guarantee** between events. Retries can reorder them.
- The JSON-file store suits one instance. For several replicas, implement `Store` on Postgres (`INSERT … ON CONFLICT DO NOTHING`, `SELECT … FOR UPDATE SKIP LOCKED` for `due()`).
- Secrets come from environment variables. In production, inject them from a secrets manager.

## Licence

MIT
