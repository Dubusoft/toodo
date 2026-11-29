import { HANDLE_PATTERN } from "../../src/lib/remote-access.ts";
import type { AdminHandleReply, EnableReply } from "../../src/lib/remote-access.ts";
import { hash, secretPattern } from "./crypto.ts";
import { ApiError } from "./http.ts";
import { registered, status } from "./store.ts";
import type { HandleRow, Store } from "./store.ts";
import type { Operation, Transport } from "./transport.ts";

const reserved = new Set(`www api admin app mail r status docs blog toodo dubusoft support help login account connect
  assets auth billing cdn dashboard dev email ftp git localhost mcp media mx ns1 ns2 oauth postmaster remote
  root security smtp static staging test web webmail wpad about accounts beta legal news privacy shop store terms`.split(/\s+/));
const quarantine = 30 * 24 * 3600;

export function handleName(name: string): string {
  if (!HANDLE_PATTERN.test(name) || reserved.has(name)) {
    throw new ApiError("bad_request", "Choose an available handle using 3 to 32 lowercase letters, digits, or single inner hyphens.");
  }
  return name;
}

export async function reserve(store: Store, input: { readonly name: string; readonly userId: number; readonly suffix: string }) {
  const { name, userId, suffix } = input;
  const row = await store.sql(`INSERT INTO handles (handle, hostname, user_id, status)
    SELECT ?, ?, ?, 'active' WHERE NOT EXISTS (SELECT 1 FROM handles WHERE user_id = ?)
    ON CONFLICT (handle) DO UPDATE SET user_id = excluded.user_id, status = 'active', quarantine_until = NULL, reason = NULL
    WHERE handles.status = 'released' AND handles.quarantine_until <= ? RETURNING *`,
  name, `${name}.${suffix}`, userId, userId, store.now()).first<HandleRow>();
  if (!row || !registered(row)) throw new ApiError("conflict", "That handle is unavailable or you already have one.");
  return status(row);
}

export function owned(row: HandleRow, userId: number): void {
  if (row.user_id !== userId) throw new ApiError("not_found", "Handle not found.");
}

function active(row: HandleRow): void {
  if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
  if (!registered(row)) throw new ApiError("not_found", "Handle not found.");
}

export async function machineHandle(store: Store, token: string) {
  if (!secretPattern.test(token)) throw new ApiError("unauthorized", "A valid machine token is required.");
  const digest = await hash(token);
  const row = await store.sql(`SELECT handles.* FROM handles JOIN machines USING (handle) WHERE token_hash = ?`,
    digest).first<HandleRow>();
  if (!row || !registered(row)) throw new ApiError("unauthorized", "A valid machine token is required.");
  return { row, digest };
}

export async function checkMachine(store: Store, name: string, digest: string): Promise<void> {
  if (!await store.sql("SELECT 1 FROM machines WHERE handle = ? AND token_hash = ?", name, digest).first()) {
    throw new ApiError("unauthorized", "A valid machine token is required.");
  }
}

export function adminView(row: HandleRow): AdminHandleReply {
  return {
    handle: row.handle, hostname: row.hostname, status: row.status, enabled: row.enabled === 1,
    quarantineUntil: row.quarantine_until, reason: row.reason, transport: row.transport,
  };
}

export class Handles {
  constructor(readonly store: Store, readonly transport: Transport) {}

  private operation(row: HandleRow): Operation {
    if (row.transport !== null && row.transport !== this.transport.kind) {
      throw new ApiError("upstream", "This handle's transport is unavailable.");
    }
    const save: Operation["save"] = async ({ tunnelId, dnsId }) => {
      await this.store.sql("UPDATE handles SET tunnel_id = ?, dns_id = ? WHERE handle = ?",
        tunnelId, dnsId, row.handle).run();
    };
    return { handle: row.handle, hostname: row.hostname, resources: { tunnelId: row.tunnel_id, dnsId: row.dns_id }, save };
  }

  async enable(row: HandleRow, port: number): Promise<EnableReply> {
    active(row);
    const operation = this.operation(row);
    const { store } = this;
    await store.sql("UPDATE handles SET transport = ? WHERE handle = ?", this.transport.kind, row.handle).run();
    const connector = await this.transport.provision(operation, { port, previousPort: row.port });
    const changes = [store.sql("UPDATE handles SET enabled = 1, port = ? WHERE handle = ?", port, row.handle)];
    if (!row.enabled || row.port !== port) changes.push(store.audit(row.handle, "enable"));
    await store.db.batch(changes);
    return { handle: row.handle, hostname: row.hostname, connector };
  }

  async disable(row: HandleRow, options: { readonly forget?: boolean; readonly replacement?: boolean } = {}) {
    const changes = await this.removeTransport(row);
    if (row.transport) changes.push(this.store.audit(row.handle, "disable", options.replacement ? "Machine replaced" : null));
    if (options.forget) changes.push(this.store.sql("DELETE FROM machines WHERE handle = ?", row.handle));
    if (changes.length) await this.store.db.batch(changes);
  }

  private async removeTransport(row: HandleRow): Promise<D1PreparedStatement[]> {
    if (!row.transport) return [];
    await this.transport.teardown(this.operation(row));
    return [this.store.sql(`UPDATE handles SET enabled = 0, transport = NULL, tunnel_id = NULL, dns_id = NULL, port = NULL
      WHERE handle = ?`, row.handle)];
  }

  /** Whether the handle's Toodo answers: remote access is on and the machine's connector is connected. */
  async online(row: HandleRow): Promise<boolean> {
    return row.status === "active" && row.enabled === 1 && row.transport === this.transport.kind
      && await this.transport.online(this.operation(row));
  }

  async release(row: HandleRow): Promise<void> {
    const { store } = this;
    await store.db.batch([
      ...await this.removeTransport(row),
      store.sql("DELETE FROM machines WHERE handle = ?", row.handle),
      store.sql(`UPDATE handles SET user_id = NULL, status = 'released', quarantine_until = ?, reason = NULL
        WHERE handle = ?`, store.now() + quarantine, row.handle),
      store.audit(row.handle, "release"),
    ]);
  }

  async suspend(row: HandleRow, reason: string): Promise<void> {
    if (!registered(row)) throw new ApiError("not_found", "Handle not found.");
    const { store } = this;
    if (row.status !== "suspended" || row.reason !== reason) {
      await store.db.batch([
        store.sql("UPDATE handles SET status = 'suspended', reason = ? WHERE handle = ?", reason, row.handle),
        store.audit(row.handle, "suspend", reason),
      ]);
    }
    if (row.transport) await store.db.batch(await this.removeTransport(row));
  }

  async unsuspend(row: HandleRow): Promise<void> {
    if (!registered(row)) throw new ApiError("not_found", "Handle not found.");
    if (row.status === "active") return;
    if (row.transport) throw new ApiError("conflict", "Suspension teardown must finish before unsuspending.");
    await this.store.db.batch([
      this.store.sql("UPDATE handles SET status = 'active', reason = NULL WHERE handle = ?", row.handle),
      this.store.audit(row.handle, "unsuspend"),
    ]);
  }
}
