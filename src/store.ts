// Event store. In-memory with an optional JSON snapshot file, behind a small
// interface so a database-backed implementation can replace it.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type EventStatus = "pending" | "delivered" | "dead";

export interface RelayEvent {
  id: string;               // idempotency key: same id is accepted once
  source: string;
  body: string;
  receivedAt: number;       // epoch ms
  status: EventStatus;
  attempts: number;
  nextAttemptAt: number;    // epoch ms
  lastError?: string;
  deliveredAt?: number;
}

export interface Store {
  insertIfAbsent(event: RelayEvent): boolean;
  get(id: string): RelayEvent | undefined;
  update(event: RelayEvent): void;
  due(now: number, limit: number): RelayEvent[];
  byStatus(status: EventStatus): RelayEvent[];
}

export class MemoryStore implements Store {
  protected events = new Map<string, RelayEvent>();

  insertIfAbsent(event: RelayEvent): boolean {
    if (this.events.has(event.id)) return false;
    this.events.set(event.id, { ...event });
    return true;
  }

  get(id: string): RelayEvent | undefined {
    const e = this.events.get(id);
    return e ? { ...e } : undefined;
  }

  update(event: RelayEvent): void {
    if (!this.events.has(event.id)) throw new Error(`unknown event ${event.id}`);
    this.events.set(event.id, { ...event });
  }

  due(now: number, limit: number): RelayEvent[] {
    return [...this.events.values()]
      .filter((e) => e.status === "pending" && e.nextAttemptAt <= now)
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  byStatus(status: EventStatus): RelayEvent[] {
    return [...this.events.values()].filter((e) => e.status === status).map((e) => ({ ...e }));
  }
}

/** Snapshots to disk after every write (atomic rename). Fine for a single
 *  instance and modest volume; use a database for anything larger. */
export class FileStore extends MemoryStore {
  private readonly path: string;

  constructor(path: string) {
    super();
    this.path = path;
    if (existsSync(path)) {
      for (const e of JSON.parse(readFileSync(path, "utf8")) as RelayEvent[]) this.events.set(e.id, e);
    }
  }

  override insertIfAbsent(event: RelayEvent): boolean {
    const added = super.insertIfAbsent(event);
    if (added) this.flush();
    return added;
  }

  override update(event: RelayEvent): void {
    super.update(event);
    this.flush();
  }

  private flush(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.events.values()]));
    renameSync(tmp, this.path);
  }
}
