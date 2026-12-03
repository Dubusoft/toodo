import {
  type ApnsEnvironment,
  MAX_CLOCK_SKEW_SECONDS,
  type NativePlatform,
  toBase64Url,
} from "../../src/lib/push-gateway/wire.ts";

/** The SQL a `Store` runs on: a Durable Object's `ctx.storage.sql`, or a `bun:sqlite` database in the tests. */
export interface Sql {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
}

/** One registered device of a server. `environment` is the APNs one; FCM devices carry `production`. */
export type Device = {
  readonly handle: string;
  readonly platform: NativePlatform;
  readonly token: string;
  readonly environment: ApnsEnvironment;
};

export const MAX_DEVICES = 50;
/** A nonce is kept as long as a request carrying it could still pass the time check: its time may lie up to the skew
 * ahead of the gateway's clock and is accepted until the skew behind it. */
const NONCE_KEEP_MS = 2 * MAX_CLOCK_SKEW_SECONDS * 1000;
/** How long a delivered `PushMessage.id` makes a repeat of it a no-op. */
export const MESSAGE_KEEP_MS = 10 * 60 * 1000;
const HANDLE_BYTES = 16;

/**
 * One server's state at the gateway, in its Durable Object's SQLite: its devices, the nonces of its recent requests,
 * and the ids of its recently delivered messages. Each call runs its statements without awaiting, so on a Durable
 * Object (one call at a time, synchronous SQL) a check and the write after it cannot interleave with another request.
 * Every call takes the time it acts at.
 */
export class Store {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS devices (
      handle TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      token TEXT NOT NULL,
      environment TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_ok_at INTEGER,
      UNIQUE (platform, token)
    )`);
    sql.exec("CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }

  /** Records `nonce`, or returns false when a request already carried it within the window. */
  admit(nonce: string, now: number): boolean {
    this.#sql.exec("DELETE FROM nonces WHERE at <= ?", now - NONCE_KEEP_MS);
    if (this.#sql.exec("SELECT 1 FROM nonces WHERE nonce = ?", nonce).toArray().length > 0) return false;
    this.#sql.exec("INSERT INTO nonces (nonce, at) VALUES (?, ?)", nonce, now);
    return true;
  }

  /**
   * The handle of `(platform, token)`, registering it when it is new; registering it again keeps its handle and takes
   * the new environment. Undefined when the server already has `MAX_DEVICES` other devices.
   */
  register(platform: NativePlatform, token: string, environment: ApnsEnvironment, now: number): string | undefined {
    const existing = this.#sql.exec("SELECT handle FROM devices WHERE platform = ? AND token = ?", platform, token).toArray()[0];
    if (existing !== undefined) {
      const handle = String(existing["handle"]);
      this.#sql.exec("UPDATE devices SET environment = ? WHERE handle = ?", environment, handle);
      return handle;
    }
    const count = Number(this.#sql.exec("SELECT count(*) AS n FROM devices").toArray()[0]?.["n"] ?? 0);
    if (count >= MAX_DEVICES) return undefined;
    const handle = toBase64Url(crypto.getRandomValues(new Uint8Array(HANDLE_BYTES)));
    this.#sql.exec(
      "INSERT INTO devices (handle, platform, token, environment, created_at) VALUES (?, ?, ?, ?, ?)",
      handle,
      platform,
      token,
      environment,
      now,
    );
    return handle;
  }

  /** Forgets a device; false when the server has no such handle. */
  remove(handle: string): boolean {
    const found = this.#sql.exec("SELECT 1 FROM devices WHERE handle = ?", handle).toArray().length > 0;
    if (found) this.#sql.exec("DELETE FROM devices WHERE handle = ?", handle);
    return found;
  }

  device(handle: string): Device | undefined {
    const row = this.#sql.exec("SELECT handle, platform, token, environment FROM devices WHERE handle = ?", handle).toArray()[0];
    if (row === undefined) return undefined;
    return {
      handle: String(row["handle"]),
      platform: row["platform"] === "fcm" ? "fcm" : "apns",
      token: String(row["token"]),
      environment: row["environment"] === "sandbox" ? "sandbox" : "production",
    };
  }

  /** Whether message `id` was delivered within `MESSAGE_KEEP_MS`. */
  delivered(id: string, now: number): boolean {
    this.#sql.exec("DELETE FROM messages WHERE at <= ?", now - MESSAGE_KEEP_MS);
    return this.#sql.exec("SELECT 1 FROM messages WHERE id = ?", id).toArray().length > 0;
  }

  /** Records a delivery: the device's last success and the message id that a repeat is dropped by. */
  settle(handle: string, id: string, now: number): void {
    this.#sql.exec("UPDATE devices SET last_ok_at = ? WHERE handle = ?", now, handle);
    this.#sql.exec("INSERT OR REPLACE INTO messages (id, at) VALUES (?, ?)", id, now);
  }
}
