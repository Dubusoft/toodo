import { HANDLE_PATTERN } from "../../src/lib/remote-access.ts";
import { grantLink } from "./account-links.ts";
import type { AdminHandleReply, EnableReply, RelayApp } from "../../src/lib/remote-access.ts";
import { hash, secretPattern } from "./crypto.ts";
import { ApiError } from "./http.ts";
import { registered } from "./store.ts";
import type { HandleRow, Store } from "./store.ts";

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
 * The account's handle. An account without one gets the email's local part (`ada`); while that name is taken,
 * quarantined, reserved, or too short, a random 4-character suffix follows it (`ada-k3x9`), drawn again on each
 * collision. The handle stays the account's unique name. One that has a handle keeps it.
 */
export async function assign(store: Store, userId: number, suffix: string): Promise<HandleRow> {
  const identity = await store.sql(`SELECT email FROM identities WHERE user_id = ? AND email IS NOT NULL
    ORDER BY provider DESC LIMIT 1`, userId).first<{ readonly email: string }>();
  const base = handleBase(identity?.email ?? null);
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await store.sql("SELECT * FROM handles WHERE user_id = ?", userId).first<HandleRow>();
    if (current) return current;
    const name = attempt === 0 && HANDLE_PATTERN.test(base) && !reserved.has(base) ? base : `${base}-${shortSuffix()}`;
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
    quarantineUntil: row.quarantine_until, reason: row.reason,
  };
}

export class Handles {
  constructor(readonly store: Store) {}

  /**
   * Turns remote access on from the primary machine: a sign-in then opens the web app built for the relay at that
   * machine's relay host id. Any other machine of the handle changes nothing here; it is reached through the relay
   * under its own host id. Every machine keeps `app`, the app a sign-in opens it at (null: app.toodo.dev). The reply
   * keeps `hostname` and `connector: null` for hosts that still read them.
   */
  async enable(row: HandleRow, machine: Machine, app: RelayApp | null): Promise<EnableReply> {
    active(row);
    const changes = [this.store.sql("UPDATE machine_links SET app = ? WHERE id = ?", app, machine.id)];
    if (machine.primary && !row.enabled) {
      changes.push(
        this.store.sql("UPDATE handles SET enabled = 1 WHERE handle = ?", row.handle),
        this.store.audit(row.handle, "enable"),
      );
    }
    await this.store.db.batch(changes);
    return { handle: row.handle, hostname: row.hostname, primary: machine.primary, connector: null };
  }

  /** Turns remote access off; only the primary machine's switch reaches it. */
  async disable(row: HandleRow, machine: Machine): Promise<void> {
    if (machine.primary && row.enabled) await this.store.db.batch(this.turnOff(row));
  }

  /**
   * Signs one machine out of the handle. When it was the primary one remote access goes off with it, and the machine
   * linked longest since becomes the primary; it turns remote access back on the next time it turns it on.
   */
  async unlink(row: HandleRow, machine: Machine): Promise<void> {
    const { store } = this;
    const changes = machine.primary ? this.turnOff(row, "Primary machine unlinked") : [];
    changes.push(store.sql("DELETE FROM machine_links WHERE id = ?", machine.id));
    if (machine.primary) changes.push(this.promote(row.handle));
    await store.db.batch(changes);
  }

  /** Makes another machine of the handle the one a sign-in opens, from the next sign-in on. */
  async makePrimary(row: HandleRow, machine: Machine): Promise<void> {
    if (machine.primary) return;
    await this.store.db.batch([
      this.store.sql("UPDATE machine_links SET is_primary = 0 WHERE handle = ? AND is_primary = 1", row.handle),
      this.store.sql("UPDATE machine_links SET is_primary = 1 WHERE id = ?", machine.id),
    ]);
  }

  /** Makes the earliest linked machine the primary one when the handle has none. */
  promote(name: string): D1PreparedStatement {
    return this.store.sql(`UPDATE machine_links SET is_primary = 1
      WHERE id = (SELECT MIN(id) FROM machine_links WHERE handle = ?)
      AND NOT EXISTS (SELECT 1 FROM machine_links WHERE handle = ? AND is_primary = 1)`, name, name);
  }

  private turnOff(row: HandleRow, reason: string | null = null): D1PreparedStatement[] {
    if (!row.enabled) return [];
    return [this.store.sql("UPDATE handles SET enabled = 0 WHERE handle = ?", row.handle), this.store.audit(row.handle, "disable", reason)];
  }

  /**
   * The relay host id a sign-in opens: the primary machine's, while the handle is active, remote access is on, and that
   * machine has uplinked to the relay; otherwise null.
   */
  async host(row: HandleRow): Promise<string | null> {
    if (row.status !== "active" || row.enabled !== 1) return null;
    const primary = await this.store.sql("SELECT host_id FROM machine_links WHERE handle = ? AND is_primary = 1 AND token_hash IS NOT NULL",
      row.handle).first<{ readonly host_id: string | null }>();
    return primary?.host_id ?? null;
  }

  /** Whether a sign-in opens a host: see {@link host}. */
  async online(row: HandleRow): Promise<boolean> {
    return await this.host(row) !== null;
  }

  /**
   * The link that opens the account's own Toodo while its handle is online, `<app>/#host=<hostId>&grant=<grant>`
   * with a new grant that signs the browser in there; otherwise null.
   */
  async home(userId: number): Promise<string | null> {
    const row = await this.store.sql("SELECT * FROM handles WHERE user_id = ?", userId).first<HandleRow>();
    const hostId = row && await this.host(row);
    return hostId ? await grantLink(this.store, userId, hostId) : null;
  }

  async release(row: HandleRow): Promise<void> {
    const { store } = this;
    await store.db.batch([
      store.sql("DELETE FROM machine_links WHERE handle = ?", row.handle),
      store.sql(`UPDATE handles SET user_id = NULL, status = 'released', enabled = 0, quarantine_until = ?, reason = NULL
        WHERE handle = ?`, store.now() + quarantine, row.handle),
      store.audit(row.handle, "release"),
    ]);
  }

  async suspend(row: HandleRow, reason: string): Promise<void> {
    if (!registered(row)) throw new ApiError("not_found", "Handle not found.");
    if (row.status === "suspended" && row.reason === reason && !row.enabled) return;
    await this.store.db.batch([
      this.store.sql("UPDATE handles SET status = 'suspended', reason = ?, enabled = 0 WHERE handle = ?", reason, row.handle),
      this.store.audit(row.handle, "suspend", reason),
    ]);
  }

  async unsuspend(row: HandleRow): Promise<void> {
    if (!registered(row)) throw new ApiError("not_found", "Handle not found.");
    if (row.status === "active") return;
    await this.store.db.batch([
      this.store.sql("UPDATE handles SET status = 'active', reason = NULL WHERE handle = ?", row.handle),
      this.store.audit(row.handle, "unsuspend"),
    ]);
  }
}
