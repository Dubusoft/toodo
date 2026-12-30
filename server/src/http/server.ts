// The HTTP routes: the API behind the web token or a device token, and the web app.
// MCP (`/mcp`, with the agent's chat
// attachments) is served by `server/src/mcp/`, and in public mode the OAuth server of
// `server/src/oauth/` answers `/oauth` and `/.well-known`.

import { statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { deviceId } from "../domain/device.ts";
import { chatAttachmentId } from "../domain/chat.ts";
import { CommandError } from "../commands/errors.ts";
import { McpEndpoint } from "../mcp/mcp.ts";
import type { ClientMetadataFetcher } from "../oauth/clients.ts";
import { OAuthServer } from "../oauth/routes.ts";
import { LANE_ACTIVITY_TEXT_MAX } from "../../../src/lib/supervisor-status.ts";
import { clearWorkspaceMachine } from "../storage/workspaces.ts";
import * as attachments from "./attachments.ts";
import { type Caller, failed } from "./auth.ts";
import { FailedAttempts, text } from "../surface/auth.ts";
import type * as B from "../../../src/lib/api.ts";
import { CLIENT_HEADER } from "../../../src/lib/api.ts";
import type { DoriConfigStore } from "../../../src/lib/dori-config.ts";
import type { DoriSecretStore } from "../../../src/lib/dori-secrets.ts";
import * as devices from "./devices.ts";
import { DoriConfigRoutes } from "./dori-config.ts";
import { DORI_SECRETS_BODY_LIMIT, DoriSecretsRoutes } from "./dori-secrets.ts";
import {
  PASSWORD_ALL_WINDOW_MS,
  PASSWORD_ATTEMPTS_IN_ALL,
  PASSWORD_ATTEMPTS_PER_PEER,
  PASSWORD_PEER_WINDOW_MS,
  type PasswordSignIn,
  passwordSignIn,
  passwordState,
} from "./password.ts";
import { accountSignIn, accountState, serverPlatform, SignIns, signInCommands } from "./sign-in.ts";
import * as files from "./files.ts";
import { LANE_FILE_MAX_BYTES } from "../../../src/lib/lane-conversation.ts";
import { conversation as laneConversation, answer as laneAnswer, commands as laneCommands, dir as laneDir, file as laneFile, LANE_SEND_BODY_LIMIT, send as laneSend, toolOutput as laneToolOutput } from "./lane-conversation.ts";
import { LANE_ACTION_BODY_LIMIT, LANE_OPEN_BODY_LIMIT, type LaneBridge, LaneRoutes } from "./lane-terminal.ts";
import * as machines from "./machines.ts";
import { ManualLaneRoutes } from "./manual-lane.ts";
import * as remote from "./remote.ts";
import * as runnerEnroll from "./runner-enroll.ts";
import * as push from "./push.ts";
import * as reviewSummary from "./review-summary-request.ts";
import * as rpc from "./rpc.ts";
import type { Services } from "./services.ts";
import * as setup from "./setup.ts";
import * as schedules from "./supervisor-schedules.ts";
import * as serverUpdate from "./server-update.ts";
import { SupervisorStatusFeed } from "./supervisor-status.ts";

/** The sign-ins one address may start per minute. */
const SIGN_IN_STARTS_PER_MINUTE = 20;

export type RouterOptions = {
  readonly services: Services;
  readonly webToken: string;
  readonly mcpToken: string;
  /** The web build of the frontend; without it only the API is served. */
  readonly webDir: string | null;
  /** Fetches the metadata documents of OAuth clients that name one as their `client_id`. */
  readonly clientMetadata: ClientMetadataFetcher;
  /** The supervisor's scheduled jobs, when it runs beside the core (the host). */
  readonly schedules?: schedules.ScheduleBridge;
  /** Asks Dori's lead for review summaries, when the supervisor runs beside the core (the host). */
  readonly reviewSummary?: reviewSummary.ReviewSummaryBridge;
  /** Dori's config file, which the Settings page edits (the host); without it `/api/dori/config` is 404. */
  readonly doriConfig?: DoriConfigStore;
  /** Dori's secret store, which the Settings page lists and changes (the host); without it `/api/dori/secrets` is 404. */
  readonly doriSecrets?: DoriSecretStore;
  /** Settings > Agent, when the supervisor runs beside the core (the host). */
  readonly machines?: machines.MachineBridge;
  /** The machines jobs the supervisor sends; without it the job stream stays empty. */
  readonly machineJobs?: machines.MachineJobFeed;
  /** This server's addresses for a pasted command (`machines.serverAddresses`), known once it listens; none without it. */
  readonly serverAddresses?: () => readonly string[];
  /** Manual lanes and their web terminals, when the supervisor runs beside the core (the host); without it those routes are 503. */
  readonly lanes?: LaneBridge;
  /** The server's own update through the supervisor (the host); without it `/api/server-update` says it is unsupported. */
  readonly serverUpdate?: serverUpdate.ServerUpdateBridge;
  /** Remote access through toodo.dev, which the host runs; without it `/api/remote` is 404. */
  readonly remote?: remote.RemoteBridge;
  /** The host's status for `/api/host` behind the gate, where relayed requests reach it: the host's
   * main port answers that path itself before the core. Without it `/api/host` is 404. */
  readonly hostStatus?: () => unknown;
  /** What the sign-in commands name: the file holding the web token and the main port's
   * address on loopback, known once the server listens; the file holding the server
   * password's hash, which password sign-in reads; and whether that password is taken over
   * plain HTTP from a private network (`Config.passwordOverPrivateHttp`). */
  readonly signIn: {
    readonly webTokenFile: string;
    readonly passwordFile: string;
    readonly passwordOverPrivateHttp: boolean;
    readonly origin: () => string;
    /** The setup code a browser on another machine sets up a fresh server with (`setup.ts`). */
    readonly setupCode: string;
  };
};

/** What the server tells a request about itself: its address, whether it came from this
 * machine, and that an event stream must not time out. */
export type Connection = {
  /** The client's address: the socket's on the main port, or the one the relay uplink forwards.
   * Wrong tokens lock this address out. */
  readonly peer: string;
  /** Whether the request came from this machine itself: a loopback peer on the main port. A
   * relayed request never is, though the uplink forwards it over loopback. */
  readonly local: boolean;
  /** Whether the request did not cross the network in clear: it came from this machine, or over HTTPS
   * through a reverse proxy on it. A relayed request never is: it signs in with its toodo.dev account. */
  readonly secure: boolean;
  /** Whether the client is on a private network (`isPrivateNetwork`), directly or through a proxy on this
   * machine. A relayed request never is. */
  readonly privateNetwork: boolean;
  /** Whether the host's relay uplink forwarded the request (`Core.remoteFetch`). */
  readonly relayed: boolean;
  readonly keepOpen: () => void;
};

export type Handler = (request: Request, connection: Connection) => Promise<Response>;

type ApiRoute = (
  request: Request,
  caller: Caller,
  params: string[],
  connection: Connection,
) => Response | Promise<Response>;

const NOT_FOUND = (): Response => new Response(null, { status: 404 });

/** The largest body of the `/api` requests served without a token. */
const SIGN_IN_BODY_LIMIT = 4096;

/** The body as text, or `null` once it runs past `limit` bytes, which are all it reads. */
async function smallBody(request: Request, limit: number): Promise<string | null> {
  return (await smallBytes(request, limit))?.toString("utf8") ?? null;
}

/** The bytes of `request`'s body, or `null` once it runs past `limit` bytes. */
async function smallBytes(request: Request, limit: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body !== null) {
    for await (const chunk of request.body) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

/** The largest body of `PUT /mcp/lead-activity`, well past an activity with the longest step. */
const LEAD_ACTIVITY_BODY_LIMIT = 2048;

/** The longest step of a lead activity, in characters. */
const ACTIVITY_STEP_LIMIT = 120;

/** Every kind of work the lead may be doing, so a kind the app cannot name is refused. */
const ACTIVITY_DOINGS: Record<B.ChatActivityDoing, true> = {
  thinking: true, writing: true, reading: true, searching: true, editing: true, running: true, messages: true,
  replying: true, lanes: true, tasks: true, delegating: true, working: true,
};

/** `body` as a lead activity change: unset, or a known kind with valid optional text and step; `undefined` for
 * anything else. Only the fields of the contract are kept. */
function activityChange(body: string): B.ChatActivityChanged | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || !("activity" in value)) return undefined;
  const activity: unknown = value.activity;
  if (activity === null) return { activity: null };
  if (typeof activity !== "object" || !("doing" in activity) || !("step" in activity)) return undefined;
  const { doing, step } = activity;
  if (typeof doing !== "string" || !Object.hasOwn(ACTIVITY_DOINGS, doing)) return undefined;
  const stepOk = step === null ||
    (typeof step === "string" && step.length > 0 && [...step].length <= ACTIVITY_STEP_LIMIT && !/[\r\n]/.test(step));
  const text = "text" in activity ? activity.text : undefined;
  const textOk = text === undefined ||
    (typeof text === "string" && text.length > 0 && [...text].length <= LANE_ACTIVITY_TEXT_MAX && !/[\r\n]/.test(text));
  return stepOk && textOk
    ? { activity: { doing: doing as B.ChatActivityDoing, step, ...(text === undefined ? {} : { text }) } }
    : undefined;
}

function methodNotAllowed(allowed: readonly string[]): Response {
  return new Response(null, { status: 405, headers: { allow: allowed.join(",") } });
}

/** A path segment as axum's `Path` extractor decodes it; `null` when it is not text. */
function segment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** An `i64` path parameter, or the `400` axum answers for one that does not parse. */
function int(raw: string, run: (value: number) => Response | Promise<Response>): Response | Promise<Response> {
  const value = /^[+-]?\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) return text(400, `Invalid URL: Cannot parse \`${raw}\` to a \`i64\``);
  return run(value);
}

/** Serves `relative` from `dir`, else `index.html` for paths of the app such as `/tasks/1`. */
function staticFile(dir: string, pathname: string, method: string): Response {
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
  const decoded = segment(pathname);
  if (decoded === null || decoded.includes("\0")) return NOT_FOUND();
  const relative = normalize(decoded).replace(/^[/\\]+/, "");
  const parts = relative.split(sep);
  let path = parts.includes("..") ? null : join(dir, relative);
  if (path !== null) {
    try {
      const stat = statSync(path);
      if (stat.isDirectory()) path = join(path, "index.html");
      if (!statSync(path).isFile()) path = null;
    } catch {
      path = null;
    }
  }
  return new Response(Bun.file(path ?? join(dir, "index.html")));
}

export function createHandler(options: RouterOptions): Handler {
  const { services } = options;
  const gate: devices.Gate = {
    services,
    sharedToken: options.webToken,
    mcpToken: options.mcpToken,
    attempts: new FailedAttempts(),
  };
  const signIns = new SignIns();
  // Every start counts, so one address cannot flood sign-ins even with bodies that fail.
  const signInStarts = new FailedAttempts(SIGN_IN_STARTS_PER_MINUTE);
  const platform = serverPlatform();
  const commands = (code: string) => signInCommands(code, options.signIn.origin(), options.signIn.webTokenFile);
  const password: PasswordSignIn = {
    file: options.signIn.passwordFile,
    overPrivateHttp: options.signIn.passwordOverPrivateHttp,
    perPeer: new FailedAttempts(PASSWORD_ATTEMPTS_PER_PEER, undefined, PASSWORD_PEER_WINDOW_MS),
    all: new FailedAttempts(PASSWORD_ATTEMPTS_IN_ALL, undefined, PASSWORD_ALL_WINDOW_MS),
  };
  const supervisorStatus = new SupervisorStatusFeed();
  const scheduleBridge = options.schedules ?? null;
  const reviewSummaryBridge = options.reviewSummary ?? null;
  const doriConfig = options.doriConfig ? new DoriConfigRoutes(options.doriConfig) : null;
  const doriSecrets = options.doriSecrets ? new DoriSecretsRoutes(options.doriSecrets, password, gate) : null;
  const secretsBody = (request: Request) => smallBody(request, DORI_SECRETS_BODY_LIMIT);
  const secretName = (raw: string, run: (name: string) => Promise<Response>) => {
    const name = segment(raw);
    return name === null ? NOT_FOUND() : run(name);
  };
  const machineBridge = options.machines ?? null;
  const machineJobs = options.machineJobs ?? new machines.MachineJobFeed();
  const remoteBridge = options.remote ?? null;
  const serverUpdateBridge = options.serverUpdate ?? null;
  const hostStatus = options.hostStatus ?? null;
  const lanes = new LaneRoutes(services, options.lanes ?? null);
  const manualLanes = new ManualLaneRoutes(services, options.lanes ?? null, lanes);
  const laneKey = (raw: string, run: (key: string) => Promise<Response>) => {
    const key = segment(raw);
    return key === null ? NOT_FOUND() : run(key);
  };

  // Routes behind the gate, by method and path pattern.
  const routes: Array<[string, RegExp, ApiRoute]> = [
    ["POST", /^\/api\/rpc\/([^/]+)$/, async (request, _caller, [command]) => {
      const name = segment(command!);
      if (name === null) return text(400, "Invalid URL: the command is not UTF-8");
      return rpc.handle(services, name, await request.text(), request.headers.get(CLIENT_HEADER));
    }],
    ["GET", /^\/api\/events$/, (request, _caller, _params, connection) => {
      connection.keepOpen();
      // A header value that is not an id of ours makes the stream resync.
      const stream = services.events.stream(request.headers.get("last-event-id"));
      return new Response(stream.body(), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }],
    ["GET", /^\/api\/supervisor\/status$/, (request, _caller, _params, connection) => {
      connection.keepOpen();
      return supervisorStatus.stream(new URL(request.url).searchParams.get("watch") !== "0");
    }],
    ["GET", /^\/api\/supervisor\/schedules$/, () => schedules.list(scheduleBridge)],
    ["POST", /^\/api\/supervisor\/schedules$/, (request) => schedules.change(scheduleBridge, request)],
    ["GET", /^\/api\/supervisor\/review-summary$/, async (request) =>
      reviewSummary.status(services, reviewSummaryBridge, new URL(request.url).searchParams)],
    ["POST", /^\/api\/supervisor\/review-summary$/, (request) => reviewSummary.ask(services, reviewSummaryBridge, request)],
    ["GET", /^\/api\/machines$/, () => machines.list(machineBridge)],
    // A removed machine's workspaces stay, under no machine, and the navigation drops it at once.
    ["POST", /^\/api\/machines$/, (request) => machines.change(machineBridge, request, (machine) => {
      if (clearWorkspaceMachine(services.storage, machine) > 0) services.workspacesChanged();
      supervisorStatus.forget(machine);
    }, async () => remoteBridge === null ? null : remoteBridge.relayLink())],
    ["GET", /^\/api\/machines\/addresses$/, () => machines.addresses(options.serverAddresses?.() ?? [])],
    ["GET", /^\/api\/machines\/jobs$/, (_request, _caller, _params, connection) => {
      connection.keepOpen();
      return machineJobs.stream();
    }],
    ["GET", /^\/api\/machines\/([^/]+)\/config$/, (_request, _caller, [label]) => {
      const decoded = segment(label!);
      return decoded === null ? NOT_FOUND() : machines.config(machineBridge, decoded);
    }],
    ["GET", /^\/api\/machines\/([^/]+)\/omo$/, (_request, _caller, [label]) => {
      const decoded = segment(label!);
      return decoded === null ? NOT_FOUND() : machines.omoModels(machineBridge, decoded);
    }],
    ["GET", /^\/api\/server-update$/, () => serverUpdate.status(serverUpdateBridge)],
    ["POST", /^\/api\/server-update$/, async (request) =>
      serverUpdate.start(serverUpdateBridge, await smallBody(request, serverUpdate.START_BODY_LIMIT))],
    ["GET", /^\/api\/host$/, () => hostStatus === null ? NOT_FOUND() : Response.json(hostStatus())],
    ["GET", /^\/api\/remote$/, () => remote.state(remoteBridge)],
    ["POST", /^\/api\/remote$/, (request, caller, _params, connection) => remote.change(remoteBridge, caller, connection.local, request)],
    ["GET", /^\/api\/github$/, () => remote.github(remoteBridge)],
    ["GET", /^\/api\/dori\/config$/, () => doriConfig?.get() ?? NOT_FOUND()],
    ["PUT", /^\/api\/dori\/config$/, async (request) => doriConfig ? doriConfig.put(await request.text()) : NOT_FOUND()],
    ["GET", /^\/api\/dori\/models$/, () => doriConfig?.models() ?? NOT_FOUND()],
    ["GET", /^\/api\/dori\/secrets$/, (_request, caller, _params, connection) => doriSecrets?.get(caller, connection) ?? NOT_FOUND()],
    ["POST", /^\/api\/dori\/secrets$/, async (request, caller, _params, connection) =>
      doriSecrets ? doriSecrets.add(caller, connection, await secretsBody(request)) : NOT_FOUND()],
    ["PUT", /^\/api\/dori\/secrets\/([^/]+)$/, (request, caller, [name], connection) =>
      doriSecrets ? secretName(name!, async (decoded) => doriSecrets.replace(caller, connection, decoded, await secretsBody(request))) : NOT_FOUND()],
    ["DELETE", /^\/api\/dori\/secrets\/([^/]+)$/, (request, caller, [name], connection) =>
      doriSecrets ? secretName(name!, async (decoded) => doriSecrets.remove(caller, connection, decoded, await secretsBody(request))) : NOT_FOUND()],
    ["POST", /^\/api\/tasks\/([^/]+)\/manual-start$/, (request, caller, [id], connection) =>
      int(id!, async (value) =>
        manualLanes.start(caller, connection, value, await smallBody(request, LANE_OPEN_BODY_LIMIT), request.headers.get(CLIENT_HEADER)))],
    ["POST", /^\/api\/workspaces\/([^/]+)\/lanes$/, (request, caller, [id], connection) =>
      int(id!, async (value) => manualLanes.open(caller, connection, value, await smallBody(request, LANE_OPEN_BODY_LIMIT)))],
    ["GET", /^\/api\/lane-machines$/, (_request, caller, _params, connection) => manualLanes.machines(caller, connection)],
    ["GET", /^\/api\/supervisor\/lanes\/([^/]+)\/conversation$/, (request, caller, [key], connection) =>
      lanes.refuseWatch(caller, connection)
        ?? laneKey(key!, (decoded) => laneConversation(options.lanes ?? null, decoded, request, connection.keepOpen))],
    ["GET", /^\/api\/supervisor\/lanes\/([^/]+)\/tool-output$/, (request, caller, [key], connection) =>
      lanes.refuseWatch(caller, connection)
        ?? laneKey(key!, (decoded) => laneToolOutput(options.lanes ?? null, decoded, request))],
    ["GET", /^\/api\/supervisor\/lanes\/([^/]+)\/dir$/, (request, caller, [key], connection) =>
      lanes.refuseWatch(caller, connection)
        ?? laneKey(key!, (decoded) => laneDir(options.lanes ?? null, decoded, request))],
    ["GET", /^\/api\/supervisor\/lanes\/([^/]+)\/commands$/, (_request, caller, [key], connection) =>
      lanes.refuseWatch(caller, connection)
        ?? laneKey(key!, (decoded) => laneCommands(options.lanes ?? null, decoded))],
    ["POST", /^\/api\/supervisor\/lanes\/([^/]+)\/messages$/, (request, caller, [key], connection) =>
      lanes.refuseControl(caller, connection)
        ?? laneKey(key!, async (decoded) => laneSend(options.lanes ?? null, decoded, await smallBody(request, LANE_SEND_BODY_LIMIT)))],
    ["POST", /^\/api\/supervisor\/lanes\/([^/]+)\/files$/, (request, caller, [key], connection) =>
      lanes.refuseControl(caller, connection)
        ?? laneKey(key!, async (decoded) => laneFile(options.lanes ?? null, decoded, request, await smallBytes(request, LANE_FILE_MAX_BYTES)))],
    ["POST", /^\/api\/supervisor\/lanes\/([^/]+)\/answer$/, (request, caller, [key], connection) =>
      lanes.refuseControl(caller, connection)
        ?? laneKey(key!, async (decoded) => laneAnswer(options.lanes ?? null, decoded, await smallBody(request, LANE_SEND_BODY_LIMIT)))],
    ["POST", /^\/api\/lanes\/([^/]+)\/end$/, (_request, caller, [key], connection) =>
      laneKey(key!, async (decoded) => lanes.endLane(caller, connection, decoded))],
    ["POST", /^\/api\/lanes\/([^/]+)\/terminal$/, (request, caller, [key], connection) =>
      laneKey(key!, async (decoded) => lanes.open(caller, connection, decoded, await smallBody(request, LANE_OPEN_BODY_LIMIT)))],
    ["POST", /^\/api\/lanes\/([^/]+)\/terminal\/watch$/, (request, caller, [key], connection) =>
      laneKey(key!, async (decoded) => lanes.watch(caller, connection, decoded, await smallBody(request, LANE_OPEN_BODY_LIMIT)))],
    ["GET", /^\/api\/lanes\/([^/]+)\/terminal$/, (request, caller, [key], connection) =>
      laneKey(key!, (decoded) => lanes.stream(request, caller, connection, decoded))],
    ["POST", /^\/api\/lanes\/([^/]+)\/terminal\/([^/]+)\/actions$/, (request, caller, [key, id], connection) =>
      laneKey(key!, async (decoded) => {
        const lease = segment(id!);
        return lease === null ? NOT_FOUND() : lanes.action(caller, connection, decoded, lease, await smallBody(request, LANE_ACTION_BODY_LIMIT));
      })],
    ["GET", /^\/api\/backups\/export$/, () => files.exportDatabase(services)],
    ["POST", /^\/api\/backups\/restore$/, (request) => files.restore(services, request)],
    ["GET", /^\/api\/backups\/([^/]+)$/, (_request, _caller, [name]) => {
      const decoded = segment(name!);
      return decoded === null ? NOT_FOUND() : files.download(services, decoded);
    }],
    ["POST", /^\/api\/chat\/attachments$/, (request) =>
      attachments.upload(services, "user", new URL(request.url).searchParams.get("name") ?? "", request)],
    ["GET", /^\/api\/chat\/attachments\/([^/]+)$/, (_request, _caller, [id]) =>
      int(id!, (value) => attachments.send(services, chatAttachmentId(value)))],
    ["GET", /^\/api\/devices$/, (_request, caller) => devices.list(services, caller)],
    ["POST", /^\/api\/devices\/([^/]+)\/revoke$/, (_request, caller, [id]) =>
      int(id!, (value) => devices.revoke(services, caller, deviceId(value)))],
    ["POST", /^\/api\/sign-in\/approve\/([^/]+)$/, (_request, caller, [code]) => devices.approveSignIn(signIns, caller, segment(code!))],
    ["GET", /^\/api\/push$/, (_request, caller) => push.state(services, caller)],
    ["PUT", /^\/api\/push\/subscription$/, async (request, caller) => push.subscribe(services, caller, await request.text())],
    ["DELETE", /^\/api\/push\/subscription$/, (_request, caller) => push.unsubscribe(services, caller)],
    ["PUT", /^\/api\/push\/native$/, async (request, caller) => push.registerNative(services, caller, await request.text())],
    ["DELETE", /^\/api\/push\/native$/, (_request, caller) => push.unregisterNative(services, caller)],
    ["PUT", /^\/api\/push\/settings$/, async (request, caller) => push.saveSettings(services, caller, await request.text())],
    ["POST", /^\/api\/push\/test$/, (_request, caller) => push.test(services, caller)],
    ["POST", /^\/api\/push\/settled$/, async (request) => push.settled(services, await request.text())],
    ["PUT", /^\/api\/push\/activity$/, async (request, caller) => push.activity(services, caller, await request.text())],
  ];

  async function api(request: Request, pathname: string, connection: Connection): Promise<Response> {
    // The gate guards every `/api` path: other paths stay 404 (or the web app) rather than
    // 401, and unknown API paths are 404 behind the token instead of the web app. Starting a
    // sign-in and waiting for it are how a browser without a token gets one, so they alone are
    // open, with a sign-in by a toodo.dev grant or the server password, and the first-run setup
    // (`setup.ts`) of a fresh server; approving a command's code takes the shared token.
    if (pathname === "/api/setup") {
      if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
      return setup.state(gate, password, remoteBridge, connection);
    }
    if (pathname === "/api/setup/password" || pathname === "/api/setup/link") {
      if (request.method !== "POST") return methodNotAllowed(["POST"]);
      const body = await smallBody(request, SIGN_IN_BODY_LIMIT);
      if (body === null) return text(413, `Toodo API: a setup request is at most ${SIGN_IN_BODY_LIMIT} bytes.\n`);
      return pathname === "/api/setup/password"
        ? setup.setPassword(gate, password, remoteBridge, options.signIn.setupCode, body, connection)
        : setup.startLink(gate, password, remoteBridge, options.signIn.setupCode, body, connection);
    }
    if (pathname === "/api/sign-in/password" && (request.method === "GET" || request.method === "HEAD")) {
      return passwordState(password, connection);
    }
    if (pathname === "/api/sign-in/account" && (request.method === "GET" || request.method === "HEAD")) {
      return accountState(remoteBridge);
    }
    if (
      pathname === "/api/sign-in" ||
      pathname === "/api/sign-in/wait" ||
      pathname === "/api/sign-in/account" ||
      pathname === "/api/sign-in/password"
    ) {
      if (request.method !== "POST") {
        return methodNotAllowed(pathname === "/api/sign-in/password" || pathname === "/api/sign-in/account" ? ["GET", "HEAD", "POST"] : ["POST"]);
      }
      const body = await smallBody(request, SIGN_IN_BODY_LIMIT);
      if (body === null) return text(413, `Toodo API: a sign-in request is at most ${SIGN_IN_BODY_LIMIT} bytes.\n`);
      if (pathname === "/api/sign-in/account") return accountSignIn(gate, remoteBridge, body, connection.peer);
      if (pathname === "/api/sign-in/password") return passwordSignIn(gate, password, body, connection);
      return pathname === "/api/sign-in"
        ? devices.startSignIn(gate.attempts, signInStarts, signIns, body, platform, commands, connection.peer)
        : devices.collectSignIn(services, signIns, body);
    }
    if (pathname === "/api/pairing" || pathname === "/api/pairing/redeem") return devices.pairingGone();
    const caller = devices.requireAccess(gate, request, pathname, connection.peer);
    if (caller instanceof Response) return caller;
    const allowed: string[] = [];
    for (const [method, pattern, route] of routes) {
      const match = pattern.exec(pathname);
      if (match === null) continue;
      if (method === request.method || (method === "GET" && request.method === "HEAD")) {
        return route(request, caller, match.slice(1), connection);
      }
      allowed.push(method);
    }
    return allowed.length > 0 ? methodNotAllowed(allowed) : NOT_FOUND();
  }

  const mcp = new McpEndpoint(services, { mcp: options.mcpToken, web: options.webToken });
  const authorization = services.publicUrl === null ? null : new OAuthServer({
    issuer: services.publicUrl,
    webToken: options.webToken,
    storage: services.storage,
    fetcher: options.clientMetadata,
  });

  /** Chat apps signed in over OAuth may not use the chat, like its MCP tools: it is for the
   * agent with the MCP token. */
  const localOnly = (refusal: string) =>
    failed(new CommandError("notPermitted", `${refusal}; use the MCP token of the server`));

  /** `/mcp` and the agent's chat attachments under it, behind the MCP token. */
  function agent(request: Request, pathname: string, connection: Connection): Response | Promise<Response> {
    const access = mcp.admit(request, connection.peer, connection.local);
    if (access instanceof Response) return access;
    // The supervisor Worker of this process, and nothing else: loopback and the MCP token,
    // even in public mode, where chat apps reach /mcp from anywhere.
    const supervisor = access.kind === "static" && connection.local;
    if (pathname === "/mcp/supervisor-status") {
      if (!supervisor) return localOnly("the supervisor status is local-only");
      if (request.method === "PUT") return supervisorStatus.push(request);
      if (request.method === "GET") return supervisorStatus.count();
      return methodNotAllowed(["GET", "PUT"]);
    }
    if (pathname === "/mcp/lead-activity") {
      if (!supervisor) return localOnly("the lead activity is local-only");
      if (request.method !== "PUT") return methodNotAllowed(["PUT"]);
      return (async () => {
        const body = await smallBody(request, LEAD_ACTIVITY_BODY_LIMIT);
        if (body === null) return text(413, `the lead activity is larger than ${LEAD_ACTIVITY_BODY_LIMIT} bytes`);
        const change = activityChange(body);
        if (change === undefined) return text(400, "the body is not a lead activity");
        services.leadActivity(change.activity);
        return new Response(null, { status: 204 });
      })();
    }
    if (pathname === "/mcp/attachments") {
      if (request.method !== "POST") return methodNotAllowed(["POST"]);
      if (access.kind !== "static") return localOnly("chat attachments are local-only");
      return attachments.upload(services, "agent", new URL(request.url).searchParams.get("name") ?? "", request);
    }
    const file = /^\/mcp\/attachments\/([^/]+)$/.exec(pathname);
    if (file !== null) {
      if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
      if (access.kind !== "static") return localOnly("chat attachments are local-only");
      return int(file[1]!, (value) => attachments.send(services, chatAttachmentId(value)));
    }
    return mcp.serve(request, access);
  }

  return async (request, connection) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return api(request, pathname, connection);
    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) return agent(request, pathname, connection);
    if (pathname.startsWith(runnerEnroll.ENROLL_PREFIX)) return runnerEnroll.route(machineBridge, request, pathname);
    if (authorization === null) {
      if (pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/")) return NOT_FOUND();
    } else {
      const answer = authorization.route(request, pathname, connection.peer);
      if (answer !== null) return answer;
    }
    return options.webDir === null ? NOT_FOUND() : staticFile(options.webDir, pathname, request.method);
  };
}
