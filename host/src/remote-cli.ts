// `toodo remote`: remote access from a terminal on the server, for a machine whose web app is not reachable yet (a server
// with no screen and no inbound port). It asks the running server's `/api/remote` on loopback (server/src/http/remote.ts)
// with the web token of its data directory, as Settings > Machines & accounts > Remote access does.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { RemoteAccessView, RemoteOp } from "../../src/lib/remote-access.ts";
import { WEB_TOKEN_FILE } from "../../server/src/http/tokens.ts";

export const REMOTE_USAGE = `Usage: toodo remote connect | status | disconnect | forget

Turns remote access through toodo.dev on and off from a terminal on this machine, the same switch
as Settings > Machines & accounts > Remote access in the web app. The server must be running.

  connect     sign this machine in to toodo.dev and turn remote access on: prints the approval
              link and code to open on any device, then waits until the relay is online (Ctrl-C
              stops waiting; the sign-in goes on in the server)
  status      print what remote access is doing; exits 0 when it is on, 3 when it is not
  disconnect  turn remote access off; the machine stays signed in, so connect turns it back on
  forget      turn it off and sign this machine out of toodo.dev`;

export const WAIT_MS = 2_000;

export type RemoteDeps = {
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly log: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
};

/** The running server: its loopback origin and its data directory, which holds the web token. */
export type RemoteServer = { readonly base: string; readonly dataDir: string };

/** The link that opens the app built for the relay at a host id, as Settings shows it (relayLink in src/web/server.ts). */
const relayLink = (hostId: string): string => `https://app.toodo.dev/#host=${hostId}`;

export const describeRemote = (view: RemoteAccessView): string[] => {
  const app = view.relayHost === undefined ? [] : [`  App link: ${relayLink(view.relayHost)} (open it on your phone or another computer)`];
  switch (view.state) {
    case "off":
      return ["Remote access is off; toodo remote connect turns it on."];
    case "connecting":
      return [
        `Approve this machine on ${view.service}:`,
        `  Open:  ${view.verificationUrl}`,
        `  Code:  ${view.userCode} (check that the approval page shows the same code)`,
        `  The request expires at ${new Date(view.expiresAt * 1000).toISOString()}.`,
      ];
    case "stopped":
      return [`Remote access is off; this machine is signed in as ${view.handle} (${view.url}), and toodo remote connect turns it on.`];
    case "starting":
      return [`Turning remote access on for ${view.handle}...`];
    case "online":
      return [`Remote access is online: ${view.url}`, ...app];
    case "relay":
      return [`Remote access is online through the relay; ${view.url} opens another machine of ${view.handle}.`, ...app];
    case "failed":
      return [`Remote access failed: ${view.error}`];
  }
};

const isOn = (view: RemoteAccessView): boolean => view.state === "online" || view.state === "relay";

const ask = async (d: RemoteDeps, server: RemoteServer, op?: RemoteOp): Promise<RemoteAccessView> => {
  const tokenFile = join(server.dataDir, WEB_TOKEN_FILE);
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch {
    throw new Error(`no web token at ${tokenFile}; start the server once (it writes it), or pass the server's --data-dir`);
  }
  const url = `${server.base}/api/remote`;
  let reply: Response;
  try {
    reply = await d.fetch(url, op === undefined
      ? { headers: { authorization: `Bearer ${token}` } }
      : { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ op }) });
  } catch (e) {
    throw new Error(`the server does not answer on ${server.base} (${e instanceof Error ? e.message : String(e)}); start it first`);
  }
  if (reply.status === 404) throw new Error(`the server on ${server.base} runs without remote access (no host); run it as the toodo service`);
  if (!reply.ok) {
    const failure = (await reply.json().catch(() => null)) as { message?: string } | null;
    throw new Error(`${op === undefined ? "GET" : "POST"} ${url} answered HTTP ${reply.status}: ${failure?.message ?? reply.statusText}`);
  }
  return (await reply.json()) as RemoteAccessView;
};

/** Prints each new state of the sign-in until remote access is on (0) or it failed or was turned off (1). */
const waitOnline = async (d: RemoteDeps, server: RemoteServer, first: RemoteAccessView): Promise<number> => {
  let view = first;
  let shown = "";
  for (;;) {
    const text = describeRemote(view).join("\n");
    if (text !== shown) {
      d.log(text);
      if (view.state === "connecting") d.log("Waiting for the approval (Ctrl-C stops waiting; the sign-in goes on in the server).");
      shown = text;
    }
    if (isOn(view)) return 0;
    if (view.state === "failed" || view.state === "off" || view.state === "stopped") return 1;
    await d.sleep(WAIT_MS);
    view = await ask(d, server);
  }
};

export const remoteCommand = async (d: RemoteDeps, server: RemoteServer, argv: readonly string[]): Promise<number> => {
  const [op, ...extra] = argv;
  if (extra.length > 0) throw new Error(`unexpected argument ${JSON.stringify(extra[0])}\n\n${REMOTE_USAGE}`);
  switch (op) {
    case "connect":
      return waitOnline(d, server, await ask(d, server, "connect"));
    case "status": {
      const view = await ask(d, server);
      for (const line of describeRemote(view)) d.log(line);
      return isOn(view) ? 0 : 3;
    }
    case "disconnect":
    case "forget": {
      const view = await ask(d, server, op);
      for (const line of describeRemote(view)) d.log(line);
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      d.log(REMOTE_USAGE);
      return op === undefined ? 2 : 0;
    default:
      throw new Error(`unknown remote command ${JSON.stringify(op)}\n\n${REMOTE_USAGE}`);
  }
};
