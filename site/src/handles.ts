import { HANDLE_PATTERN } from "../../src/lib/remote-access.ts";
import type { AdminHandleReply, EnableReply } from "../../src/lib/remote-access.ts";
import { hash, secretPattern } from "./crypto.ts";
import { ApiError } from "./http.ts";
import { registered } from "./store.ts";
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

/**
 * The name a new handle starts from: the email's local part without a `+tag`, in handle characters, short enough for
 * the suffix `assign` appends; `toodo` when nothing usable is left.
 */
export function handleBase(email: string | null): string {
  const local = (email ?? "").split("@")[0]?.split("+")[0] ?? "";
  return local.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 27).replace(/-+$/, "") || "toodo";
}

const suffixAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

function shortSuffix(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => suffixAlphabet.charAt(byte % suffixAlphabet.length)).join("");
}

/**
 * The account's handle. An account without one gets the email's local part and a random 4-character suffix
 * (`ada-k3x9`), retried with another suffix while the name is taken or quarantined; one that has a handle keeps it.
 */
export async function assign(store: Store, userId: number, suffix: string): Promise<HandleRow> {
  const identity = await store.sql(`SELECT email FROM identities WHERE user_id = ? AND email IS NOT NULL
    ORDER BY provider DESC LIMIT 1`, userId).first<{ readonly email: string }>();
  const base = handleBase(identity?.email ?? null);
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await store.sql("SELECT * FROM handles WHERE user_id = ?", userId).first<HandleRow>();
    if (current) return current;
    const name = `${base}-${shortSuffix()}`;
    const row = await store.sql(`INSERT INTO handles (handle, hostname, user_id, status)
      SELECT ?, ?, ?, 'active' WHERE NOT EXISTS (SELECT 1 FROM handles WHERE user_id = ?)
      ON CONFLICT (handle) DO UPDATE SET user_id = excluded.user_id, status = 'active', quarantine_until = NULL, reason = NULL
      WHERE handles.status = 'released' AND handles.quarantine_until <= ? RETURNING *`,
    name, `${name}.${suffix}`, userId, userId, store.now()).first<HandleRow>();
    if (row) return row;
  }
  throw new ApiError("upstream", "Could not assign a handle. Try again.");
}

export function owned(row: HandleRow, userId: number): void {
  if (row.user_id !== userId) throw new ApiError("not_found", "Handle not found.");
}

function active(row: HandleRow): void {
  if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
  if (!registered(row)) throw new ApiError("not_found", "Handle not found.");
}

/** A machine linked to a handle, as the handle's lock reads it. */
export type Machine = { readonly id: number; readonly primary: boolean };
type MachineRow = { readonly id: number; readonly is_primary: number };

export async function machineHandle(store: Store, token: string) {
  if (!secretPattern.test(token)) throw new ApiError("unauthorized", "A valid machine token is required.");
  const digest = await hash(token);
  const row = await store.sql(`SELECT handles.* FROM handles JOIN machine_links USING (handle) WHERE token_hash = ?`,
    digest).first<HandleRow>();
  if (!row || !registered(row)) throw new ApiError("unauthorized", "A valid machine token is required.");
  return { row, digest };
}

/** The machine of the handle that holds the token digest, read again under the handle's lock. */
export async function checkMachine(store: Store, name: string, digest: string): Promise<Machine> {
  const machine = await store.sql("SELECT id, is_primary FROM machine_links WHERE handle = ? AND token_hash = ?", name, digest)
    .first<MachineRow>();
  if (!machine) throw new ApiError("unauthorized", "A valid machine token is required.");
  return { id: machine.id, primary: machine.is_primary === 1 };
}

/** A machine of the handle by its id, for the owner's account page. */
export async function ownedMachine(store: Store, name: string, id: number): Promise<Machine> {
  const machine = await store.sql("SELECT id, is_primary FROM machine_links WHERE handle = ? AND id = ? AND token_hash IS NOT NULL",
    name, id).first<MachineRow>();
  if (!machine) throw new ApiError("not_found", "Machine not found.");
  return { id: machine.id, primary: machine.is_primary === 1 };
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

  /** Serves the hostname from the primary machine; any other machine of the handle gets no connector. */
  async enable(row: HandleRow, port: number, machine: Machine): Promise<EnableReply> {
    active(row);
    if (!machine.primary) return { handle: row.handle, hostname: row.hostname, connector: null };
    const operation = this.operation(row);
    const { store } = this;
    await store.sql("UPDATE handles SET transport = ? WHERE handle = ?", this.transport.kind, row.handle).run();
    const connector = await this.transport.provision(operation, { port, previousPort: row.port });
    const changes = [store.sql("UPDATE handles SET enabled = 1, port = ? WHERE handle = ?", port, row.handle)];
    if (!row.enabled || row.port !== port) changes.push(store.audit(row.handle, "enable"));
    await store.db.batch(changes);
    return { handle: row.handle, hostname: row.hostname, connector };
  }

  /** Takes the hostname's route down; only the primary machine's switch reaches the route. */
  async disable(row: HandleRow, machine: Machine): Promise<void> {
    if (!machine.primary) return;
    const changes = await this.removeTransport(row);
    if (row.transport) changes.push(this.store.audit(row.handle, "disable"));
    if (changes.length) await this.store.db.batch(changes);
  }

  /**
   * Signs one machine out of the handle. When it was the primary one its route goes with it, and the machine linked
   * longest since becomes the primary; it takes the hostname the next time it turns remote access on.
   */
  async unlink(row: HandleRow, machine: Machine): Promise<void> {
    const { store } = this;
    const changes = machine.primary ? await this.removeTransport(row) : [];
    if (machine.primary && row.transport) changes.push(store.audit(row.handle, "disable", "Primary machine unlinked"));
    changes.push(store.sql("DELETE FROM machine_links WHERE id = ?", machine.id));
    if (machine.primary) changes.push(this.promote(row.handle));
    await store.db.batch(changes);
  }

  /**
   * Makes another machine of the handle the one that serves the hostname: the old primary's route is taken down, and
   * the new primary brings it up the next time it turns remote access on.
   */
  async makePrimary(row: HandleRow, machine: Machine): Promise<void> {
    if (machine.primary) return;
    const { store } = this;
    const changes = await this.removeTransport(row);
    if (row.transport) changes.push(store.audit(row.handle, "disable", "Primary machine changed"));
    changes.push(
      store.sql("UPDATE machine_links SET is_primary = 0 WHERE handle = ? AND is_primary = 1", row.handle),
      store.sql("UPDATE machine_links SET is_primary = 1 WHERE id = ?", machine.id),
    );
    await store.db.batch(changes);
  }

  /** Makes the earliest linked machine the primary one when the handle has none. */
  promote(name: string): D1PreparedStatement {
    return this.store.sql(`UPDATE machine_links SET is_primary = 1
      WHERE id = (SELECT MIN(id) FROM machine_links WHERE handle = ?)
      AND NOT EXISTS (SELECT 1 FROM machine_links WHERE handle = ? AND is_primary = 1)`, name, name);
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

  /** Where the account's own Toodo answers, `https://<hostname>/`, while its handle is online; otherwise null. */
  async home(userId: number): Promise<string | null> {
    const row = await this.store.sql("SELECT * FROM handles WHERE user_id = ?", userId).first<HandleRow>();
    return row && await this.online(row) ? `https://${row.hostname}/` : null;
  }

  async release(row: HandleRow): Promise<void> {
    const { store } = this;
    await store.db.batch([
      ...await this.removeTransport(row),
      store.sql("DELETE FROM machine_links WHERE handle = ?", row.handle),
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
