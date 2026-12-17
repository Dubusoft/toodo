// The host's uplink to the relay (docs/relay.md): it dials `<relay>/v1/host/<hostId>`, proves the host's Ed25519 key
// and its toodo.dev link, and answers each session the relay opens with an end-to-end Noise session whose requests go
// to the core's remote port, where no request is local. It runs only while remote access is on, so a server used
// locally or on the LAN never needs a toodo.dev sign-in. The host's key is kept in the data directory's
// `relay-identity.json`, readable by the owner only; its hostId is what clients dial.

import { ed25519 } from "@noble/curves/ed25519.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateKeyPair } from "../../../src/lib/relay/noise.ts";
import { HostSession, hostIdentity, type HostIdentity, type SessionHandler } from "../../../src/lib/relay/session.ts";
import {
  CHALLENGE_BYTES,
  CloseCode,
  closePayload,
  concat,
  frame,
  fromBase64Url,
  fromUtf8,
  hostIdOf,
  Mux,
  readClose,
  readFrame,
  readU64,
  type RequestHead,
  relayOriginOf,
  toBase64Url,
  u64,
  uplinkSigned,
  utf8,
} from "../../../src/lib/relay/wire.ts";

export const IDENTITY_FILE = "relay-identity.json";
export const DEFAULT_RELAY = "wss://relay.toodo.dev";

export type RelayKey = { readonly hostId: string; readonly signSecret: Uint8Array };

/** The host's relay key from `dataDir`, made and kept on first use. */
export async function loadRelayKey(dataDir: string): Promise<RelayKey> {
  const path = join(dataDir, IDENTITY_FILE);
  let signSecret: Uint8Array | undefined;
  try {
    const saved: unknown = JSON.parse(await readFile(path, "utf8"));
    const text = typeof saved === "object" && saved !== null ? (saved as { signSecret?: unknown }).signSecret : undefined;
    signSecret = typeof text === "string" ? fromBase64Url(text) : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (signSecret?.byteLength !== 32) {
    signSecret = ed25519.utils.randomSecretKey();
    await writeFile(path, `${JSON.stringify({ signSecret: toBase64Url(signSecret) }, null, 2)}\n`, { mode: 0o600 });
  }
  return { hostId: await hostIdOf(ed25519.getPublicKey(signSecret)), signSecret };
}

export type RelayState =
  | { readonly state: "off"; readonly hostId: string }
  | { readonly state: "connecting"; readonly hostId: string }
  | { readonly state: "online"; readonly hostId: string; readonly handle: string; readonly sessions: number }
  | { readonly state: "offline"; readonly hostId: string; readonly error: string; readonly retryInMs: number };

/** Answers one request of a session; `source` is the client's address as the relay saw it, or empty. */
export type Forward = (head: RequestHead, body: ReadableStream<Uint8Array> | null, signal: AbortSignal, source: string) => Promise<Response>;

export type UplinkOptions = {
  readonly relay: string;
  readonly key: RelayKey;
  readonly forward: Forward;
  readonly WebSocket?: new (url: string) => WebSocket;
  readonly log?: (line: string) => void;
  readonly keepaliveMs?: number;
};

const KEEPALIVE_MS = 30_000;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
/** A refusal that waiting will not fix soon (not linked, a wrong key) is retried this rarely. */
const REFUSED_RETRY_MS = 5 * 60_000;

/**
 * Keeps one uplink to the relay while it holds a machine token ({@link setToken}): it dials again after every drop,
 * backing off from 1 s to a minute, and ends every session of a dropped uplink.
 */
export class RelayUplink {
  readonly #options: UplinkOptions;
  readonly #log: (line: string) => void;
  readonly #origin: string;
  #token: string | null = null;
  #socket: WebSocket | undefined;
  #sessions = new Map<number, HostSession>();
  #identity: HostIdentity;
  #state: RelayState;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #delay = FIRST_RETRY_MS;

  constructor(options: UplinkOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => { console.log(line); });
    this.#origin = relayOriginOf(new URL(options.relay));
    // A Noise static key of this run, vouched for by the host's Ed25519 key; clients check it against the hostId.
    this.#identity = hostIdentity(options.key.hostId, options.key.signSecret, generateKeyPair());
    this.#state = { state: "off", hostId: options.key.hostId };
  }

  get state(): RelayState {
    return this.#state;
  }

  /** The identity sessions are answered with, shared by the host's direct listener so clients see one host. */
  get identity(): HostIdentity {
    return this.#identity;
  }

  /** The toodo.dev machine token the uplink proves its link with; `null` (remote access off) takes it down. */
  setToken(token: string | null): void {
    if (token === this.#token) return;
    this.#token = token;
    this.#disconnect(CloseCode.Normal, "the link changed");
    this.#delay = FIRST_RETRY_MS;
    if (token === null) this.#state = { state: "off", hostId: this.#options.key.hostId };
    else this.#dial();
  }

  stop(): void {
    this.setToken(null);
  }

  /** Dials at once when the uplink is offline, for a caller that learned toodo.dev answers again. */
  redial(): void {
    if (this.#state.state !== "offline") return;
    clearTimeout(this.#retry);
    this.#delay = FIRST_RETRY_MS;
    this.#dial();
  }

  #dial(): void {
    const token = this.#token;
    if (token === null) return;
    this.#state = { state: "connecting", hostId: this.#options.key.hostId };
    const Socket = this.#options.WebSocket ?? WebSocket;
    const socket = new Socket(`${this.#options.relay.replace(/\/$/, "")}/v1/host/${this.#options.key.hostId}`);
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    let answered = false;
    socket.addEventListener("message", (event: MessageEvent) => {
      if (socket !== this.#socket) return;
      const data: unknown = event.data;
      if (!(data instanceof ArrayBuffer)) {
        if (data !== "pong") socket.close(CloseCode.ProtocolError, "unexpected text message");
        return;
      }
      const bytes = new Uint8Array(data);
      if (!answered) {
        answered = true;
        if (bytes.byteLength !== CHALLENGE_BYTES) return socket.close(CloseCode.ProtocolError, "malformed challenge");
        const signature = ed25519.sign(uplinkSigned(this.#origin, this.#options.key.hostId, bytes), this.#options.key.signSecret);
        socket.send(concat(this.#identity.signPublic, signature, utf8(token)));
        return;
      }
      this.#frame(socket, bytes);
    });
    socket.addEventListener("close", (event: CloseEvent) => {
      if (socket !== this.#socket) return;
      this.#dropped(event.code, event.reason);
    });
  }

  #frame(socket: WebSocket, bytes: Uint8Array): void {
    const parsed = readFrame(bytes);
    // A protocol error closes the socket; its close event drops the uplink and dials again.
    if (parsed === undefined) return socket.close(CloseCode.ProtocolError, "malformed frame");
    const session = this.#sessions.get(parsed.id);
    switch (parsed.type) {
      case Mux.Ready:
        this.#delay = FIRST_RETRY_MS;
        this.#state = { state: "online", hostId: this.#options.key.hostId, handle: fromUtf8(parsed.payload), sessions: 0 };
        this.#keepalive = setInterval(() => {
          if (socket.readyState === socket.OPEN) socket.send("ping");
        }, this.#options.keepaliveMs ?? KEEPALIVE_MS);
        this.#log(`HOST_RELAY_ONLINE ${this.#options.relay} host ${this.#options.key.hostId}`);
        return;
      case Mux.Open:
        this.#open(socket, parsed.id, fromUtf8(parsed.payload));
        return;
      case Mux.Data:
        session?.receiveData(parsed.payload);
        return;
      case Mux.Ack: {
        const total = readU64(parsed.payload);
        if (total === undefined) return socket.close(CloseCode.ProtocolError, "malformed ack");
        session?.receiveAck(total);
        return;
      }
      case Mux.Close: {
        const close = readClose(parsed.payload);
        this.#sessions.delete(parsed.id);
        this.#counted();
        session?.receiveClose(close?.code ?? CloseCode.Normal, close?.reason ?? "");
        return;
      }
      default:
        socket.close(CloseCode.ProtocolError, `unexpected frame ${parsed.type}`);
    }
  }

  #open(socket: WebSocket, id: number, source: string): void {
    const send = (bytes: Uint8Array) => {
      if (socket === this.#socket && socket.readyState === socket.OPEN) socket.send(bytes);
    };
    const handler: SessionHandler = (head, body, signal) => this.#options.forward(head, body, signal, source);
    const session = new HostSession(
      {
        sendData: (message) => send(frame(Mux.Data, id, message)),
        sendAck: (total) => send(frame(Mux.Ack, id, u64(total))),
        close: (code, reason) => {
          this.#sessions.delete(id);
          this.#counted();
          send(frame(Mux.Close, id, closePayload(code, reason)));
        },
      },
      this.#identity,
      handler,
    );
    this.#sessions.set(id, session);
    this.#counted();
  }

  #counted(): void {
    if (this.#state.state === "online") this.#state = { ...this.#state, sessions: this.#sessions.size };
  }

  #endSessions(code: number, reason: string): void {
    const sessions = [...this.#sessions.values()];
    this.#sessions = new Map();
    for (const session of sessions) session.receiveClose(code, reason);
  }

  #disconnect(code: number, reason: string): void {
    const socket = this.#socket;
    this.#socket = undefined;
    clearTimeout(this.#retry);
    clearInterval(this.#keepalive);
    this.#endSessions(CloseCode.HostOffline, reason);
    if (socket !== undefined) {
      try {
        socket.close(code, reason);
      } catch {
        // Already closed.
      }
    }
  }

  #dropped(code: number, reason: string): void {
    this.#socket = undefined;
    clearInterval(this.#keepalive);
    this.#endSessions(CloseCode.HostOffline, "the uplink dropped");
    if (this.#token === null) return;
    const refused = code === CloseCode.NotLinked || code === CloseCode.AuthFailed;
    const wait = refused ? REFUSED_RETRY_MS : this.#delay;
    this.#delay = Math.min(this.#delay * 2, MAX_RETRY_MS);
    const error = `${code}${reason === "" ? "" : ` ${reason}`}`;
    this.#state = { state: "offline", hostId: this.#options.key.hostId, error, retryInMs: wait };
    this.#log(`HOST_RELAY_OFFLINE ${error}; retry in ${wait} ms`);
    this.#retry = setTimeout(() => this.#dial(), wait);
  }
}

/** Headers a request through the relay may not bring to the remote port: hop-by-hop ones and the client address. */
const DROPPED_HEADERS = ["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "cf-connecting-ip", "x-forwarded-for"];

/**
 * Forwards a relayed request to the core's remote port on loopback, where it counts as remote and its client address
 * is the one the relay saw. The body passes as it is, compressed or not.
 */
export const relayForward = (remotePort: () => Promise<number>): Forward => async (head, body, signal, source) => {
  const headers = new Headers(head.headers as [string, string][]);
  for (const name of DROPPED_HEADERS) headers.delete(name);
  if (source !== "") headers.set("cf-connecting-ip", source);
  return fetch(`http://127.0.0.1:${await remotePort()}${head.path}`, {
    method: head.method,
    headers,
    ...(body === null ? {} : { body }),
    signal,
    redirect: "manual",
    decompress: false,
  });
};
