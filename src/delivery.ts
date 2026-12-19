// Delivery worker: forwards pending events to the destination with
// exponential backoff + full jitter, and moves events that keep failing to the
// dead-letter state where an operator can inspect and replay them.
import type { RelayEvent, Store } from "./store.ts";
import type { Metrics } from "./metrics.ts";

export interface DeliveryOptions {
  destination: string;
  maxAttempts: number;      // including the first try
  baseDelayMs: number;
  maxDelayMs: number;
  timeoutMs: number;
  batchSize: number;
}

export type Fetch = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;

/** Delay before retry number `attempt` (1-based): random in [0, min(max, base * 2^(attempt-1))]. */
export function backoffDelay(attempt: number, opts: Pick<DeliveryOptions, "baseDelayMs" | "maxDelayMs">, random = Math.random): number {
  const ceiling = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random() * ceiling);
}

/** 4xx other than 408/429 means the destination rejected the event itself;
 *  retrying will not help, so it goes straight to dead-letter. */
export function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class DeliveryWorker {
  private readonly store: Store;
  private readonly opts: DeliveryOptions;
  private readonly fetchFn: Fetch;
  private readonly metrics: Metrics;
  private readonly now: () => number;
  private readonly random: () => number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(store: Store, opts: DeliveryOptions, metrics: Metrics, fetchFn: Fetch = fetch, now = Date.now, random = Math.random) {
    this.store = store;
    this.opts = opts;
    this.metrics = metrics;
    this.fetchFn = fetchFn;
    this.now = now;
    this.random = random;
  }

  /** Process every event that is due right now. Returns how many were attempted. */
  async tick(): Promise<number> {
    if (this.running) return 0; // never overlap ticks
    this.running = true;
    try {
      const due = this.store.due(this.now(), this.opts.batchSize);
      await Promise.all(due.map((e) => this.attempt(e)));
      return due.length;
    } finally {
      this.running = false;
    }
  }

  private async attempt(event: RelayEvent): Promise<void> {
    event.attempts += 1;
    let status = 0;
    let error = "";
    try {
      const res = await this.fetchFn(this.opts.destination, {
        method: "POST",
        headers: { "content-type": "application/json", "x-relay-event-id": event.id, "x-relay-source": event.source },
        body: event.body,
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      status = res.status;
      if (res.ok) {
        event.status = "delivered";
        event.deliveredAt = this.now();
        delete event.lastError;
        this.store.update(event);
        this.metrics.inc("relay_deliveries_total", { result: "success" });
        this.metrics.observe("relay_delivery_latency_seconds", (event.deliveredAt - event.receivedAt) / 1000);
        return;
      }
      error = `HTTP ${status}`;
    } catch (err) {
      error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }

    event.lastError = error;
    const retryable = status === 0 || isRetryable(status);
    if (!retryable || event.attempts >= this.opts.maxAttempts) {
      event.status = "dead";
      this.metrics.inc("relay_deliveries_total", { result: "dead_letter" });
    } else {
      event.nextAttemptAt = this.now() + backoffDelay(event.attempts, this.opts, this.random);
      this.metrics.inc("relay_deliveries_total", { result: "retry" });
    }
    this.store.update(event);
  }

  start(intervalMs = 500): void {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
