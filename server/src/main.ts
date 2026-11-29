// `toodo-server` on Bun: serves Toodo on one port, the web app and its API, on the database
// of its data directory.

import { existsSync } from "node:fs";
import type { DoriConfigStore } from "../../src/lib/dori-config.ts";
import type { MachineJob } from "../../src/lib/machines.ts";
import type { Server } from "bun";
import { join } from "node:path";
import { Backups, importFile, startAutomaticBackups } from "./commands/backup.ts";
import { ChatState } from "./commands/chat.ts";
import { storageMessage } from "./commands/errors.ts";
import { AccessVerifier, httpKeySource } from "./http/access.ts";
import { type Config, configFromEnv, type Listen } from "./http/config.ts";
import { EventLog } from "./http/event-log.ts";
import { isLoopback, peerAddress, tunnelClient } from "./http/auth.ts";
import { type MachineBridge, MachineJobFeed } from "./http/machines.ts";
import { createHandler } from "./http/server.ts";
import { publicOrigin, type RemoteBridge } from "./http/remote.ts";
import { loopbackOrigin } from "./http/sign-in.ts";
import type { ScheduleBridge } from "./http/supervisor-schedules.ts";
import { Services } from "./http/services.ts";
import { createPrivateDir, loadToken, MCP_TOKEN_FILE, newInstance, WEB_TOKEN_FILE } from "./http/tokens.ts";
import { programVersion } from "./http/version.ts";
import { httpClientMetadataFetcher } from "./oauth/clients.ts";
import { Push, PushWorker } from "./push/push.ts";
import { createDatabase, openConnections, openWriter } from "./storage/database.ts";
import { Storage } from "./storage/storage.ts";

export const DATABASE_FILE = "toodo.sqlite3";

const WAIT_CHECK_PERIOD_MS = 5000;

/** How long open requests may finish once shutdown starts. Event streams never end on
 * their own, so without it one open browser tab would keep the server running. */
const SHUTDOWN_DEADLINE_MS = 5000;

/** How long a connection may stay idle, longer than the stall timeout of uploads so that a
 * stalled upload gets its `408` first. */
const IDLE_TIMEOUT_SECONDS = 40;

const USAGE = `Usage: toodo-server [--version]
       toodo-server import FILE

Serves Toodo on one port: the web app and its API.
--version prints the version, which is the version of the Toodo release it came from.
import adds the workspaces and tasks of the Toodo database FILE to the data in
TOODO_DATA_DIR, after a pre-restore backup; stop the running server first.

Environment:
  TOODO_LISTEN    address to listen on (default 127.0.0.1:47616)
  TOODO_TUNNEL_LISTEN
                  second address, for a tunnel connector such as cloudflared on
                  this machine, e.g. 127.0.0.1:47617: requests there count as
                  remote, by the client address the connector forwards in
                  CF-Connecting-IP or X-Forwarded-For (unset by default)
  TOODO_DATA_DIR  database, backups, and access tokens
                  (default $XDG_DATA_HOME/toodo-server or ~/.local/share/toodo-server)
  TOODO_WEB_DIR   web build of the frontend (\`npm run build\` writes dist-web);
                  without it only the API is served
  TOODO_PUBLIC_URL
                  public HTTPS origin, e.g. https://toodo.example.com (unset by default)
  TOODO_PUSH_SUBJECT
                  contact for push services in notifications, a mailto: or https: URL
                  (default https://github.com/Dubusoft/toodo)
  TOODO_CF_ACCESS_TEAM_DOMAIN, TOODO_CF_ACCESS_AUD
                  Cloudflare Access team domain (e.g. myteam.cloudflareaccess.com)
                  and application AUD tag; with both set, /api accepts the
                  request's Access JWT instead of a token (unset by default)
  TOODO_CHAT_AGENT_NAME
                  name the chat shows for the agent connected over MCP
                  (default Dori)
  TOODO_CHAT_AGENT_AVATAR
                  avatar of that agent, an https: URL or a path on this
                  server such as /avatar.png (unset by default)
`;

function address(listen: Listen): string {
  return listen.hostname.includes(":") ? `[${listen.hostname}]:${listen.port}` : `${listen.hostname}:${listen.port}`;
}

/** The database of the data directory, created there when it is missing; opening its
 * writer migrates it. */
function databasePath(config: Config): string {
  const path = join(config.dataDir, DATABASE_FILE);
  if (!existsSync(path)) {
    createDatabase(path);
  }
  return path;
}

function runImport(config: Config, source: string): void {
  createPrivateDir(config.dataDir);
  const backups = Backups.load(config.dataDir);
  const db = openWriter(databasePath(config));
  try {
    const { safety, summary } = importFile(new Storage(db), backups, source);
    console.log(`Saved the data before the import as ${safety.path}`);
    console.log(`Imported ${summary.workspaces} workspaces and ${summary.tasks} tasks from ${source}.`);
    if (summary.taskIdOffset > 0) {
      console.log(`Task #N of the imported database is task #(N + ${summary.taskIdOffset}) here.`);
    }
  } finally {
    db.close();
  }
}

/** Options of the `Bun.serve` that serves the core, here or in the host (`host/src/main.ts`). */
export const SERVE_OPTIONS = {
  idleTimeout: IDLE_TIMEOUT_SECONDS,
  // Uploads are streamed to disk and checked against their own limits.
  maxRequestBodySize: Number.MAX_SAFE_INTEGER,
} as const;

/** The Toodo core on the database of a data directory, ready to be served by a `Bun.serve`
 * with {@link SERVE_OPTIONS}. */
export type Core = {
  readonly fetch: (request: Request, server: Server<undefined>) => Promise<Response>;
  /** The handler of the tunnel port (`TOODO_TUNNEL_LISTEN`), where no request is local. */
  readonly tunnelFetch: (request: Request, server: Server<undefined>) => Promise<Response>;
  /** Records the port the core is served on and prints where it serves what. */
  readonly listening: (port: number) => void;
  /** Stops the background work and closes the database; the server has stopped serving. */
  readonly close: () => Promise<void>;
  /** Streams a machines job's latest state, as the supervisor sent it, to the open Machines & accounts sections. */
  readonly machineJob: (job: MachineJob) => void;
};

/** Stops `server`, letting open requests finish for {@link SHUTDOWN_DEADLINE_MS}. */
export async function stopServing(server: Server<undefined>, name: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    server.stop(false).then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), SHUTDOWN_DEADLINE_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!finished) {
    console.error(`${name}: stopping with connections still open after ${SHUTDOWN_DEADLINE_MS / 1000}s`);
    await server.stop(true);
  }
}

/**
 * What the host adds to the core it serves: the supervisor's scheduled jobs and its Machines & accounts requests,
 * Dori's config file for the Settings page, and remote access through toodo.dev.
 */
export type CoreOptions = {
  readonly schedules?: ScheduleBridge;
  readonly machines?: MachineBridge;
  readonly doriConfig?: DoriConfigStore;
  readonly remote?: RemoteBridge;
};

export async function openCore(config: Config, options: CoreOptions = {}): Promise<Core> {
  createPrivateDir(config.dataDir);
  const connections = openConnections(databasePath(config));
  const storage = new Storage(connections.writer);
  const reader = new Storage(connections.reader);
  const backups = Backups.load(config.dataDir);
  const mcpTokenPath = join(config.dataDir, MCP_TOKEN_FILE);
  const mcpToken = loadToken(mcpTokenPath);
  const webTokenPath = join(config.dataDir, WEB_TOKEN_FILE);
  const webToken = loadToken(webTokenPath);
  const push = await Push.load(config.dataDir, config.pushSubject);
  const pushWorker = new PushWorker(storage.db, push, () => storage.listAllTasks());
  const instance = newInstance();
  const services = new Services({
    storage,
    reader,
    publicUrl: () => publicOrigin(config.publicUrl, options.remote),
    backups,
    events: new EventLog(),
    mcp: { url: "", token: mcpToken, error: null, instance, lastRejection: null },
    push,
    pushWorker,
    chat: new ChatState(config.chatAgent),
    attachmentDir: join(config.dataDir, "attachments"),
  });
  const stopBackups = startAutomaticBackups(storage, backups);
  const endDueWaits = () => {
    try {
      for (const workspace of storage.endDueWaits()) services.tasksChanged(workspace);
    } catch (error) {
      console.error(`toodo: cannot end due task waits: ${storageMessage(error)}`);
    }
  };
  // Waits that ended while the server was stopped end on start.
  endDueWaits();
  const waitChecks = setInterval(endDueWaits, WAIT_CHECK_PERIOD_MS);

  let access: AccessVerifier | null = null;
  if (config.access !== null) {
    console.log(`toodo-server: /api accepts Cloudflare Access sign-ins from ${config.access.issuer}`);
    access = new AccessVerifier(config.access, httpKeySource());
  }
  const machineJobs = new MachineJobFeed();
  // Port 0 listens on a free port, which the sign-in commands name once it is known.
  let origin = loopbackOrigin(config.listen);
  const handle = createHandler({
    services,
    machineJobs,
    webToken,
    mcpToken,
    access,
    webDir: config.webDir,
    clientMetadata: httpClientMetadataFetcher(),
    ...(options.schedules ? { schedules: options.schedules } : {}),
    ...(options.doriConfig ? { doriConfig: options.doriConfig } : {}),
    ...(options.machines ? { machines: options.machines } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
    signIn: { webTokenFile: webTokenPath, origin: () => origin },
  });
  return {
    machineJob: (job) => { machineJobs.push(job); },
    fetch: (request, server) => {
      const peer = peerAddress(server.requestIP(request)?.address ?? null);
      return handle(request, { peer, local: isLoopback(peer), keepOpen: () => server.timeout(request, 0) });
    },
    tunnelFetch: (request, server) =>
      handle(request, { peer: tunnelClient(request.headers), local: false, keepOpen: () => server.timeout(request, 0) }),
    listening: (port) => {
      services.mcp.url = `http://127.0.0.1:${port}/mcp`;
      origin = loopbackOrigin(config.listen, port);
      console.log(
        `${programVersion()}: listening on http://${address(config.listen)} (data in ${config.dataDir}, web access token in ${webTokenPath}, MCP token for agents in ${mcpTokenPath}, instance ${instance})`,
      );
      console.log(
        config.webDir === null
          ? "toodo-server: TOODO_WEB_DIR is not set; serving the API only"
          : `toodo-server: serving the web app from ${config.webDir}`,
      );
    },
    close: async () => {
      clearInterval(waitChecks);
      stopBackups();
      await pushWorker.close();
      connections.close();
    },
  };
}

/** Serves `core` on the tunnel port of `config`, if it has one. */
export function serveTunnel(config: Config, core: Core): Server<undefined> | null {
  if (config.tunnelListen === null) return null;
  const { hostname, port } = config.tunnelListen;
  const server = Bun.serve({ hostname, port, ...SERVE_OPTIONS, fetch: core.tunnelFetch });
  console.log(
    `toodo-server: tunnel port on http://${address({ hostname, port: server.port ?? port })}: requests there count as remote, by the address in CF-Connecting-IP or X-Forwarded-For; point only the tunnel connector at it`,
  );
  return server;
}

async function run(config: Config): Promise<void> {
  const core = await openCore(config);
  const server = Bun.serve({ hostname: config.listen.hostname, port: config.listen.port, ...SERVE_OPTIONS, fetch: core.fetch });
  core.listening(server.port ?? config.listen.port);
  const tunnel = serveTunnel(config, core);
  const stop = async () => {
    console.log("toodo-server: stopping");
    await Promise.all([
      stopServing(server, "toodo-server"),
      ...(tunnel === null ? [] : [stopServing(tunnel, "toodo-server tunnel port")]),
    ]);
    await core.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

async function main(args: string[]): Promise<void> {
  if (args.some((arg) => arg === "-h" || arg === "--help")) {
    console.log(USAGE);
    return;
  }
  if (args.some((arg) => arg === "-V" || arg === "--version")) {
    console.log(programVersion());
    return;
  }
  let source: string | null = null;
  if (args.length === 2 && args[0] === "import") source = args[1]!;
  else if (args.length > 0) {
    console.error(`toodo-server: unexpected arguments ${JSON.stringify(args)}\n\n${USAGE}`);
    process.exit(2);
  }
  let config: Config;
  try {
    config = configFromEnv((name) => process.env[name]);
  } catch (error) {
    console.error(`toodo-server: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(2);
  }
  try {
    if (source === null) await run(config);
    else runImport(config, source);
  } catch (error) {
    console.error(`toodo-server: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (import.meta.main) await main(process.argv.slice(2));
