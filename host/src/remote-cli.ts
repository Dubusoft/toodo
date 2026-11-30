// `toodo remote`: remote access from a terminal on the server, for a machine whose web app is not reachable yet (a server
// with no screen and no inbound port). It asks the running server's `/api/remote` on loopback (server/src/http/remote.ts)
// with the web token of its data directory, as Settings > Machines & accounts > Remote access does.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { RELAY_APP, type RemoteAccessView, type RemoteOp } from "../../src/lib/remote-access.ts";
import { WEB_TOKEN_FILE } from "../../server/src/http/tokens.ts";

export const REMOTE_USAGE = `Usage: toodo remote connect [--link CODE] | status | disconnect | forget

Turns remote access through toodo.dev on and off from a terminal on this machine, the same switch
as Settings > Machines & accounts > Remote access in the web app. The server must be running.

  connect     sign this machine in to toodo.dev and turn remote access on: prints the approval
              link and code to open on any device, then waits until the relay is online (Ctrl-C
              stops waiting; the sign-in goes on in the server). With --link, the code of the
              install command on your toodo.dev account page signs it in to that account with
              no approval; a machine already signed in only turns remote access on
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
const relayLink = (hostId: string): string => `${RELAY_APP}/#host=${hostId}`;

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
      return [`Remote access is off; this machine is signed in as ${view.handle}, and toodo remote connect turns it on.`];
    case "starting":
      return [`Turning remote access on for ${view.handle}...`];
    case "online":
      return [`Remote access is online for ${view.handle}.`, ...app];
    case "failed":
      return [`Remote access failed: ${view.error}`];
  }
};

const isOn = (view: RemoteAccessView): boolean => view.state === "online";

const ask = async (d: RemoteDeps, server: RemoteServer, op?: RemoteOp, linkCode?: string): Promise<RemoteAccessView> => {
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
      : { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ op, linkCode }) });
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
  const [op, ...options] = argv;
  let linkCode: string | undefined;
  if (op === "connect" && options[0]?.startsWith("--link")) {
    linkCode = options[0] === "--link" ? options.splice(0, 2)[1] : options.splice(0, 1)[0]!.replace(/^--link=/, "");
    if (!linkCode || linkCode.startsWith("--link")) throw new Error(`--link takes the code of the install command on your toodo.dev account page\n\n${REMOTE_USAGE}`);
  }
  if (options.length > 0) throw new Error(`unexpected argument ${JSON.stringify(options[0])}\n\n${REMOTE_USAGE}`);
  switch (op) {
    case "connect":
      return waitOnline(d, server, await ask(d, server, "connect", linkCode));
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
