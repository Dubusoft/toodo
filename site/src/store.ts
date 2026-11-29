import type { HandleStatus, RemoteStatus } from "../../src/lib/remote-access.ts";
import { ApiError } from "./http.ts";

export type D1 = Pick<D1Database, "prepare" | "batch">;
export type Input = string | number | null;
export type HandleRow = {
  readonly handle: string;
  readonly hostname: string;
  readonly user_id: number | null;
  readonly status: HandleStatus | "released";
  readonly quarantine_until: number | null;
  readonly reason: string | null;
  readonly transport: string | null;
  readonly tunnel_id: string | null;
  readonly dns_id: string | null;
  readonly port: number | null;
  readonly enabled: number;
};

export function status(row: HandleRow & { readonly status: HandleStatus }): RemoteStatus {
  return { handle: row.handle, hostname: row.hostname, status: row.status, enabled: row.enabled === 1 };
}

export function registered(row: HandleRow): row is HandleRow & { readonly status: HandleStatus } {
  return row.status !== "released";
}

export class Store {
  constructor(readonly db: D1, readonly now: () => number) {}

  sql(query: string, ...values: readonly Input[]): D1PreparedStatement {
    return this.db.prepare(query).bind(...values);
  }

  async handle(name: string): Promise<HandleRow> {
    const row = await this.sql("SELECT * FROM handles WHERE handle = ?", name).first<HandleRow>();
    if (!row) throw new ApiError("not_found", "Handle not found.");
    return row;
  }

  audit(name: string, action: "enable" | "disable" | "release" | "suspend" | "unsuspend", reason: string | null = null) {
    return this.sql("INSERT INTO audit_log (handle, action, reason, created_at) VALUES (?, ?, ?, ?)",
      name, action, reason, this.now());
  }

  async lock<T>(name: string, operation: (row: HandleRow) => Promise<T>): Promise<T> {
    const id = crypto.randomUUID();
    const now = this.now();
    const locked = await this.sql(`UPDATE handles SET operation_id = ?, operation_until = ?
      WHERE handle = ? AND (operation_id IS NULL OR operation_until <= ?) RETURNING *`,
    id, now + 180, name, now).first<HandleRow>();
    if (!locked) {
      await this.handle(name);
      throw new ApiError("conflict", "Another change is in progress. Try again shortly.");
    }
    try {
      return await operation(locked);
    } finally {
      await this.sql("UPDATE handles SET operation_id = NULL, operation_until = NULL WHERE handle = ? AND operation_id = ?",
        name, id).run();
    }
  }

  async limit(bucket: string, maximum: number, seconds: number): Promise<() => Promise<void>> {
    const now = this.now();
    const window = Math.floor(now / seconds) * seconds;
    const [hit] = await this.db.batch<{ readonly attempts: number }>([
      this.sql(`INSERT INTO rate_limits (bucket, window_start, attempts) VALUES (?, ?, 1)
        ON CONFLICT (bucket, window_start) DO UPDATE SET attempts = attempts + 1
        WHERE attempts < ? RETURNING attempts`, bucket, window, maximum),
      this.sql("DELETE FROM rate_limits WHERE window_start < ?", now - 3600),
    ]);
    if (!hit?.results.length) throw new ApiError("rate_limited", "Too many requests. Try again later.");
    return async () => {
      await this.sql("UPDATE rate_limits SET attempts = attempts - 1 WHERE bucket = ? AND window_start = ?",
        bucket, window).run();
    };
  }
}
