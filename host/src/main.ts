// The Toodo host: the core serves HTTP on the main thread and the Dori supervisor runs in a Worker, in one process.
// The host's own code on this thread must not block it, so it makes no *Sync calls (host/src/sync-check.test.ts checks).
import type { Server } from "bun";
import { timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { type Config, configFromEnv, parsePublicUrl } from "../../server/src/http/config.ts";
import { mainPortClient } from "../../server/src/http/auth.ts";
import { ADMIN_TOKEN_FILE, loadToken } from "../../server/src/http/tokens.ts";
import { type Core, openCore, SERVE_OPTIONS, stopServing } from "../../server/src/main.ts";
import { channelOf } from "../../server/src/commands/updates.ts";
import { inCompiledBinary, VERSION } from "../../server/src/surface/version.ts";
import { DEFAULT_REMOTE_SERVICE, RELAY_APPS } from "../../src/lib/remote-access.ts";
import { GitHubFeed } from "./github-feed.ts";
import { RemoteAccess } from "./remote/remote-access.ts";
import { DEFAULT_RELAY, loadRelayKey, RelayUplink, type RelayState, relayForward } from "./relay/uplink.ts";
import { DirectListener, type DirectState } from "./relay/direct.ts";
import type { DoriConfigStore } from "../../src/lib/dori-config.ts";
import type { DoriSecretStore } from "../../src/lib/dori-secrets.ts";
import { defaultDataDirs, doriMaxAge, gatewayProbe, healthcheckPaths, healthcheckSwitch, httpProbe, readPingFile, startHealthcheck } from "./healthcheck.ts";
import type { LaneEndedMessage } from "./protocol.ts";
import { type SupervisorEvent, SupervisorHost, type SupervisorSnapshot, type SupervisorTunables, workerSpawner } from "./supervisor.ts";
import { errorMessage } from "./util.ts";

/** Whether this runs as the binary `bun build --compile` made rather than from a checkout. */
const COMPILED = inCompiledBinary(import.meta.url);

/** A file of the repository by its path from the root. `bun build --compile` puts the bundle at the binary's root
 * and the extra entry points under it by their path from the repository root (scripts/build-binary.sh). */
const repositoryFile = (path: string): URL => new URL(COMPILED ? `./${path}` : `../../${path}`, import.meta.url);

const SUPERVISOR_WORKER = "dori/skills/dori-mode/scripts/src/supervise-worker.ts";
/**
 * The supervisor Worker's entry. A release loads it from Dori's source in the bundle's dori-src/, with the dependencies
 * `toodo init` installed there (host/src/dori-install.ts); the binary itself does not carry it.
 */
const SUPERVISOR_ENTRY = COMPILED
  ? pathToFileURL(join(dirname(process.execPath), "..", "dori-src", SUPERVISOR_WORKER))
  : repositoryFile(SUPERVISOR_WORKER);
/** Dori's config file for the Settings page, loaded by URL like the Worker entry so Dori's code stays out of the host's. */
const DORI_CONFIG_EDIT = repositoryFile("dori/skills/dori-mode/scripts/src/config-edit.ts");

/** The config file Dori reads (`DORI_CONFIG`, else `~/.dori/config.json`), as the core serves it. */
const loadDoriConfigStore = async (entry: URL = DORI_CONFIG_EDIT): Promise<DoriConfigStore> => {
  const module = (await import(entry.href)) as { readonly doriConfigStore: () => DoriConfigStore };
  return module.doriConfigStore();
};

/** Dori's secret store for the Settings page, loaded by URL like the config file. */
const DORI_SECRETS_EDIT = repositoryFile("dori/skills/dori-mode/scripts/src/secrets-edit.ts");

/** The secrets Dori hands to lanes, as the core lists and changes them; the core never sees a value. */
export const loadDoriSecretStore = async (entry: URL = DORI_SECRETS_EDIT): Promise<DoriSecretStore> => {
  const module = (await import(entry.href)) as { readonly doriSecretStore: () => DoriSecretStore };
  return module.doriSecretStore();
};

type CoreFetch = (request: Request, server: Server<undefined>) => Response | Promise<Response>;

export type HostOptions = {
  readonly listen: { readonly hostname: string; readonly port: number };
  /** The core's handler for every request except a local caller's `/api/host`. */
  readonly core: CoreFetch;
  /** The supervisor Worker's entry, or `off` for safe mode: the core alone. */
  readonly supervisor: URL | string | "off";
  readonly tunables?: Partial<SupervisorTunables>;
  readonly log?: (line: string) => void;
  /** The relay uplink's state, when the host keeps one. */
  readonly relay?: () => RelayState;
  /** The direct listener's state, when the host keeps one. */
  readonly direct?: () => DirectState;
  /** The bearer token `POST /admin/reload-supervisor` takes; without one that path goes to the core like any other. */
  readonly adminToken?: string;
};

/**
 * Reloads the supervisor Worker: the way to do what SIGHUP does where there are no signals (Windows). Only a caller on
 * this machine reaches it, with the data directory's admin-token: a request through a reverse proxy or the relay (a
 * loopback peer with forwarding headers) is refused whatever token it brings.
 */
export const RELOAD_PATH = "/admin/reload-supervisor";

export type HostStatus = {
  readonly supervisor: SupervisorSnapshot | { readonly state: "off" };
  readonly relay?: RelayState;
  readonly direct?: DirectState;
};

export type Host = {
  readonly url: URL;
  readonly status: () => HostStatus;
  readonly supervisor: SupervisorHost | undefined;
  readonly reloadSupervisor: () => Promise<void>;
  readonly stop: () => Promise<void>;
};

export const eventLine = (event: SupervisorEvent): string => {
  switch (event.kind) {
    case "started": return `HOST_SUPERVISOR_STARTED start=${event.start}`;
    case "ready": return `HOST_SUPERVISOR_READY start=${event.start}`;
    case "failed":
      return `HOST_SUPERVISOR_FAILED start=${event.start} ${event.retryInMs === null ? "no restart" : `restart in ${event.retryInMs} ms`}: ${event.reason}`;
    case "breaker-open": return `HOST_SUPERVISOR_BREAKER_OPEN ${event.failures} failures; next try in ${event.retryInMs} ms`;
    case "stopped": return `HOST_SUPERVISOR_STOPPED start=${event.start}${event.forced ? " (terminated at the stop deadline)" : ""}`;
  }
};

export const startHost = (options: HostOptions): Host => {
  const log = options.log ?? ((line: string) => { console.log(line); });
  const supervisor = options.supervisor === "off"
    ? undefined
    : new SupervisorHost(workerSpawner(options.supervisor), {
      tunables: options.tunables,
    });
  supervisor?.on((event) => { log(eventLine(event)); });
  const status = (): HostStatus => ({
    supervisor: supervisor?.snapshot() ?? { state: "off" },
    ...(options.relay === undefined ? {} : { relay: options.relay() }),
    ...(options.direct === undefined ? {} : { direct: options.direct() }),
  });
  const reloadSupervisor = async () => {
    if (!supervisor) return;
    log("HOST_SUPERVISOR_RELOAD");
    await supervisor.reload();
  };
  const admin = options.adminToken === undefined ? undefined : Buffer.from(`Bearer ${options.adminToken}`);
  const reloadRequest = async (request: Request, local: boolean): Promise<Response> => {
    if (!local) return new Response("Toodo: the supervisor is reloaded only from this machine\n", { status: 403 });
    if (request.method !== "POST") return new Response("Toodo: POST to reload the supervisor\n", { status: 405, headers: { allow: "POST" } });
    const sent = Buffer.from(request.headers.get("authorization") ?? "");
    if (admin === undefined || sent.length !== admin.length || !timingSafeEqual(sent, admin)) {
      return new Response(`Toodo: send the token in the data directory's ${ADMIN_TOKEN_FILE} as Authorization: Bearer\n`, { status: 401 });
    }
    if (!supervisor) return new Response("Toodo: the supervisor is off (TOODO_SUPERVISOR=off or no Dori)\n", { status: 409 });
    await reloadSupervisor();
    return Response.json({ reloaded: true });
  };
  const server = Bun.serve({
    hostname: options.listen.hostname,
    port: options.listen.port,
    ...SERVE_OPTIONS,
    fetch: (request, server) => {
      const path = new URL(request.url).pathname;
      if (path !== "/api/host" && (path !== RELOAD_PATH || admin === undefined)) return options.core(request, server);
      const local = mainPortClient(server.requestIP(request)?.address ?? null, request.headers).local;
      if (path === RELOAD_PATH) return reloadRequest(request, local);
      return local
        ? Response.json(status())
        : options.core(request, server);
    },
  });
  if (supervisor) supervisor.start();
  else log("HOST_SAFE_MODE TOODO_SUPERVISOR=off: the supervisor Worker is not started");
  const url = new URL(`http://${server.hostname?.includes(":") ? `[${server.hostname}]` : server.hostname}:${server.port}`);
  log(`HOST_LISTENING ${url.href} pid=${process.pid}`);
  return {
    url,
    status,
    supervisor,
    reloadSupervisor,
    stop: async () => {
      await supervisor?.stop();
      await stopServing(server, "toodo");
    },
  };
};

/**
 * Whether the supervisor runs. A checkout runs it. A release runs it once `toodo init` set Dori up, which gives the
 * service the bun Dori's CLI runs with as `DORI_BUN` (`dori`); until then (its setup failed) a release is off.
 */
export const parseSupervisorSwitch = (value: string | undefined, compiled = false, dori = false): "on" | "off" => {
  if (value === undefined || value === "") return compiled && !dori ? "off" : "on";
  if (value === "on" && compiled && !dori) {
    throw new Error("TOODO_SUPERVISOR=on needs Dori set up with this release: run toodo init");
  }
  if (value === "on") return "on";
  if (value === "off") return "off";
  throw new Error(`TOODO_SUPERVISOR must be on or off, got ${JSON.stringify(value)}`);
};

/** `TOODO_RELAY`: the relay's `ws:` or `wss:` origin, `wss://relay.toodo.dev` when unset, or `off`. */
export const parseRelay = (value: string | undefined): string | "off" => {
  if (value === undefined || value === "") return DEFAULT_RELAY;
  if (value === "off") return "off";
  const url = URL.parse(value);
  if (url === null || (url.protocol !== "wss:" && url.protocol !== "ws:") || url.pathname !== "/" || url.search !== "")
    throw new Error(`TOODO_RELAY must be a ws: or wss: origin or off, got ${JSON.stringify(value)}`);
  return url.origin;
};

/** The direct listener's address when `TOODO_DIRECT` is unset: every interface, on the port after the core's. */
const DEFAULT_DIRECT = { hostname: "0.0.0.0", port: 47618 } as const;

/** `TOODO_DIRECT`: the direct listener's `a.b.c.d:port` or `[v6]:port`, {@link DEFAULT_DIRECT} when unset, or `off`. */
const parseDirect = (value: string | undefined): { readonly hostname: string; readonly port: number } | "off" => {
  if (value === undefined || value === "") return DEFAULT_DIRECT;
  if (value === "off") return "off";
  const match = /^(?:(\d{1,3}(?:\.\d{1,3}){3})|\[([0-9A-Fa-f:.]+)\]):(\d{1,5})$/.exec(value);
  const port = Number(match?.[3]);
  const v4 = match?.[1];
  if (match === null || port > 65535 || (v4 !== undefined && v4.split(".").some((part) => Number(part) > 255)))
    throw new Error(`TOODO_DIRECT must be host:port or off, got ${JSON.stringify(value)}`);
  return { hostname: v4 ?? match[2]!, port };
};

/** Runs the host until SIGTERM or SIGINT: `bun host/src/main.ts` in a checkout, `toodo serve` in a release. */
export const runHost = async (): Promise<void> => {
  // The core reads the same TOODO_* environment as toodo-server (server/src/http/config.ts).
  let config: Config;
  let mode: "on" | "off";
  let service: string;
  let relayOrigin: string;
  let directListen: ReturnType<typeof parseDirect>;
  let healthcheck: Awaited<ReturnType<typeof healthcheckSwitch>>;
  try {
    config = configFromEnv((name) => process.env[name]);
    mode = parseSupervisorSwitch(process.env.TOODO_SUPERVISOR, COMPILED, Boolean(process.env.DORI_BUN));
    service = parsePublicUrl(process.env.TOODO_REMOTE_SERVICE ?? DEFAULT_REMOTE_SERVICE);
    relayOrigin = parseRelay(process.env.TOODO_RELAY);
    directListen = parseDirect(process.env.TOODO_DIRECT);
    healthcheck = await healthcheckSwitch(process.env.TOODO_HEALTHCHECK, config.dataDir, await defaultDataDirs(process.env));
  } catch (e) {
    console.error(`toodo: ${errorMessage(e)}`);
    process.exit(2);
  }
  let core: Core;
  // The core is served before the host starts the supervisor; its scheduled-jobs requests reach the Worker once it runs.
  let supervisor: SupervisorHost | undefined;
  // The core listens for ended lanes as it opens, before the supervisor exists.
  const laneEnds = new Set<(event: LaneEndedMessage) => void>();
  // The core's remote port: a free loopback port, opened for the first request the relay uplink forwards.
  let remotePort: Server<undefined> | null = null;
  const remotePortNumber = async () => {
    remotePort ??= Bun.serve({ hostname: "127.0.0.1", port: 0, ...SERVE_OPTIONS, fetch: core.remoteFetch });
    return remotePort.port!;
  };
  const relayKey = relayOrigin === "off" ? undefined : await loadRelayKey(config.dataDir);
  const remote = await RemoteAccess.load({
    dataDir: config.dataDir,
    service,
    machine: hostname(),
    ...(relayKey === undefined ? {} : { relayHost: relayKey.hostId, relay: relayOrigin }),
    relayApp: RELAY_APPS[channelOf(VERSION)],
  });
  try {
    core = await openCore(config, {
      remote,
      ...(mode === "off" ? {} : {
        schedules: (request) => supervisor?.schedules(request) ?? Promise.reject(new Error("the supervisor has not started")),
        reviewSummary: {
          connected: () => supervisor?.snapshot().state === "running",
          request: (order) => supervisor?.reviewSummary(order) ?? Promise.reject(new Error("the supervisor has not started")),
        },
        machines: (request) => supervisor?.machines(request) ?? Promise.reject(new Error("the supervisor has not started")),
        lanes: {
          stage: (request) => supervisor?.manualStart(request) ?? Promise.reject(new Error("the supervisor has not started")),
          machines: (request) => supervisor?.laneMachines(request) ?? Promise.reject(new Error("the supervisor has not started")),
          discard: (request) => supervisor?.manualDiscard(request) ?? Promise.reject(new Error("the supervisor has not started")),
          ofTask: (request) => supervisor?.taskLanes(request) ?? Promise.reject(new Error("the supervisor has not started")),
          end: (request) => supervisor?.endLane(request) ?? Promise.reject(new Error("the supervisor has not started")),
          onEnded: (listener) => {
            const hear = (event: LaneEndedMessage) => { listener(event, event.cause); };
            laneEnds.add(hear);
            return () => { laneEnds.delete(hear); };
          },
          terminal: (request) => supervisor?.terminal(request) ?? Promise.reject(new Error("the supervisor has not started")),
          conversation: (request) => supervisor?.conversation(request) ?? Promise.reject(new Error("the supervisor has not started")),
          toolOutput: (request) => supervisor?.toolOutput(request) ?? Promise.reject(new Error("the supervisor has not started")),
          dir: (request) => supervisor?.dir(request) ?? Promise.reject(new Error("the supervisor has not started")),
          commands: (request) => supervisor?.commands(request) ?? Promise.reject(new Error("the supervisor has not started")),
          file: (request) => supervisor?.file(request) ?? Promise.reject(new Error("the supervisor has not started")),
          send: (request) => supervisor?.send(request) ?? Promise.reject(new Error("the supervisor has not started")),
          answer: (request) => supervisor?.answer(request) ?? Promise.reject(new Error("the supervisor has not started")),
          onOutput: (listener) => supervisor?.onTerminalOutput(listener) ?? (() => {}),
        },
        serverUpdate: {
          status: () => supervisor?.serverUpdateStatus() ?? Promise.reject(new Error("the supervisor has not started")),
          start: () => supervisor?.serverUpdateStart() ?? Promise.reject(new Error("the supervisor has not started")),
        },
      }),
      doriConfig: await loadDoriConfigStore(),
      doriSecrets: await loadDoriSecretStore(),
      // The relay reaches only the core, so the core serves the host's status there behind its gate.
      hostStatus: () => host.status(),
    });
  } catch (e) {
    console.error(`toodo: ${errorMessage(e)}`);
    process.exit(1);
  }
  // Remote paths through the relay run only while remote access is on (signed in to toodo.dev and switched on).
  const forward = relayForward(remotePortNumber);
  const relay = relayKey === undefined
    ? undefined
    : new RelayUplink({ relay: relayOrigin, key: relayKey, forward });
  // The same sessions straight from the LAN or this machine, with the uplink's identity, while remote access is on.
  const direct = relay === undefined || directListen === "off"
    ? undefined
    : new DirectListener({ listen: directListen, hostId: relay.state.hostId, identity: relay.identity, forward });
  const host = startHost({
    listen: config.listen,
    core: core.fetch,
    supervisor: mode === "off" ? "off" : SUPERVISOR_ENTRY,
    ...(relay === undefined ? {} : { relay: () => relay.state }),
    ...(direct === undefined ? {} : { direct: () => direct.state }),
    // Created once with the core's data directory, which only the owner may enter.
    adminToken: loadToken(join(config.dataDir, ADMIN_TOKEN_FILE)),
  });
  // HOST_LISTENING is out, so a stop request may arrive at any point from here on: handle it before any await.
  // `health` starts after the ping file is read; stop works whether or not it exists yet.
  let health: ReturnType<typeof startHealthcheck> | undefined;
  // The account's GitHub event queue on toodo.dev, read for the supervisor whenever this machine is signed in there.
  const githubFeed = host.supervisor === undefined ? undefined : new GitHubFeed({
    service,
    token: () => remote.machineToken(),
    deliver: (events) => supervisor?.githubEvents(events) ?? false,
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log("HOST_STOPPING");
    // A ping in flight may retry for 40 s; stopping must not wait for it (TimeoutStopSec in host/toodo.service).
    void health?.stop();
    relay?.stop();
    githubFeed?.stop();
    direct?.setOn(false);
    void Promise.all([host.stop(), remote.stop(), remotePort && stopServing(remotePort, "toodo remote port")]).then(() => core.close()).then(() => {
      console.log("HOST_STOPPED");
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  supervisor = host.supervisor;
  supervisor?.onJob((job) => { core.machineJob(job); });
  supervisor?.onLaneEnded((event) => { for (const hear of laneEnds) hear(event); });
  core.listening(Number(host.url.port));
  void remote.resume();
  githubFeed?.start();
  if (relay !== undefined) {
    console.log(`HOST_RELAY host ${relay.state.hostId} at ${relayOrigin}, online while remote access is on`);
    const follow = () => {
      relay.setToken(remote.relayToken());
      direct?.setOn(remote.relayToken() !== null);
      // Remote access came on, so toodo.dev answers: an uplink the relay refused while it could not tell dials now.
      const { state } = remote.view();
      if (state === "online") relay.redial();
    };
    remote.subscribe(follow);
    follow();
  }
  if (healthcheck.on) {
    const paths = healthcheckPaths(process.env);
    const urls = await readPingFile(paths.pingFile);
    // The core is probed over loopback, whatever address it listens on.
    const local = new URL(host.url);
    if (local.hostname === "0.0.0.0") local.hostname = "127.0.0.1";
    if (local.hostname === "[::]") local.hostname = "[::1]";
    health = urls.toodo === undefined && urls.dori === undefined ? undefined : startHealthcheck(urls, {
      probes: { toodo: httpProbe(local), dori: gatewayProbe(paths.gatewayStatus, doriMaxAge(process.env.DORI_MAX_AGE_MS)) },
      log: (line) => { console.log(line); },
    });
    console.log(health
      ? `HOST_HEALTHCHECK_ON ${[urls.toodo && "toodo", urls.dori && "dori"].filter(Boolean).join(" and ")} every minute, ping URLs from ${paths.pingFile}`
      : `HOST_HEALTHCHECK_OFF no HC_TOODO_URL or HC_DORI_URL in ${paths.pingFile}`);
  } else {
    console.log(`HOST_HEALTHCHECK_OFF (${healthcheck.reason})`);
  }
  process.on("SIGHUP", () => { void host.reloadSupervisor(); });
};

if (import.meta.main) await runHost();
