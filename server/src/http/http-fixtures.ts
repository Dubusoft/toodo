// A server for the HTTP tests: the routes of `server.ts` on a free loopback port, over a new
// database in a data directory of its own, signed in with the web token `web` and the MCP
// token `agent`, and push messages going to a `FakeTransport`, native ones to a `FakeGateway`.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoriConfigStore } from "../../../src/lib/dori-config.ts";
import type { DoriSecretStore } from "../../../src/lib/dori-secrets.ts";
import { Backups } from "../commands/backup.ts";
import { ChatState } from "../commands/chat.ts";
import type { ClientMetadataFetcher } from "../oauth/clients.ts";
import { FakeGateway, FakeTransport, testGateway, testPush } from "../push/testing.ts";
import { PushWorker } from "../push/worker.ts";
import { openConnections } from "../storage/database.ts";
import { Storage } from "../storage/storage.ts";
import { createDatabase } from "../storage/testing.ts";
import { mainPortClient, remoteClient } from "./auth.ts";
import { EventLog } from "./event-log.ts";
import { createHandler } from "./server.ts";
import { Services } from "./services.ts";
import type { MachineBridge, MachineJobFeed } from "./machines.ts";
import type { RemoteBridge } from "./remote.ts";
import type { LaneBridge } from "./lane-terminal.ts";
import type { ReviewSummaryBridge } from "./review-summary-request.ts";
import type { ScheduleBridge } from "./supervisor-schedules.ts";
import type { ServerUpdateBridge } from "./server-update.ts";

export const WEB = "web";
export const AGENT = "agent";
/** The setup code of every test server. */
export const SETUP_CODE = "7K2M-9QXD-4TRB";

export type TestServer = {
  readonly url: string;
  /** The same routes on a port that treats every request as relayed. */
  readonly remoteUrl: string;
  readonly dir: string;
  readonly services: Services;
  readonly transport: FakeTransport;
  readonly gateway: FakeGateway;
  /** Sends a request with `token` as the bearer token, if any. */
  fetch(method: string, path: string, init?: { token?: string; body?: RequestInit["body"]; headers?: Record<string, string> }): Promise<Response>;
  /** Sends a JSON body; the answer's body is its JSON, else its text. */
  send(method: string, path: string, token: string, body: unknown): Promise<{ status: number; body: any }>;
  close(): void;
};

export type TestServerOptions = {
  webDir?: string;
  restoreLimit?: number;
  attachmentLimit?: number;
  /** Public mode's origin, which mounts the OAuth server. */
  publicUrl?: string;
  clientMetadata?: ClientMetadataFetcher;
  /** The supervisor's scheduled jobs, as the host hands them over. */
  schedules?: ScheduleBridge;
  /** The orders for review summaries, as the host hands them over. */
  reviewSummary?: ReviewSummaryBridge;
  /** Manual lanes, their terminals, and their conversations, as the host hands them over. */
  lanes?: LaneBridge;
  doriConfig?: DoriConfigStore;
  doriSecrets?: DoriSecretStore;
  /** Settings > Agent, as the host hands it over, and the jobs the supervisor sends. */
  machines?: MachineBridge;
  machineJobs?: MachineJobFeed;
  /** This server's own addresses for a pasted command. */
  serverAddresses?: () => readonly string[];
  /** Remote access through toodo.dev, as the host hands it over. */
  remote?: RemoteBridge;
  /** The server's own update, as the host hands it over. */
  serverUpdate?: ServerUpdateBridge;
  /** The host's status for `/api/host`, as the host hands it over. */
  hostStatus?: () => unknown;
  /** Whether native notifications go through the fake gateway; on unless `false`
   * (`TOODO_PUSH_GATEWAY=off`). */
  nativePush?: boolean;
  /** Whether announced chat changes notify the devices; not unless `true`. */
  notify?: boolean;
  /** `Config.passwordOverPrivateHttp`; on unless given. */
  passwordOverPrivateHttp?: boolean;
};

/** Signs a browser in by command as the sign-in screen and the command on the server's machine
 * do: starts a sign-in asking for `device`, approves its code with the web token, and collects
 * the registration. A refused start answers as it is. */
export async function signInDevice(server: TestServer, device: unknown): Promise<{ status: number; body: any }> {
  const post = (path: string, body: unknown) =>
    server.fetch("POST", path, { body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const answer = async (response: Response) => {
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: text };
    }
  };
  const started = await post("/api/sign-in", device);
  if (started.status !== 201) return answer(started);
  const { request, code } = (await started.json()) as { request: string; code: string };
  const approved = await server.fetch("POST", `/api/sign-in/approve/${code}`, { token: WEB });
  if (approved.status !== 200) throw new Error(`approving ${code} answered ${approved.status}: ${await approved.text()}`);
  return answer(await post("/api/sign-in/wait", { request }));
}

const noClientMetadata: ClientMetadataFetcher = async (url) => {
  throw new Error(`the test server fetches no client metadata, such as ${url}`);
};

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), "toodo-http-"));
  const database = join(dir, "toodo.sqlite3");
  createDatabase(database);
  const connections = openConnections(database);
  const transport = new FakeTransport();
  const gateway = new FakeGateway();
  let url = "";
  const push = await testPush(transport, undefined, options.nativePush === false ? null : await testGateway(gateway));
  const services = new Services({
    storage: new Storage(connections.writer),
    reader: new Storage(connections.reader),
    publicUrl: options.publicUrl ?? null,
    backups: Backups.load(dir),
    events: new EventLog("ab12"),
    mcp: { url: "http://127.0.0.1:0/mcp", token: null, error: null, instance: "0123456789ab", lastRejection: null, lastAgentAt: null },
    push,
    pushWorker: options.notify === true ? new PushWorker(connections.writer, push, () => []) : null,
    chat: new ChatState({ name: "Agent", avatarUrl: null }),
    attachmentDir: join(dir, "attachments"),
    restoreLimit: options.restoreLimit,
    attachmentLimit: options.attachmentLimit,
  });
  const handle = createHandler({
    services,
    webToken: WEB,
    mcpToken: AGENT,
    webDir: options.webDir ?? null,
    clientMetadata: options.clientMetadata ?? noClientMetadata,
    ...(options.schedules ? { schedules: options.schedules } : {}),
    ...(options.reviewSummary ? { reviewSummary: options.reviewSummary } : {}),
    ...(options.lanes ? { lanes: options.lanes } : {}),
    ...(options.doriConfig ? { doriConfig: options.doriConfig } : {}),
    ...(options.doriSecrets ? { doriSecrets: options.doriSecrets } : {}),
    ...(options.machines ? { machines: options.machines } : {}),
    ...(options.machineJobs ? { machineJobs: options.machineJobs } : {}),
    ...(options.serverAddresses ? { serverAddresses: options.serverAddresses } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
    ...(options.serverUpdate ? { serverUpdate: options.serverUpdate } : {}),
    ...(options.hostStatus ? { hostStatus: options.hostStatus } : {}),
    signIn: {
      webTokenFile: join(dir, "web-token"),
      passwordFile: join(dir, "web-password"),
      passwordOverPrivateHttp: options.passwordOverPrivateHttp ?? true,
      origin: () => url,
      setupCode: SETUP_CODE,
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      handle(request, {
        ...mainPortClient(server.requestIP(request)?.address ?? null, request.headers),
        relayed: false,
        keepOpen: () => server.timeout(request, 0),
      }),
  });
  const remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      handle(request, { peer: remoteClient(request.headers), local: false, secure: false, privateNetwork: false, relayed: true, keepOpen: () => server.timeout(request, 0) }),
  });
  url = `http://127.0.0.1:${server.port}`;
  const fetchFrom: TestServer["fetch"] = (method, path, init = {}) =>
    fetch(`${url}${path}`, {
      method,
      body: init.body,
      headers: { ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }), ...init.headers },
    });
  return {
    url,
    remoteUrl: `http://127.0.0.1:${remote.port}`,
    dir,
    services,
    transport,
    gateway,
    fetch: fetchFrom,
    async send(method, path, token, body) {
      const response = await fetchFrom(method, path, {
        token,
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: response.status, body: parsed };
    },
    close() {
      server.stop(true);
      remote.stop(true);
      // Aborts a removal still waiting for the gateway, so it does not use the closed database.
      void services.nativeRegistrations.close();
      connections.close();
    },
  };
}
