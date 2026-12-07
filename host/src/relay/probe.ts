// Measures a client session to a host through the relay (docs/relay.md, "Measuring a host"): how long the WebSocket,
// the handshake, and a first request take, then the same again after the session is dropped, once per round.
//
//   bun host/src/relay/probe.ts <hostId> [--relay wss://relay.toodo.dev] [--path /api/devices] [--token-file <path>] [--rounds 3]
//
// It prints one JSON line per connection and exits 1 when any request fails.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { connectSession } from "../../../src/lib/relay/session.ts";
import { HOST_ID_PATTERN } from "../../../src/lib/relay/wire.ts";
import { DEFAULT_RELAY } from "./uplink.ts";

export type Measured = {
  readonly round: number;
  readonly kind: "connect" | "reconnect";
  readonly sessionMs: number;
  readonly requestMs: number;
  readonly status: number;
};

export async function measure(options: {
  readonly relay: string;
  readonly hostId: string;
  readonly path: string;
  readonly token?: string;
  readonly rounds: number;
}): Promise<Measured[]> {
  const results: Measured[] = [];
  const headers: Record<string, string> = options.token === undefined ? {} : { authorization: `Bearer ${options.token}` };
  for (let round = 1; round <= options.rounds; round++) {
    for (const kind of ["connect", "reconnect"] as const) {
      const started = performance.now();
      const session = await connectSession({ relay: options.relay, hostId: options.hostId });
      const ready = performance.now();
      const response = await session.fetch({ path: options.path, headers });
      await response.arrayBuffer();
      const answered = performance.now();
      // Dropping the session is what a phone that loses its network does; the next connection is its reconnect.
      session.close();
      results.push({ round, kind, sessionMs: Math.round(ready - started), requestMs: Math.round(answered - ready), status: response.status });
    }
  }
  return results;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      relay: { type: "string", default: DEFAULT_RELAY },
      path: { type: "string", default: "/api/devices" },
      "token-file": { type: "string" },
      rounds: { type: "string", default: "3" },
    },
  });
  const hostId = positionals[0] ?? "";
  const rounds = Number(values.rounds);
  if (!HOST_ID_PATTERN.test(hostId) || !Number.isInteger(rounds) || rounds < 1) {
    console.error("usage: bun host/src/relay/probe.ts <hostId> [--relay <origin>] [--path <path>] [--token-file <path>] [--rounds <n>]");
    process.exit(2);
  }
  const token = values["token-file"] === undefined ? undefined : (await readFile(values["token-file"], "utf8")).trim();
  const results = await measure({ relay: values.relay, hostId, path: values.path, rounds, ...(token === undefined ? {} : { token }) });
  for (const result of results) console.log(JSON.stringify(result));
  process.exit(results.every((result) => result.status < 500) ? 0 : 1);
}
