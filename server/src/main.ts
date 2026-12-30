// `toodo-server` on Bun: serves Toodo on one port, the web app and its API, on the database
// of its data directory.

import { existsSync } from "node:fs";
import type { DoriConfigStore } from "../../src/lib/dori-config.ts";
import type { DoriSecretStore } from "../../src/lib/dori-secrets.ts";
import type { MachineJob } from "../../src/lib/machines.ts";
import type { Server } from "bun";
import { join } from "node:path";
import { Backups, importFile, startAutomaticBackups } from "./commands/backup.ts";
import { ChatState } from "./commands/chat.ts";
import { storageMessage } from "./commands/errors.ts";
import { type Config, configFromEnv, type Listen, listensBeyondLoopback, PLAIN_HTTP_WARNING } from "./http/config.ts";
import { EventLog } from "./http/event-log.ts";
import type { LaneBridge } from "./http/lane-terminal.ts";
import { mainPortClient, remoteClient } from "./http/auth.ts";
import { type MachineBridge, MachineJobFeed, serverAddresses } from "./http/machines.ts";
import type { ServerUpdateBridge } from "./http/server-update.ts";
import { createHandler } from "./http/server.ts";
import type { RemoteBridge } from "./http/remote.ts";
import { loopbackOrigin } from "./http/sign-in.ts";
import type { ReviewSummaryBridge } from "./http/review-summary-request.ts";
import type { ScheduleBridge } from "./http/supervisor-schedules.ts";
import { Services } from "./http/services.ts";
import { readPasswordHash, WEB_PASSWORD_FILE } from "./http/password.ts";
import { loadSetupCode, SETUP_CODE_FILE } from "./http/setup.ts";
import { anyDeviceRegistered, retireSupersededDevices } from "./storage/devices.ts";
import { createPrivateDir, loadToken, MCP_TOKEN_FILE, newInstance } from "./http/tokens.ts";
import { programVersion } from "./surface/version.ts";
import { DATABASE_FILE, WEB_TOKEN_FILE } from "./home/data-files.ts";
import { httpClientMetadataFetcher } from "./oauth/clients.ts";
import { Push } from "./push/push.ts";
import { PushWorker } from "./push/worker.ts";
import { copySummary, copyTextAttachments } from "./storage/attachment-documents.ts";
import { watchedTasks } from "./storage/task-watch.ts";
import { createDatabase, openConnections, openWriter } from "./storage/database.ts";
import { Storage } from "./storage/storage.ts";

const WAIT_CHECK_PERIOD_MS = 5000;
/** How often superseded devices are revoked and failed removals at the push gateway retried. */
const DEVICE_CHECK_PERIOD_MS = 60 * 60 * 1000;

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
  TOODO_DATA_DIR  database, backups, and access tokens
                  (default $XDG_DATA_HOME/toodo-server or ~/.local/share/toodo-server)
  TOODO_WEB_DIR   web build of the frontend (\`npm run build\` writes dist-web);
                  without it only the API is served
  TOODO_PUBLIC_URL
                  public HTTPS origin, e.g. https://toodo.example.com (unset by default)
  TOODO_PUSH_SUBJECT
                  contact for push services in notifications, a mailto: or https: URL
                  (default https://github.com/Dubusoft/toodo)
  TOODO_CHAT_AGENT_NAME
                  name the chat shows for the agent connected over MCP
                  (default Dori)
  TOODO_CHAT_AGENT_AVATAR
                  avatar of that agent, an https: URL or a path on this
                  server such as /avatar.png (unset by default)
  TOODO_PASSWORD_OVER_HTTP
                  private takes the server password over plain HTTP from a private
                  network (LAN, VPN), off only over HTTPS or from this machine
                  (default private)
  TOODO_COPY_ATTACHMENTS
                  on copies the text attachments of tasks into documents on
                  start, off does not (default on)
`;

function address(listen: Listen): string {
  return listen.hostname.includes(":") ? `[${listen.hostname}]:${listen.port}` : `${listen.hostname}:${listen.port}`;
}

/** The database of the data directory, created there when it is missing; opening its
 * writer backs up and migrates an older one. */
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
  const db = openWriter(databasePath(config), backups.dir());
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
  /** Handles requests forwarded by the relay uplink, none of which are local.
   * The client address comes from `CF-Connecting-IP`, which the uplink sets. */
  readonly remoteFetch: (request: Request, server: Server<undefined>) => Promise<Response>;
  /** Records the port the core is served on and prints where it serves what. */
  readonly listening: (port: number) => void;
  /** Stops the background work and closes the database; the server has stopped serving. */
  readonly close: () => Promise<void>;
  /** Streams a machines job's latest state, as the supervisor sent it, to the open Settings > Agent sections. */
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
 * What the host adds to the core it serves: the supervisor's scheduled jobs, its orders for review summaries, its
 * Settings > Agent machine requests and its manual lanes, Dori's config file and secret store for the Settings page, and
 * remote access through toodo.dev.
 */
export type CoreOptions = {
  readonly schedules?: ScheduleBridge;
  readonly reviewSummary?: ReviewSummaryBridge;
  readonly machines?: MachineBridge;
  readonly lanes?: LaneBridge;
  /** The server's own update, started from the app and run by the supervisor. */
  readonly serverUpdate?: ServerUpdateBridge;
  readonly doriConfig?: DoriConfigStore;
  readonly doriSecrets?: DoriSecretStore;
  readonly remote?: RemoteBridge;
  /** The host's status, served on `/api/host` to relayed requests. */
  readonly hostStatus?: () => unknown;
};

export async function openCore(config: Config, options: CoreOptions = {}): Promise<Core> {
  createPrivateDir(config.dataDir);
  const backups = Backups.load(config.dataDir);
  const connections = openConnections(databasePath(config), backups.dir());
  const storage = new Storage(connections.writer);
  const reader = new Storage(connections.reader);
  const mcpTokenPath = join(config.dataDir, MCP_TOKEN_FILE);
  const mcpToken = loadToken(mcpTokenPath);
  const webTokenPath = join(config.dataDir, WEB_TOKEN_FILE);
  const webToken = loadToken(webTokenPath);
  const passwordPath = join(config.dataDir, WEB_PASSWORD_FILE);
  const setupCodePath = join(config.dataDir, SETUP_CODE_FILE);
  const setupCode = loadSetupCode(setupCodePath);
  const push = await Push.load(config.dataDir, config.pushSubject, config.pushGateway);
  const pushWorker = new PushWorker(storage.db, push, () => watchedTasks(storage.db));
  const instance = newInstance();
  const services = new Services({
    storage,
    reader,
    publicUrl: config.publicUrl,
    backups,
    events: new EventLog(),
    mcp: { url: "", token: mcpToken, error: null, instance, lastRejection: null, lastAgentAt: null },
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
  const retireSuperseded = () => {
    try {
      retireSupersededDevices(storage.db, storage.now());
    } catch (error) {
      console.error(`toodo: cannot revoke superseded devices: ${storageMessage(error)}`);
    }
  };
  const checkDevices = () => {
    retireSuperseded();
    // Also retries the removals that a failure or a restart left queued.
    services.nativeRegistrations.flush();
  };
  checkDevices();
  const deviceChecks = setInterval(checkDevices, DEVICE_CHECK_PERIOD_MS);

  let closing = false;
  const copyAttachments = async () => {
    try {
      const copy = await copyTextAttachments(storage, services.attachmentDir, () => closing);
      for (const workspace of copy.workspaces) services.tasksChanged(workspace);
      console.log(`toodo: ${copySummary(copy)}`);
    } catch (error) {
      console.error(
        `toodo: cannot copy task attachments to documents; the next start tries the rest: ${storageMessage(error)}`,
      );
    }
  };
  const attachmentCopy = config.copyAttachments ? copyAttachments() : Promise.resolve();

  const machineJobs = new MachineJobFeed();
  // Port 0 listens on a free port, which the sign-in commands name once it is known.
  let origin = loopbackOrigin(config.listen);
  let port = config.listen.port;
  const handle = createHandler({
    services,
    machineJobs,
    serverAddresses: () => serverAddresses(config.listen, port),
    webToken,
    mcpToken,
    webDir: config.webDir,
    clientMetadata: httpClientMetadataFetcher(),
    ...(options.schedules ? { schedules: options.schedules } : {}),
    ...(options.reviewSummary ? { reviewSummary: options.reviewSummary } : {}),
    ...(options.doriConfig ? { doriConfig: options.doriConfig } : {}),
    ...(options.doriSecrets ? { doriSecrets: options.doriSecrets } : {}),
    ...(options.machines ? { machines: options.machines } : {}),
    ...(options.lanes ? { lanes: options.lanes } : {}),
    ...(options.serverUpdate ? { serverUpdate: options.serverUpdate } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
    ...(options.hostStatus ? { hostStatus: options.hostStatus } : {}),
    signIn: {
      webTokenFile: webTokenPath,
      passwordFile: passwordPath,
      passwordOverPrivateHttp: config.passwordOverPrivateHttp,
      origin: () => origin,
      setupCode,
    },
  });
  return {
    machineJob: (job) => { machineJobs.push(job); },
    fetch: (request, server) => {
      const client = mainPortClient(server.requestIP(request)?.address ?? null, request.headers);
      return handle(request, { ...client, relayed: false, keepOpen: () => server.timeout(request, 0) });
    },
    remoteFetch: (request, server) =>
      handle(request, { peer: remoteClient(request.headers), local: false, secure: false, privateNetwork: false, relayed: true, keepOpen: () => server.timeout(request, 0) }),
    listening: (listened) => {
      port = listened;
      services.mcp.url = `http://127.0.0.1:${port}/mcp`;
      origin = loopbackOrigin(config.listen, port);
      console.log(
        `${programVersion()}: listening on http://${address(config.listen)} (data in ${config.dataDir}, web access token in ${webTokenPath}, MCP token for agents in ${mcpTokenPath}, instance ${instance})`,
      );
      if (listensBeyondLoopback(config.listen)) console.error(`toodo-server: warning: ${PLAIN_HTTP_WARNING}`);
      if (readPasswordHash(passwordPath) === null && !anyDeviceRegistered(storage.db)) {
        console.log(
          `toodo-server: not set up yet; a browser on another device sets it up with the setup code ${setupCode} (also in ${setupCodePath})`,
        );
      }
      console.log(
        config.webDir === null
          ? "toodo-server: TOODO_WEB_DIR is not set; serving the API only"
          : `toodo-server: serving the web app from ${config.webDir}`,
      );
    },
    close: async () => {
      clearInterval(waitChecks);
      clearInterval(deviceChecks);
      stopBackups();
      closing = true;
      await attachmentCopy;
      await pushWorker.close();
      await services.nativeRegistrations.close();
      connections.close();
    },
  };
}

async function run(config: Config): Promise<void> {
  const core = await openCore(config);
  const server = Bun.serve({ hostname: config.listen.hostname, port: config.listen.port, ...SERVE_OPTIONS, fetch: core.fetch });
  core.listening(server.port ?? config.listen.port);
  const stop = async () => {
    console.log("toodo-server: stopping");
    await stopServing(server, "toodo-server");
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
