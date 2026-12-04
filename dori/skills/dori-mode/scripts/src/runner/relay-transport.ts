import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RELAY, type Forward, loadRelayKey, RelayUplink } from "../../../../../../host/src/relay/uplink.ts";
import { type ClientSession, connectSession } from "../../../../../../src/lib/relay/session.ts";
import { CloseCode, concat, HOST_ID_PATTERN } from "../../../../../../src/lib/relay/wire.ts";
import type { ConnectPollReply, ConnectRequest, ConnectStart } from "../../../../../../src/lib/remote-access.ts";
import { ensureRunnerDir, ensureRunnerSubdir, RUNNER_PATHS, writeRunnerFile } from "./fs-safety.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";
import { LineTransport, type Listener, type Transport } from "./transport.ts";

/**
 * The runner link over the Toodo relay (docs/relay.md; references/runner-protocol.md, "Relay link"). A worker runner
 * that the supervisor cannot reach on a private address uplinks to the relay under its own host id, proving its link
 * to the owner's toodo.dev account with a machine token (`dori runner relay-link`). The supervisor opens a relay
 * session to that host id and runs one exchange on it, `POST /dori/runner-link`: the request body carries the
 * supervisor's lines and the response body the runner's, each ending in a newline. The session is encrypted end to end
 * and proves the host id; the runner protocol's handshake and frame MACs (auth.ts) run inside it unchanged.
 */
export const RELAY_LINK_PATH = "/dori/runner-link";
const LINK_FILE = "link.json";
const PREFIX = "relay:";
/** Output the peer has not taken yet, past which `drained` makes a burst wait. */
const OUTPUT_HIGH_WATER = 256 * 1024;

export type RelayEndpoint = { readonly hostId: string; readonly relay: string };

/** `relay:<hostId>` (through relay.toodo.dev) or `relay:<hostId>@<ws or wss origin>`. */
export const parseRelayEndpoint = (endpoint: string): RelayEndpoint | undefined => {
  if (!endpoint.startsWith(PREFIX)) return undefined;
  const [hostId = "", relay = DEFAULT_RELAY, ...rest] = endpoint.slice(PREFIX.length).split("@");
  if (rest.length > 0 || !HOST_ID_PATTERN.test(hostId) || !/^wss?:\/\/[^/\s@]+$/.test(relay)) return undefined;
  return { hostId, relay };
};

const encoder = new TextEncoder();
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * One side of the exchange as a `Transport`: lines out through `output`, lines in from the stream `read` is given.
 * Lines sent in the same task leave as one chunk, so a burst costs one relay message instead of one per line.
 */
class StreamTransport extends LineTransport {
  readonly output: ReadableStream<Uint8Array>;
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #pending: Uint8Array[] = [];
  #pendingBytes = 0;

  constructor(private readonly onEnd: (reason: string) => void) {
    super();
    this.output = new ReadableStream<Uint8Array>(
      {
        start: (controller) => { this.#controller = controller; },
        pull: () => { this.wake(); },
        cancel: () => { this.close("the peer stopped reading"); },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: OUTPUT_HIGH_WATER }),
    );
  }

  send(line: string): void {
    if (this.closed) throw new Error("transport closed");
    const text = line.endsWith("\n") ? line.slice(0, line.endsWith("\r\n") ? -2 : -1) : line;
    const bytes = encoder.encode(`${text}\n`);
    if (bytes.byteLength - 1 > MAX_FRAME_BYTES) throw new Error(`frame over ${MAX_FRAME_BYTES} bytes`);
    if (this.#pending.length === 0) queueMicrotask(() => { this.#flush(); });
    this.#pending.push(bytes);
    this.#pendingBytes += bytes.byteLength;
  }

  /** Hands the lines sent since the last flush to `output` as one chunk. */
  #flush(): void {
    if (this.#pending.length === 0) return;
    const chunk = concat(...this.#pending);
    this.#pending = [];
    this.#pendingBytes = 0;
    try { this.#controller.enqueue(chunk); } catch { /* the reader cancelled it */ }
  }

  protected backlogged(): boolean {
    return (this.#controller.desiredSize ?? 0) - this.#pendingBytes <= 0;
  }

  /** Delivers the peer's lines until its body ends, which closes the link. */
  async read(input: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of input) {
        pending += decoder.decode(chunk, { stream: true });
        for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
          if (this.closed) return;
          this.deliver(pending.slice(0, at));
          pending = pending.slice(at + 1);
        }
        if (Buffer.byteLength(pending, "utf8") > MAX_FRAME_BYTES) {
          this.close("frame too large");
          return;
        }
      }
      this.close("peer closed");
    } catch (error) {
      this.close(reasonOf(error));
    }
  }

  close(reason = "closed"): void {
    if (this.closed) return;
    this.ended(reason);
    this.#flush();
    try { this.#controller.close(); } catch { /* the reader cancelled it */ }
    this.onEnd(reason);
  }
}

/** The supervisor's side: a relay session to the runner's host id, carrying one link exchange. */
export const connectRelay = async (
  endpoint: string,
  open: (target: RelayEndpoint) => Promise<ClientSession> = (target) => connectSession(target),
): Promise<Transport> => {
  const target = parseRelayEndpoint(endpoint);
  if (target === undefined) throw new Error(`RUNNER_CONNECT_FAILED ${endpoint} is not relay:<hostId>`);
  let session: ClientSession;
  try {
    session = await open(target);
  } catch (error) {
    throw new Error(`RUNNER_CONNECT_FAILED ${endpoint} ${reasonOf(error)}`);
  }
  const transport = new StreamTransport((reason) => { session.close(CloseCode.Normal, reason.slice(0, 120)); });
  let response: Response;
  try {
    response = await session.fetch({ method: "POST", path: RELAY_LINK_PATH, body: transport.output });
  } catch (error) {
    transport.close(reasonOf(error));
    throw new Error(`RUNNER_CONNECT_FAILED ${endpoint} ${reasonOf(error)}`);
  }
  if (response.status !== 200 || response.body === null) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    transport.close(`HTTP ${response.status}`);
    throw new Error(`RUNNER_CONNECT_FAILED ${endpoint} the runner answered HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
  }
  void transport.read(response.body);
  return transport;
};

/** The runner's side: each link exchange the relay brings becomes a connection, offered to `onConnection`. */
export const relayListener = (): Listener & { readonly forward: Forward } => {
  const handlers = new Set<(transport: Transport) => void>();
  const open = new Set<StreamTransport>();
  let closed = false;
  return {
    forward: async (head, body, signal) => {
      if (head.method !== "POST" || head.path !== RELAY_LINK_PATH || body === null) return new Response("not found", { status: 404 });
      if (closed) return new Response("runner stopped", { status: 503 });
      const transport = new StreamTransport(() => undefined);
      open.add(transport);
      transport.onClose(() => { open.delete(transport); });
      signal.addEventListener("abort", () => { transport.close("the relay session ended"); }, { once: true });
      void transport.read(body);
      for (const handler of [...handlers]) handler(transport);
      return new Response(transport.output, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    },
    onConnection(handler) {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
    close() {
      closed = true;
      handlers.clear();
      for (const transport of [...open]) transport.close("listener closed");
    },
  };
};

/**
 * What `dori runner relay-link` keeps: the toodo.dev machine token the runner's uplink proves its link with, and the
 * relay it uplinks to (absent in a link from before it was kept: relay.toodo.dev).
 */
export type RelayLink = { readonly service: string; readonly machineToken: string; readonly handle: string; readonly relay?: string };

const isRelayLink = (value: unknown): value is RelayLink =>
  typeof value === "object" && value !== null
  && ["service", "machineToken", "handle"].every((key) => typeof (value as Record<string, unknown>)[key] === "string")
  && ["undefined", "string"].includes(typeof (value as Record<string, unknown>).relay);

export const readRelayLink = (runnerDir: string): RelayLink | undefined => {
  const path = join(runnerDir, RUNNER_PATHS.relay, LINK_FILE);
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRelayLink(value)) throw new Error(`RUNNER_RELAY_LINK_INVALID ${path}`);
  return value;
};

/**
 * Starts the runner's relay uplink with its saved link, to `relay` or else the relay the link names; its host id is what
 * the supervisor's endpoint names.
 */
export const startRelayRunner = async (runnerDir: string, relay: string | undefined, log: (line: string) => void) => {
  const link = readRelayLink(runnerDir);
  if (link === undefined) throw new Error("RUNNER_RELAY_NOT_LINKED run `dori runner relay-link` on this machine first");
  relay ??= link.relay ?? DEFAULT_RELAY;
  const dir = ensureRunnerSubdir(runnerDir, RUNNER_PATHS.relay);
  const key = await loadRelayKey(dir);
  const listener = relayListener();
  const uplink = new RelayUplink({ relay, key, forward: listener.forward, log });
  uplink.setToken(link.machineToken);
  return {
    listener,
    hostId: key.hostId,
    uplink,
    close(): void {
      uplink.stop();
      listener.close();
    },
  };
};

export type RelayLinkDeps = {
  readonly fetch?: typeof fetch;
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
};

/** How a runner machine links: the relay it uplinks to, and a link code that approves it at once (no code to approve). */
export type RelayLinkOptions = { readonly relay?: string; readonly linkCode?: string };

/**
 * Links this runner machine to the owner's toodo.dev account with the device flow, as Toodo's remote access does: it
 * prints the code to approve on toodo.dev, waits for the approval, and keeps the machine token. With a link code (a
 * pasted enrollment's, from the server's own link) the request is approved at once and nothing is printed to approve.
 * The machine then appears on the account page next to the account's other machines.
 */
export const linkRelayRunner = async (
  runnerDir: string, service: string, machine: string, deps: RelayLinkDeps, options: RelayLinkOptions = {},
): Promise<{ readonly handle: string; readonly hostId: string }> => {
  // A machine without a runner directory yet gets it first: once approved, the token has to land somewhere.
  ensureRunnerDir(runnerDir);
  const dir = ensureRunnerSubdir(runnerDir, RUNNER_PATHS.relay);
  const send = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await send(new URL(path, service), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const reply: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = typeof reply === "object" && reply !== null && "message" in reply ? String(reply.message) : `HTTP ${response.status}`;
      throw new Error(`RUNNER_RELAY_LINK_FAILED ${service}${path}: ${message}`);
    }
    return reply as T;
  };
  const { linkCode } = options;
  // A runner links next to the account's server and is never opened by a sign-in.
  const start: ConnectStart = { machine, role: "runner", ...(linkCode === undefined ? {} : { linkCode }) };
  const request = await call<ConnectRequest>("/api/v1/connect", start);
  if (linkCode === undefined) deps.log(`RUNNER_RELAY_APPROVE code=${request.userCode} url=${request.verificationUrl}`);
  // A link code approved the request already: its token is collected at once.
  for (let first = linkCode !== undefined; ; first = false) {
    if (!first) await sleep(Math.max(1, request.interval) * 1000);
    const reply = await call<ConnectPollReply>("/api/v1/connect/token", { deviceCode: request.deviceCode });
    if (reply.status === "pending") continue;
    if (reply.status !== "approved") throw new Error(`RUNNER_RELAY_LINK_FAILED the sign-in was ${reply.status}`);
    const link: RelayLink = { service, machineToken: reply.machineToken, handle: reply.handle, ...(options.relay === undefined ? {} : { relay: options.relay }) };
    writeRunnerFile(join(dir, LINK_FILE), `${JSON.stringify(link, null, 2)}\n`);
    const { hostId } = await loadRelayKey(dir);
    deps.log(`RUNNER_RELAY_LINKED handle=${reply.handle} hostId=${hostId} endpoint=${PREFIX}${hostId}`);
    return { handle: reply.handle, hostId };
  }
};
