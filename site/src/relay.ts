import type { HostRelay } from "../../relay/src/host.ts";
import type { Store } from "./store.ts";

/** The relay's Durable Objects, one per host id: the `HOSTS` binding to the `toodo-relay` Worker. */
export type RelayHosts = {
  idFromName(hostId: string): DurableObjectId;
  get(id: DurableObjectId): Pick<HostRelay, "unlink">;
};

/**
 * The statement that records the uplinks of one machine, by its id, or of every machine of a handle as still to end.
 * Run it in the batch that takes their access away and call {@link endUplinks} after it. A machine may still be
 * recorded from a suspension the relay did not hear of.
 */
export function recordUplinks(store: Store, by: "id" | "handle", value: number | string): D1PreparedStatement {
  return store.sql(`INSERT OR REPLACE INTO relay_unlinks (token_hash, host_id)
    SELECT token_hash, host_id FROM machine_links WHERE ${by} = ? AND token_hash IS NOT NULL AND host_id IS NOT NULL`, value);
}

/**
 * The statements that sign out one machine, by its id, or every machine of a handle. They record the uplinks this
 * leaves open at the relay, so run them in one batch and call {@link endUplinks} after it.
 */
export function unlinkMachines(store: Store, by: "id" | "handle", value: number | string): D1PreparedStatement[] {
  return [recordUplinks(store, by, value), store.sql(`DELETE FROM machine_links WHERE ${by} = ?`, value)];
}

/**
 * Has the relay end every uplink still recorded for an unlinked machine or a suspended handle, and the client sessions
 * on it. It never throws, since the change is already committed: a failure is logged, without the token digest or host
 * id, and leaves the row for the next call, at the latest the Cron trigger's.
 */
export async function endUplinks(store: Store, hosts: RelayHosts): Promise<void> {
  const failed = (error: unknown) =>
    console.error(`relay: ending an uplink: ${error instanceof Error ? error.message : String(error)}`);
  try {
    const pending = await store.sql("SELECT token_hash, host_id FROM relay_unlinks")
      .all<{ readonly token_hash: string; readonly host_id: string }>();
    await Promise.all(pending.results.map(async ({ token_hash, host_id }) => {
      try {
        await hosts.get(hosts.idFromName(host_id)).unlink(token_hash);
        await store.sql("DELETE FROM relay_unlinks WHERE token_hash = ?", token_hash).run();
      } catch (error) { // no-excuse-ok: catch (one uplink failing must not keep the others open)
        failed(error);
      }
    }));
  } catch (error) { // no-excuse-ok: catch (the change is already committed; the Cron trigger tries again)
    failed(error);
  }
}
