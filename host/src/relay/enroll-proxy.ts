// The relay leg of a computer added by a pasted command (docs/server.md, `/runner-enroll/`). The public bootstrap
// on toodo.dev (site/public/runner-enroll.sh and .ps1) runs this file's bundle (site/public/runner-relay.js) with bun:
// it opens a session to the Toodo server's relay host id, which proves the server holds that identity, and serves
// the server's `/runner-enroll/` routes on loopback through it, so the server's own bootstrap runs unchanged against
// `http://127.0.0.1:<port>` on a computer that cannot reach the server's address.
//
//   bun host/src/relay/enroll-proxy.ts <hostId> [--relay wss://relay.toodo.dev]
//
// It prints `ENROLL_PROXY http://127.0.0.1:<port>` once the first session is open, reopens the session when it
// closed, and exits after LIFETIME_MS. It exits 1 when the first session cannot be opened.

import { parseArgs } from "node:util";
import { ENROLL_TOKEN_HEADER } from "../../../src/lib/machines.ts";
import { type ClientSession, connectSession } from "../../../src/lib/relay/session.ts";
import { HOST_ID_PATTERN } from "../../../src/lib/relay/wire.ts";
import { DEFAULT_RELAY } from "./uplink.ts";

/** The only paths it forwards: the enrollment routes, which need no web token (server/src/http/runner-enroll.ts). */
export const ENROLL_PATH = "/runner-enroll/";
/** The request headers it forwards; the server reads no other from these routes. */
const FORWARDED = ["content-type", ENROLL_TOKEN_HEADER] as const;
/** A code works for 10 minutes and the bootstrap then waits up to 3 for the runner: past this nobody is using it. */
const LIFETIME_MS = 20 * 60_000;

/**
 * The proxy's request handler over the sessions `open` makes: one at a time, a new one once the last closed, and a
 * request that found its session closed is sent once more on a new one.
 */
export function enrollProxy(open: () => Promise<ClientSession>, first: ClientSession): (request: Request) => Promise<Response> {
  let session: Promise<ClientSession> = Promise.resolve(first);
  const current = async (): Promise<ClientSession> => {
    const known = await session.catch(() => undefined);
    if (known !== undefined && known.closed === undefined) return known;
    session = open();
    return session;
  };
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(ENROLL_PATH)) return new Response("Not Found\n", { status: 404 });
    const headers = FORWARDED.flatMap((name) => {
      const value = request.headers.get(name);
      return value === null ? [] : [[name, value] as [string, string]];
    });
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const send = async () => (await current()).fetch({ method: request.method, path: `${url.pathname}${url.search}`, headers, ...(body === undefined ? {} : { body }) });
    try {
      return await send().catch(async (error: unknown) => {
        if ((await session.catch(() => undefined))?.closed === undefined) throw error;
        return send();
      });
    } catch (error) {
      return new Response(`The Toodo server could not be reached through the relay: ${error instanceof Error ? error.message : String(error)}\n`, { status: 502 });
    }
  };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { relay: { type: "string", default: DEFAULT_RELAY } } });
  const hostId = positionals[0] ?? "";
  if (!HOST_ID_PATTERN.test(hostId) || !/^wss?:\/\/[^/\s]+\/?$/.test(values.relay)) {
    console.error("usage: bun enroll-proxy.ts <hostId> [--relay <ws or wss origin>]");
    process.exit(2);
  }
  const open = () => connectSession({ relay: values.relay, hostId });
  let first: ClientSession;
  try {
    first = await open();
  } catch (error) {
    console.error(`The Toodo server ${hostId} could not be reached through the relay (${error instanceof Error ? error.message : String(error)}): it must be running with remote access on.`);
    process.exit(1);
  }
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: enrollProxy(open, first) });
  setTimeout(() => process.exit(0), LIFETIME_MS).unref();
  console.log(`ENROLL_PROXY http://127.0.0.1:${server.port}`);
}
