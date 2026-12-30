import { DurableObject } from "cloudflare:workers";
import {
  ackText,
  CHALLENGE_BYTES,
  CloseCode,
  closePayload,
  frame,
  fromUtf8,
  hostIdOf,
  MAX_MESSAGE_BYTES,
  MAX_SESSIONS,
  Mux,
  readAckText,
  readClose,
  readFrame,
  readU64,
  SESSION_WINDOW_BYTES,
  SIGN_PUBLIC_BYTES,
  SIGNATURE_BYTES,
  sendableCloseCode,
  toBase64Url,
  fromBase64Url,
  u64,
  uplinkSigned,
  utf8,
} from "../../src/lib/relay/wire.ts";
import { verifyEd25519 } from "../../src/lib/bytes.ts";
import { type Env, numberVar } from "./env.ts";

/** What the Worker hands the Durable Object about an upgrade, as request headers. */
export const UpgradeHeader = {
  role: "x-relay-role",
  hostId: "x-relay-host",
  origin: "x-relay-origin",
  source: "x-relay-source",
} as const;

const DEFAULT_PENDING_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
/** What a session may send before the host's first DATA on it: the handshake's hello and little more. */
const PENDING_SEND_BYTES = 4096;
const NOT_LINKED = "this host is not linked to a toodo.dev account";
const LINK_CHECK_URL = "https://toodo.dev/api/v1/relay/host";

/** One direction of a session: DATA bytes the relay passed on, and the receiver's cumulative ack of them. */
interface Flow {
  sent: number;
  acked: number;
}

interface Uplink {
  readonly role: "host";
  readonly hostId: string;
  readonly at: number;
  readonly origin: string;
  readonly challenge: string;
  authed: boolean;
  /** The digest of the machine token it authenticated with, which {@link HostRelay.unlink} finds it by. */
  tokenHash?: string;
  seen: number;
  nextSession: number;
}

interface Client {
  readonly role: "client";
  readonly at: number;
  readonly session: number;
  seen: number;
  /** Whether the host answered on this session yet. */
  active: boolean;
  readonly toHost: Flow;
  readonly toClient: Flow;
}

type Attachment = Uplink | Client;

/**
 * Accepts an upgrade only to close it with `code`, so the dialer reads the code instead of a failed handshake. The
 * socket is not hibernatable: workerd delivers the close of a hibernatable socket that never received a frame about
 * 10 s late (cloudflare/workerd#7566).
 */
export function refuse(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0] });
}

/** The key per-source limits use: an IPv4 address, or the /64 prefix of an IPv6 address. */
export function sourceKey(header: string | null): string {
  const text = header?.trim() ?? "";
  if (text === "") return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text)?.[1];
  if (mapped !== undefined) return mapped;
  if (!text.includes(":")) return text;
  const [head = "", tail] = text.toLowerCase().split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const after = tail === "" ? [] : tail.split(":");
    groups.push(...Array.from({ length: Math.max(0, 8 - groups.length - after.length) }, () => "0"), ...after);
  }
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** The SHA-256 hex digest toodo.dev stores of a machine token (`hash` in site/src/crypto.ts). */
async function tokenDigest(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(token)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * One host's relay (docs/relay.md, "Relay"): its uplink, authenticated by the host's Ed25519 key and its toodo.dev
 * link, and the client sessions it carries. The relay passes DATA on as it comes and never sees inside it; it keeps
 * each direction of a session within the window by the receivers' acks, which it passes on. All socket state lives in
 * the sockets' attachments, so it survives hibernation.
 */
export class HostRelay extends DurableObject<Env> {
  readonly #uplinks = new Map<WebSocket, Uplink>();
  readonly #clients = new Map<WebSocket, Client>();
  readonly #sessions = new Map<number, WebSocket>();
  #current: WebSocket | undefined;
  #tail: Promise<void> = Promise.resolve();
  #alarmAt: number | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    for (const ws of ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (attachment === null) continue;
      if (attachment.role === "host") {
        this.#uplinks.set(ws, attachment);
        if (attachment.authed) this.#current = ws;
      } else {
        this.#clients.set(ws, attachment);
        this.#sessions.set(attachment.session, ws);
      }
    }
  }

  /** Every event runs in arrival order, one at a time, even across the awaits of crypto and the link check. */
  #serial<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.#tail.then(task);
    this.#tail = run.then(
      () => undefined,
      (error: unknown) => {
        console.error(JSON.stringify({ ev: "error", message: error instanceof Error ? error.message : String(error) }));
      },
    );
    return run;
  }

  /**
   * toodo.dev calls this over its binding once it has unlinked the machine whose token has this digest: ends the uplink
   * that token authenticated, and its sessions with it. An uplink of another token stays, since the host may already be
   * linked again, to another account. An unlink that arrives during an uplink's link check runs right after it.
   */
  unlink(tokenHash: string): Promise<void> {
    return this.#serial(() => {
      const current = this.#current;
      if (current !== undefined && this.#uplinks.get(current)?.tokenHash === tokenHash)
        this.#dropUplink(current, CloseCode.NotLinked, NOT_LINKED);
    });
  }

  override fetch(request: Request): Promise<Response> {
    return this.#serial(() => (request.headers.get(UpgradeHeader.role) === "host" ? this.#acceptUplink(request) : this.#acceptClient(request)));
  }

  #acceptUplink(request: Request): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const challenge = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
    const now = Date.now();
    const uplink: Uplink = {
      role: "host",
      hostId: request.headers.get(UpgradeHeader.hostId) ?? "",
      at: now,
      seen: now,
      origin: request.headers.get(UpgradeHeader.origin) ?? "",
      challenge: toBase64Url(challenge),
      authed: false,
      nextSession: 1,
    };
    this.ctx.acceptWebSocket(server);
    this.#uplinks.set(server, uplink);
    server.serializeAttachment(uplink);
    server.send(challenge);
    this.#arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  #acceptClient(request: Request): Response {
    const current = this.#current;
    const uplink = current === undefined ? undefined : this.#uplinks.get(current);
    if (current === undefined || uplink === undefined) return refuse(CloseCode.HostOffline, "host offline");
    if (this.#sessions.size >= MAX_SESSIONS) return refuse(CloseCode.RateLimited, "too many sessions");
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const now = Date.now();
    const attachment: Client = {
      role: "client",
      at: now,
      seen: now,
      session: uplink.nextSession,
      active: false,
      toHost: { sent: 0, acked: 0 },
      toClient: { sent: 0, acked: 0 },
    };
    uplink.nextSession += 1;
    current.serializeAttachment(uplink);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    this.#clients.set(server, attachment);
    this.#sessions.set(attachment.session, server);
    current.send(frame(Mux.Open, attachment.session, utf8(request.headers.get(UpgradeHeader.source) ?? "")));
    this.#arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#serial(() => this.#message(ws, message));
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    return this.#serial(() => this.#closed(ws, code, reason));
  }

  override webSocketError(ws: WebSocket): Promise<void> {
    return this.#serial(() => this.#closed(ws, 1006, "socket error"));
  }

  override alarm(): Promise<void> {
    return this.#serial(() => this.#reap());
  }

  async #message(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const uplink = this.#uplinks.get(ws);
    if (uplink !== undefined) {
      uplink.seen = Date.now();
      if (!uplink.authed) return this.#authenticate(ws, uplink, message);
      ws.serializeAttachment(uplink);
      if (ws === this.#current) this.#fromHost(ws, message);
      return;
    }
    const client = this.#clients.get(ws);
    if (client !== undefined) {
      client.seen = Date.now();
      this.#fromClient(ws, client, message);
      ws.serializeAttachment(client);
    }
  }

  /** The uplink's answer: its Ed25519 key, its signature over the challenge, and its toodo.dev machine token. */
  async #authenticate(ws: WebSocket, uplink: Uplink, message: string | ArrayBuffer): Promise<void> {
    const hostId = uplink.hostId;
    const answer = typeof message === "string" ? undefined : new Uint8Array(message);
    const signPublic = answer?.slice(0, SIGN_PUBLIC_BYTES);
    const signature = answer?.slice(SIGN_PUBLIC_BYTES, SIGN_PUBLIC_BYTES + SIGNATURE_BYTES);
    const challenge = fromBase64Url(uplink.challenge);
    const proven =
      answer !== undefined &&
      signPublic !== undefined &&
      signature !== undefined &&
      challenge !== undefined &&
      answer.byteLength >= SIGN_PUBLIC_BYTES + SIGNATURE_BYTES &&
      (await hostIdOf(signPublic)) === hostId &&
      (await verifyEd25519(signPublic, signature, uplinkSigned(uplink.origin, hostId, challenge)));
    if (!proven || answer === undefined) return this.#dropUplink(ws, CloseCode.AuthFailed, "authentication failed");
    // The link check's header drops whitespace around the token, so the digest must be of the token without it too.
    const token = fromUtf8(answer.subarray(SIGN_PUBLIC_BYTES + SIGNATURE_BYTES)).trim();
    const tokenHash = await tokenDigest(token);
    const handle = await this.#linkedHandle(token, hostId);
    if (!this.#uplinks.has(ws)) return;
    if (handle === undefined) return this.#dropUplink(ws, CloseCode.NotLinked, NOT_LINKED);
    const replaced = this.#current;
    if (replaced !== undefined && replaced !== ws) {
      this.#dropUplink(replaced, CloseCode.UplinkReplaced, "another uplink of this host connected");
    }
    uplink.authed = true;
    uplink.tokenHash = tokenHash;
    this.#current = ws;
    ws.serializeAttachment(uplink);
    ws.send(frame(Mux.Ready, 0, utf8(handle)));
    console.log(JSON.stringify({ ev: "uplink", hostId }));
    this.#arm();
  }

  /** The handle toodo.dev links the machine token to, or undefined when it links none. */
  async #linkedHandle(token: string, hostId: string): Promise<string | undefined> {
    if (this.env.LINK_CHECK === "off") return "";
    if (this.env.SITE === undefined || token === "") return undefined;
    try {
      const response = await this.env.SITE.fetch(LINK_CHECK_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ hostId }),
      });
      if (!response.ok) return undefined;
      const reply: unknown = await response.json();
      return typeof reply === "object" && reply !== null && typeof (reply as { handle?: unknown }).handle === "string"
        ? (reply as { handle: string }).handle
        : undefined;
    } catch {
      return undefined;
    }
  }

  #fromHost(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === "string") return this.#dropUplink(ws, CloseCode.ProtocolError, "unexpected text message");
    const parsed = readFrame(new Uint8Array(message));
    if (parsed === undefined || message.byteLength > MAX_MESSAGE_BYTES + 5)
      return this.#dropUplink(ws, CloseCode.ProtocolError, "malformed frame");
    const target = this.#sessions.get(parsed.id);
    const client = target === undefined ? undefined : this.#clients.get(target);
    switch (parsed.type) {
      case Mux.Data: {
        if (target === undefined || client === undefined) return;
        const size = parsed.payload.byteLength;
        if (client.toClient.sent - client.toClient.acked + size > SESSION_WINDOW_BYTES)
          return this.#dropSession(target, CloseCode.TooBig, "the host passed the session window", true);
        client.toClient.sent += size;
        client.active = true;
        target.send(parsed.payload.slice());
        target.serializeAttachment(client);
        return;
      }
      case Mux.Ack: {
        const total = readU64(parsed.payload);
        if (total === undefined) return this.#dropUplink(ws, CloseCode.ProtocolError, "malformed ack");
        if (target === undefined || client === undefined) return;
        if (total < client.toHost.acked || total > client.toHost.sent)
          return this.#dropUplink(ws, CloseCode.ProtocolError, "ack out of range");
        client.toHost.acked = total;
        target.send(ackText(total));
        target.serializeAttachment(client);
        return;
      }
      case Mux.Close: {
        const close = readClose(parsed.payload);
        if (close === undefined) return this.#dropUplink(ws, CloseCode.ProtocolError, "malformed close");
        if (target !== undefined) this.#dropSession(target, close.code, close.reason, false);
        return;
      }
      default:
        return this.#dropUplink(ws, CloseCode.ProtocolError, `unexpected frame ${parsed.type}`);
    }
  }

  #fromClient(ws: WebSocket, client: Client, message: string | ArrayBuffer): void {
    const current = this.#current;
    if (current === undefined) return this.#dropSession(ws, CloseCode.HostOffline, "host offline", false);
    if (typeof message === "string") {
      const total = readAckText(message);
      if (total === undefined || total < client.toClient.acked || total > client.toClient.sent)
        return this.#dropSession(ws, CloseCode.ProtocolError, "malformed ack", true);
      client.toClient.acked = total;
      current.send(frame(Mux.Ack, client.session, u64(total)));
      return;
    }
    const size = message.byteLength;
    if (size > MAX_MESSAGE_BYTES) return this.#dropSession(ws, CloseCode.TooBig, "message too big", true);
    if (!client.active && client.toHost.sent + size > PENDING_SEND_BYTES)
      return this.#dropSession(ws, CloseCode.TooBig, "too much before the host answered", true);
    if (client.toHost.sent - client.toHost.acked + size > SESSION_WINDOW_BYTES)
      return this.#dropSession(ws, CloseCode.TooBig, "the client passed the session window", true);
    client.toHost.sent += size;
    current.send(frame(Mux.Data, client.session, new Uint8Array(message)));
  }

  #close(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(sendableCloseCode(code), reason.slice(0, 120));
    } catch {
      // The peer closed it first; there is nothing left to close.
    }
  }

  /** Ends a client's session; with `tellHost` the host gets its CLOSE. */
  #dropSession(ws: WebSocket, code: number, reason: string, tellHost: boolean): void {
    const client = this.#clients.get(ws);
    this.#clients.delete(ws);
    this.#close(ws, code, reason);
    if (client === undefined) return;
    this.#sessions.delete(client.session);
    if (tellHost && this.#current !== undefined) this.#current.send(frame(Mux.Close, client.session, closePayload(code, reason)));
  }

  #dropUplink(ws: WebSocket, code: number, reason: string): void {
    this.#uplinks.delete(ws);
    this.#close(ws, code, reason);
    if (ws !== this.#current) return;
    this.#current = undefined;
    for (const client of [...this.#clients.keys()]) this.#dropSession(client, CloseCode.HostOffline, "host offline", false);
  }

  #closed(ws: WebSocket, code: number, reason: string): void {
    if (this.#uplinks.has(ws)) return this.#dropUplink(ws, code, reason);
    if (this.#clients.has(ws)) this.#dropSession(ws, code, reason, true);
  }

  #deadlines(): number[] {
    const idle = numberVar(this.env.IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS);
    const deadlines: number[] = [];
    for (const [ws, uplink] of this.#uplinks) {
      deadlines.push(this.#lastSeen(ws, uplink.seen) + idle);
      if (!uplink.authed) deadlines.push(uplink.at + numberVar(this.env.AUTH_TIMEOUT_MS, DEFAULT_AUTH_TIMEOUT_MS));
    }
    for (const [ws, client] of this.#clients) {
      deadlines.push(this.#lastSeen(ws, client.seen) + idle);
      if (!client.active) deadlines.push(client.at + numberVar(this.env.PENDING_TIMEOUT_MS, DEFAULT_PENDING_TIMEOUT_MS));
    }
    return deadlines;
  }

  /** The last time `ws` sent anything, its pings (which the runtime answers without waking this object) included. */
  #lastSeen(ws: WebSocket, seen: number): number {
    return Math.max(seen, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
  }

  #arm(): void {
    const next = Math.min(...this.#deadlines());
    if (!Number.isFinite(next)) return;
    if (this.#alarmAt !== undefined && this.#alarmAt <= next && this.#alarmAt > Date.now()) return;
    this.#alarmAt = next;
    void this.ctx.storage.setAlarm(next);
  }

  #reap(): void {
    this.#alarmAt = undefined;
    const now = Date.now();
    const idle = numberVar(this.env.IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS);
    for (const [ws, uplink] of [...this.#uplinks]) {
      if (!uplink.authed && now - uplink.at >= numberVar(this.env.AUTH_TIMEOUT_MS, DEFAULT_AUTH_TIMEOUT_MS))
        this.#dropUplink(ws, CloseCode.AuthFailed, "authentication timed out");
      else if (now - this.#lastSeen(ws, uplink.seen) >= idle) this.#dropUplink(ws, CloseCode.Timeout, "idle");
    }
    for (const [ws, client] of [...this.#clients]) {
      if (now - this.#lastSeen(ws, client.seen) >= idle) this.#dropSession(ws, CloseCode.Timeout, "idle", true);
      else if (!client.active && now - client.at >= numberVar(this.env.PENDING_TIMEOUT_MS, DEFAULT_PENDING_TIMEOUT_MS))
        this.#dropSession(ws, CloseCode.Timeout, "the host did not answer", true);
    }
    this.#arm();
  }
}
