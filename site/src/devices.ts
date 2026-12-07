import type { ConnectDetails, ConnectPollReply, ConnectRequest, MachineRole } from "../../src/lib/remote-access.ts";
import { hash, secret, secretPattern, userCode, userCodePattern } from "./crypto.ts";
import { owned } from "./handles.ts";
import type { Handles } from "./handles.ts";
import { ApiError } from "./http.ts";
import type { Store } from "./store.ts";

type RequestRow = {
  readonly id: string;
  readonly machine: string;
  readonly expires_at: number;
  readonly handle: string | null;
  readonly status: "pending" | "approved" | "denied" | "consumed";
  readonly role: MachineRole | null;
};
const expiry = 600;
/** The machines one handle links: its Toodo server and the runner machines that work for it. */
export const MAX_MACHINES = 16;

export function parseUserCode(value: string): string {
  const upper = value.toUpperCase();
  if (!userCodePattern.test(upper)) throw new ApiError("bad_request", "Enter a code in XXXX-XXXX format.");
  return upper;
}

export async function start(store: Store, options: {
  readonly machine: string;
  readonly role: MachineRole | null;
  readonly origin: string;
  readonly ip: string;
}): Promise<ConnectRequest> {
  await store.limit(`connect:${options.ip}`, 30, 600);
  const deviceCode = secret();
  const id = await hash(deviceCode);
  const now = store.now();
  const expiresAt = now + expiry;
  await store.sql("DELETE FROM connect_requests WHERE expires_at <= ?", now - expiry).run();
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = userCode();
    const inserted = await store.sql(`INSERT INTO connect_requests (id, user_code, machine, expires_at, status, role)
      VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT (user_code) DO NOTHING RETURNING id`,
    id, code, options.machine, expiresAt, options.role).first();
    if (inserted) {
      const link = new URL("/connect/", options.origin);
      link.searchParams.set("code", code);
      return { deviceCode, userCode: code, verificationUrl: link.href, expiresAt, interval: 5 };
    }
  }
  throw new ApiError("upstream", "Could not allocate a device code. Try again.");
}

async function pending(store: Store, code: string): Promise<RequestRow> {
  const row = await store.sql(`SELECT * FROM connect_requests WHERE user_code = ? AND status = 'pending'
    AND expires_at > ?`, code, store.now()).first<RequestRow>();
  if (!row) throw new ApiError("not_found", "Device code is unknown, expired, or already used.");
  return row;
}

export async function details(store: Store, code: string): Promise<ConnectDetails> {
  const row = await pending(store, code);
  return { machine: row.machine, expiresAt: row.expires_at };
}

export async function deny(store: Store, code: string): Promise<void> {
  const updated = await store.sql(`UPDATE connect_requests SET status = 'denied'
    WHERE user_code = ? AND expires_at > ? AND status = 'pending' RETURNING id`, code, store.now()).first();
  if (!updated) throw new ApiError("not_found", "Device code is unknown, expired, or already used.");
}

/**
 * Approves the pending request `code` for the handle `name`; returns the id of the machine link it adds. An account has
 * one server, its primary machine: a machine that asks to link as the server while the handle has one is refused with
 * the way to switch, and every other machine links as a runner, which is never the primary. A machine that sent no role
 * is the server while the handle has none.
 */
export async function approve(handles: Handles, request: { readonly code: string; readonly name: string; readonly userId: number }): Promise<number> {
  const { store } = handles;
  return await store.lock(request.name, async row => {
    owned(row, request.userId);
    if (row.status === "suspended") throw new ApiError("suspended", "Remote access for this handle is suspended.");
    const device = await pending(store, request.code);
    // An approval whose machine never collected its token holds no link; it goes before the new one is counted.
    await store.sql(`DELETE FROM machine_links WHERE handle = ? AND token_hash IS NULL
      AND NOT EXISTS (SELECT 1 FROM connect_requests WHERE id = request_id AND status = 'approved' AND expires_at > ?)`,
    row.handle, store.now()).run();
    const linked = await store.sql("SELECT COUNT(*) AS count FROM machine_links WHERE handle = ?", row.handle)
      .first<{ readonly count: number }>();
    if ((linked?.count ?? 0) >= MAX_MACHINES) {
      throw new ApiError("conflict", `This handle already links ${MAX_MACHINES} machines. Remove one on the account page first.`);
    }
    const server = await store.sql("SELECT name FROM machine_links WHERE handle = ? AND is_primary = 1", row.handle)
      .first<{ readonly name: string }>();
    if (server && device.role === "server") {
      throw new ApiError("conflict", `This account is already connected to the server ${server.name}. To use ${device.machine} `
        + `as your server instead, disconnect ${server.name} first on your toodo.dev account page or in Settings > Account & devices; `
        + `its tasks and data stay on that machine. To add ${device.machine} as a Dori runner, use Add machine in Toodo.`);
    }
    const primary = server === null && device.role !== "runner";
    const [approved, inserted] = await store.db.batch<{ readonly id: number }>([
      store.sql(`UPDATE connect_requests SET status = 'approved', handle = ?
        WHERE id = ? AND expires_at > ? AND status = 'pending' RETURNING id`, row.handle, device.id, store.now()),
      store.sql(`INSERT INTO machine_links (handle, name, token_hash, request_id, is_primary, runner)
        SELECT handle, machine, NULL, id, ?, ? FROM connect_requests WHERE id = ? AND handle = ? AND status = 'approved'
        RETURNING id`, primary ? 1 : 0, primary ? 0 : 1, device.id, row.handle),
    ]);
    const machine = inserted?.results[0];
    if (!approved?.results.length || !machine) throw new ApiError("not_found", "Device code is unknown, expired, or already used.");
    return machine.id;
  });
}

export async function poll(store: Store, deviceCode: string): Promise<ConnectPollReply> {
  if (!secretPattern.test(deviceCode)) throw new ApiError("bad_request", "Invalid device code.");
  const id = await hash(deviceCode);
  const row = await store.sql("SELECT * FROM connect_requests WHERE id = ?", id).first<RequestRow>();
  if (!row || row.expires_at <= store.now()) return { status: "expired" };
  switch (row.status) {
    case "pending": return { status: "pending" };
    case "denied": return { status: "denied" };
    case "consumed": return { status: "expired" };
    case "approved": {
      const token = secret();
      const [issued] = await store.db.batch<{ readonly handle: string }>([
        store.sql(`UPDATE machine_links SET token_hash = ? WHERE request_id = ? AND token_hash IS NULL
          AND EXISTS (SELECT 1 FROM connect_requests WHERE id = ? AND status = 'approved' AND expires_at > ?)
          AND EXISTS (SELECT 1 FROM handles WHERE handles.handle = machine_links.handle AND status = 'active')
          RETURNING handle`, await hash(token), id, id, store.now()),
        store.sql("UPDATE connect_requests SET status = 'consumed' WHERE id = ? AND status = 'approved'", id),
      ]);
      const result = issued?.results[0];
      if (!result) return { status: "expired" };
      const handle = await store.handle(result.handle);
      return { status: "approved", machineToken: token, handle: handle.handle, hostname: handle.hostname };
    }
    default: {
      const unexpected: never = row.status;
      throw new ApiError("upstream", `Unknown device state: ${unexpected}.`);
    }
  }
}
