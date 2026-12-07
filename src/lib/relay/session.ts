/**
 * One end-to-end session of `toodo-relay/1` (docs/relay.md, "Sessions"): the Noise handshake, the host's identity
 * check, the window that keeps a side from sending more than the relay holds, and HTTP exchanges as streams of
 * frames inside the encrypted channel. A session runs over a {@link Link}, which carries its DATA messages and acks:
 * a client's WebSocket to the relay ({@link connectSession}) or one session of a host's uplink (`host/src/relay/`).
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { type KeyPair, Initiator, NoiseError, Responder, type Transport } from "./noise.ts";
import {
  ACK_STEP_BYTES,
  ackText,
  base32,
  CloseCode,
  concat,
  Frame,
  frame,
  fromUtf8,
  MAX_CHUNK_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_STREAMS,
  prologue,
  readAckText,
  readFrame,
  type RequestHead,
  type ResponseHead,
  SESSION_WINDOW_BYTES,
  SIGN_PUBLIC_BYTES,
  SIGNATURE_BYTES,
  staticSigned,
  utf8,
} from "./wire.ts";

/** How a session's messages travel: DATA and acks out; the owner feeds DATA, acks, and the close back in. */
export interface Link {
  sendData(message: Uint8Array<ArrayBuffer>): void;
  sendAck(total: number): void;
  close(code: number, reason: string): void;
  /** Asks the relay for a `pong`, which the owner reports with {@link ClientSession.heard}; a client's link only. */
  ping?(): void;
}

export class SessionClosed extends Error {
  override readonly name = "SessionClosed";
  constructor(readonly code: number, reason: string) {
    super(reason === "" ? `relay session closed (${code})` : `relay session closed (${code}): ${reason}`);
  }
}

/** The host's identity as it answers sessions: its Ed25519 key, and a Noise static key it signed. */
export type HostIdentity = {
  readonly hostId: string;
  readonly signPublic: Uint8Array;
  readonly noiseStatic: KeyPair;
  /** The Ed25519 signature over {@link staticSigned} of `hostId` and the static public key. */
  readonly staticSignature: Uint8Array;
};

export function hostIdentity(hostId: string, signSecret: Uint8Array, noiseStatic: KeyPair): HostIdentity {
  return {
    hostId,
    signPublic: ed25519.getPublicKey(signSecret),
    noiseStatic,
    staticSignature: ed25519.sign(staticSigned(hostId, noiseStatic.publicKey), signSecret),
  };
}

type Sending = { readonly plaintext: Uint8Array; readonly sent: () => void; readonly failed: (error: Error) => void };

/**
 * What both roles share once the handshake is done: encryption in send order, the window, acks, and the close.
 * `sent - peerAcked` never passes {@link SESSION_WINDOW_BYTES}: a frame waits until the peer's ack makes room.
 */
abstract class Channel {
  #transport: Transport | undefined;
  #sent = 0;
  #peerAcked = 0;
  #received = 0;
  #acked = 0;
  #queue: Sending[] = [];
  #closed: SessionClosed | undefined;

  constructor(protected readonly link: Link) {}

  get closed(): SessionClosed | undefined {
    return this.#closed;
  }

  protected get transport(): Transport | undefined {
    return this.#transport;
  }

  protected set transport(transport: Transport) {
    this.#transport = transport;
  }

  /** Sends a handshake message as is; it counts toward the window like every DATA message. */
  protected sendRaw(message: Uint8Array): void {
    this.#sent += message.byteLength;
    this.link.sendData(message.slice());
  }

  /** Queues one frame; resolves once it is encrypted and handed to the link. */
  protected sendFrame(type: number, stream: number, payload?: Uint8Array): Promise<void> {
    if (this.#closed !== undefined) return Promise.reject(this.#closed);
    return new Promise((sent, failed) => {
      this.#queue.push({ plaintext: frame(type, stream, payload), sent, failed });
      this.#pump();
    });
  }

  #pump(): void {
    const transport = this.#transport;
    if (transport === undefined) return;
    while (this.#queue.length > 0) {
      const next = this.#queue[0];
      if (next === undefined) break;
      const size = next.plaintext.byteLength + 16;
      if (this.#sent - this.#peerAcked + size > SESSION_WINDOW_BYTES) return;
      this.#queue.shift();
      this.sendRaw(transport.send.encrypt(next.plaintext));
      next.sent();
    }
  }

  /** The peer's cumulative ack of this side's DATA. */
  receiveAck(total: number): void {
    if (total < this.#peerAcked || total > this.#sent) {
      this.fail(CloseCode.ProtocolError, "ack out of range");
      return;
    }
    this.#peerAcked = total;
    this.#pump();
  }

  receiveData(message: Uint8Array): void {
    if (this.#closed !== undefined) return;
    this.#received += message.byteLength;
    if (this.#received - this.#acked >= ACK_STEP_BYTES) {
      this.#acked = this.#received;
      this.link.sendAck(this.#received);
    }
    try {
      this.onMessage(message);
    } catch (error) {
      if (error instanceof NoiseError) this.fail(CloseCode.ProtocolError, error.message);
      else throw error;
    }
  }

  protected openFrame(message: Uint8Array): ReturnType<typeof readFrame> {
    const transport = this.#transport;
    if (transport === undefined) throw new NoiseError("no transport keys yet");
    return readFrame(transport.receive.decrypt(message));
  }

  protected abstract onMessage(message: Uint8Array): void;
  protected abstract onClose(reason: SessionClosed): void;

  /** The link closed with `code`: everything pending fails with it. */
  receiveClose(code: number, reason: string): void {
    if (this.#closed !== undefined) return;
    this.#closed = new SessionClosed(code, reason);
    for (const pending of this.#queue) pending.failed(this.#closed);
    this.#queue = [];
    this.onClose(this.#closed);
  }

  close(code: number = CloseCode.Normal, reason = ""): void {
    if (this.#closed !== undefined) return;
    this.link.close(code, reason);
    this.receiveClose(code, reason);
  }

  protected fail(code: number, reason: string): void {
    this.close(code, reason);
  }

  protected ready(): void {
    this.#pump();
  }
}

/**
 * The most of one body a side holds unread. Frames are acknowledged as they arrive, so the window does not bound what
 * a reader that stopped reading leaves queued; past this the stream is reset instead.
 */
const MAX_UNREAD_BYTES = 4 * 1024 * 1024;

/** A body that arrives in BODY frames: a stream the reader pulls from, fed as frames come. */
class IncomingBody {
  readonly stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  #controller!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  #done = false;

  constructor(onCancel: () => void) {
    this.stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        cancel: () => {
          this.#done = true;
          onCancel();
        },
      },
      { highWaterMark: 0, size: (chunk?: Uint8Array<ArrayBuffer>) => chunk?.byteLength ?? 0 },
    );
  }

  /** Queues a chunk for the reader; false, with the stream failed, once more than {@link MAX_UNREAD_BYTES} are unread. */
  push(chunk: Uint8Array): boolean {
    if (this.#done) return true;
    this.#controller.enqueue(chunk.slice());
    if ((this.#controller.desiredSize ?? 0) >= -MAX_UNREAD_BYTES) return true;
    this.fail(new Error("the body was not read in time"));
    return false;
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    this.#controller.close();
  }

  fail(error: unknown): void {
    if (this.#done) return;
    this.#done = true;
    this.#controller.error(error);
  }
}

/** Sends `body` as BODY frames of at most {@link MAX_CHUNK_BYTES}, then END; stops quietly once `stopped` says so. */
async function sendBody(
  body: ReadableStream<Uint8Array> | null,
  send: (type: number, payload?: Uint8Array) => Promise<void>,
  stopped: () => boolean,
): Promise<void> {
  if (body !== null) {
    const reader = body.getReader();
    try {
      for (;;) {
        if (stopped()) {
          await reader.cancel();
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        for (let at = 0; at < value.byteLength; at += MAX_CHUNK_BYTES) {
          await send(Frame.Body, value.subarray(at, at + MAX_CHUNK_BYTES));
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (!stopped()) await send(Frame.End);
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

type ClientStream = {
  readonly resolve: (response: Response) => void;
  readonly reject: (error: unknown) => void;
  /** Stops following the request's abort signal once the stream is over. */
  readonly settled: () => void;
  body?: IncomingBody;
};

export type SessionRequest = {
  readonly method?: string;
  /** Path and query on the host, starting with `/`. */
  readonly path: string;
  readonly headers?: ConstructorParameters<typeof Headers>[0];
  readonly body?: ConstructorParameters<typeof Response>[0];
  readonly signal?: AbortSignal;
};

/**
 * The client's side: {@link handshake} checks that the host is the one `hostId` names, then {@link fetch} runs HTTP
 * exchanges on the host as streams of the session.
 */
export class ClientSession extends Channel {
  readonly #hostId: string;
  readonly #initiator: Initiator;
  #handshake: { resolve: () => void; reject: (error: Error) => void } | undefined;
  readonly #streams = new Map<number, ClientStream>();
  #nextStream = 1;
  /** Each {@link verify} waiting to hear from the relay, told whether it did. */
  readonly #verifying = new Set<(heard: boolean) => void>();

  constructor(link: Link, hostId: string) {
    super(link);
    this.#hostId = hostId;
    this.#initiator = new Initiator(prologue(hostId));
  }

  /** Sends the hello and resolves once the host proved it holds the identity of `hostId`. */
  handshake(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#handshake = { resolve, reject };
      this.sendRaw(this.#initiator.writeHello());
    });
  }

  protected onMessage(message: Uint8Array): void {
    if (this.transport === undefined) {
      this.#finishHandshake(message);
      return;
    }
    const parsed = this.openFrame(message);
    if (parsed === undefined) return this.fail(CloseCode.ProtocolError, "short frame");
    const stream = this.#streams.get(parsed.id);
    if (stream === undefined) return;
    switch (parsed.type) {
      case Frame.Response: {
        if (stream.body !== undefined) return this.fail(CloseCode.ProtocolError, "second response head");
        let head: ResponseHead;
        try {
          head = JSON.parse(fromUtf8(parsed.payload)) as ResponseHead;
        } catch {
          return this.fail(CloseCode.ProtocolError, "malformed response head");
        }
        const body = new IncomingBody(() => this.#reset(parsed.id, "cancelled"));
        stream.body = body;
        const nullBody = NULL_BODY_STATUS.has(head.status);
        stream.resolve(new Response(nullBody ? null : body.stream, { status: head.status, headers: head.headers as [string, string][] }));
        if (nullBody) body.end();
        return;
      }
      case Frame.Body:
        if (stream.body?.push(parsed.payload) === false) {
          stream.reject(new Error("the response body was not read in time"));
          this.#reset(parsed.id, "the response body was not read in time");
        }
        return;
      case Frame.End:
        stream.body?.end();
        this.#drop(parsed.id);
        return;
      case Frame.Reset: {
        const error = new Error(`the host reset the request: ${fromUtf8(parsed.payload)}`);
        stream.reject(error);
        stream.body?.fail(error);
        this.#drop(parsed.id);
        return;
      }
      default:
        return this.fail(CloseCode.ProtocolError, `unexpected frame ${parsed.type}`);
    }
  }

  #finishHandshake(message: Uint8Array): void {
    const pending = this.#handshake;
    try {
      const reply = this.#initiator.readReply(message);
      const proof = reply.payload;
      if (proof.byteLength !== SIGN_PUBLIC_BYTES + SIGNATURE_BYTES) throw new NoiseError("malformed host proof");
      const signPublic = proof.subarray(0, SIGN_PUBLIC_BYTES);
      if (base32(sha256(signPublic).subarray(0, 16)) !== this.#hostId) throw new NoiseError("the host's key does not match its id");
      if (!ed25519.verify(proof.subarray(SIGN_PUBLIC_BYTES), staticSigned(this.#hostId, reply.remoteStatic), signPublic))
        throw new NoiseError("the host's static key is not signed by its identity");
      this.transport = reply.transport;
      this.ready();
      pending?.resolve();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.fail(CloseCode.AuthFailed, reason);
      pending?.reject(new SessionClosed(CloseCode.AuthFailed, reason));
    }
  }

  /** The owner heard from the relay: any message, a `pong` included. */
  heard(): void {
    for (const verifying of this.#verifying) verifying(true);
  }

  /**
   * Whether the link still carries messages: pings the relay and resolves true once anything arrives within
   * `timeoutMs`. Otherwise the socket died without a close reaching this side: the session closes with `4408`, failing
   * what is open on it, and this resolves false. A closed session resolves false at once.
   */
  verify(timeoutMs: number): Promise<boolean> {
    if (this.closed !== undefined) return Promise.resolve(false);
    return new Promise((resolve) => {
      const settle = (heard: boolean) => {
        clearTimeout(timer);
        this.#verifying.delete(settle);
        resolve(heard);
      };
      const timer = setTimeout(() => {
        settle(false);
        this.close(CloseCode.Timeout, `the relay did not answer within ${timeoutMs / 1000} s`);
      }, timeoutMs);
      this.#verifying.add(settle);
      this.link.ping?.();
    });
  }

  protected onClose(reason: SessionClosed): void {
    for (const verifying of this.#verifying) verifying(false);
    this.#handshake?.reject(reason);
    for (const stream of this.#streams.values()) {
      stream.reject(reason);
      stream.body?.fail(reason);
      stream.settled();
    }
    this.#streams.clear();
  }

  /** Forgets a stream that is over; whether it was still open. */
  #drop(id: number): boolean {
    const stream = this.#streams.get(id);
    if (stream === undefined) return false;
    this.#streams.delete(id);
    stream.settled();
    return true;
  }

  #reset(stream: number, reason: string): void {
    if (!this.#drop(stream) || this.closed !== undefined) return;
    void this.sendFrame(Frame.Reset, stream, utf8(reason)).catch(() => undefined);
  }

  /**
   * One HTTP exchange with the host, as `fetch` would make it: the response streams as the host sends it. An abort of
   * `request.signal` rejects the response, or fails its body, with the signal's reason and resets the stream.
   */
  async fetch(request: SessionRequest): Promise<Response> {
    const signal = request.signal;
    signal?.throwIfAborted();
    if (this.closed !== undefined) throw this.closed;
    if (this.#streams.size >= MAX_STREAMS) throw new Error("too many requests open on this relay session");
    const id = this.#nextStream++;
    const method = (request.method ?? "GET").toUpperCase();
    const headers = new Headers(request.headers);
    // A Response encodes any body `fetch` takes into a stream and names its content type, without a Request's duplex.
    const encoded = request.body === undefined || request.body === null ? null : new Response(request.body);
    const type = encoded?.headers.get("content-type");
    if (type !== null && type !== undefined && !headers.has("content-type")) headers.set("content-type", type);
    const head: RequestHead = { method, path: request.path, headers: [...headers] };
    const abort = () => {
      const stream = this.#streams.get(id);
      stream?.reject(signal?.reason);
      stream?.body?.fail(signal?.reason);
      this.#reset(id, "aborted");
    };
    const response = new Promise<Response>((resolve, reject) => {
      this.#streams.set(id, { resolve, reject, settled: () => signal?.removeEventListener("abort", abort) });
    });
    // The listener stays while the response body streams, so an abort then fails the body.
    signal?.addEventListener("abort", abort, { once: true });
    await this.sendFrame(Frame.Request, id, utf8(JSON.stringify(head)));
    // The host takes a GET or HEAD as complete with its REQUEST: it reads no body for one, so no END follows.
    if (method === "GET" || method === "HEAD") return response;
    void sendBody(encoded?.body ?? null, (type, payload) => this.sendFrame(type, id, payload), () => !this.#streams.has(id)).catch(
      () => this.#reset(id, "request body failed"),
    );
    return response;
  }
}

/** Answers one request of a session; `signal` aborts when the client resets the stream or the session ends. */
export type SessionHandler = (head: RequestHead, body: ReadableStream<Uint8Array> | null, signal: AbortSignal) => Promise<Response>;

type HostStream = { readonly body: IncomingBody | null; readonly abort: AbortController; requestEnded: boolean };

/** The host's side: answers the handshake with its identity, then hands each request stream to `handler`. */
export class HostSession extends Channel {
  readonly #identity: HostIdentity;
  readonly #handler: SessionHandler;
  readonly #responder: Responder;
  readonly #streams = new Map<number, HostStream>();

  constructor(link: Link, identity: HostIdentity, handler: SessionHandler) {
    super(link);
    this.#identity = identity;
    this.#handler = handler;
    this.#responder = new Responder(prologue(identity.hostId), identity.noiseStatic);
  }

  protected onMessage(message: Uint8Array): void {
    if (this.transport === undefined) {
      this.#responder.readHello(message);
      const { message: reply, transport } = this.#responder.writeReply(
        concat(this.#identity.signPublic, this.#identity.staticSignature),
      );
      this.sendRaw(reply);
      this.transport = transport;
      this.ready();
      return;
    }
    const parsed = this.openFrame(message);
    if (parsed === undefined) return this.fail(CloseCode.ProtocolError, "short frame");
    const stream = this.#streams.get(parsed.id);
    switch (parsed.type) {
      case Frame.Request: {
        if (stream !== undefined) return this.fail(CloseCode.ProtocolError, "stream already open");
        if (this.#streams.size >= MAX_STREAMS) {
          void this.sendFrame(Frame.Reset, parsed.id, utf8("too many streams")).catch(() => undefined);
          return;
        }
        let head: RequestHead;
        try {
          head = JSON.parse(fromUtf8(parsed.payload)) as RequestHead;
        } catch {
          return this.fail(CloseCode.ProtocolError, "malformed request head");
        }
        if (typeof head.path !== "string" || !head.path.startsWith("/") || typeof head.method !== "string" || !Array.isArray(head.headers))
          return this.fail(CloseCode.ProtocolError, "malformed request head");
        const abort = new AbortController();
        const bodied = head.method !== "GET" && head.method !== "HEAD";
        const body = bodied ? new IncomingBody(() => undefined) : null;
        this.#streams.set(parsed.id, { body, abort, requestEnded: !bodied });
        void this.#answer(parsed.id, head, body, abort);
        return;
      }
      case Frame.Body:
        if (stream !== undefined && stream.body?.push(parsed.payload) === false) {
          this.#streams.delete(parsed.id);
          stream.abort.abort();
          void this.sendFrame(Frame.Reset, parsed.id, utf8("the request body was not read in time")).catch(() => undefined);
        }
        return;
      case Frame.End:
        if (stream !== undefined) {
          stream.requestEnded = true;
          stream.body?.end();
        }
        return;
      case Frame.Reset:
        if (stream !== undefined) {
          this.#streams.delete(parsed.id);
          stream.body?.fail(new Error("the client reset the request"));
          stream.abort.abort();
        }
        return;
      default:
        return this.fail(CloseCode.ProtocolError, `unexpected frame ${parsed.type}`);
    }
  }

  async #answer(id: number, head: RequestHead, body: IncomingBody | null, abort: AbortController): Promise<void> {
    const live = () => this.#streams.has(id) && this.closed === undefined;
    const send = (type: number, payload?: Uint8Array) => this.sendFrame(type, id, payload);
    let response: Response;
    try {
      response = await this.#handler(head, body?.stream ?? null, abort.signal);
    } catch (error) {
      if (live()) {
        this.#streams.delete(id);
        await send(Frame.Reset, utf8(error instanceof Error ? error.message : String(error))).catch(() => undefined);
      }
      return;
    }
    if (!live()) {
      await response.body?.cancel();
      return;
    }
    const reply: ResponseHead = { status: response.status, headers: [...response.headers] };
    try {
      await send(Frame.Response, utf8(JSON.stringify(reply)));
      await sendBody(response.body, send, () => !live());
    } catch {
      // The session closed under the response; there is no one left to tell.
    } finally {
      this.#streams.delete(id);
    }
  }

  protected onClose(reason: SessionClosed): void {
    for (const stream of this.#streams.values()) {
      stream.body?.fail(reason);
      stream.abort.abort();
    }
    this.#streams.clear();
  }
}

export type WebSocketConstructor = new (url: string) => WebSocket;

export type ConnectOptions = {
  /** The relay's origin, e.g. `wss://relay.toodo.dev`. */
  readonly relay: string;
  readonly hostId: string;
  readonly WebSocket?: WebSocketConstructor;
  /**
   * How often the client pings the relay so an idle session stays open. A session that heard nothing in a whole
   * interval after a ping, not even the `pong`, closes with `4408`: its socket died without a close reaching the client.
   */
  readonly keepaliveMs?: number;
};

const KEEPALIVE_MS = 30_000;

/**
 * Opens a session to `hostId` through the relay and finishes the handshake: the session is ready for
 * {@link ClientSession.fetch} when this resolves. Rejects with {@link SessionClosed} when the relay refuses the
 * session (the host is offline, rate limits) or the host fails its identity check.
 */
export async function connectSession(options: ConnectOptions): Promise<ClientSession> {
  const Socket = options.WebSocket ?? WebSocket;
  const socket = new Socket(`${options.relay.replace(/\/$/, "")}/v1/client/${options.hostId}`);
  socket.binaryType = "arraybuffer";
  const session = new ClientSession(
    {
      sendData: (message) => {
        if (socket.readyState === socket.OPEN) socket.send(message);
      },
      sendAck: (total) => {
        if (socket.readyState === socket.OPEN) socket.send(ackText(total));
      },
      close: (code, reason) => {
        socket.close(code, reason);
      },
      ping: () => {
        if (socket.readyState === socket.OPEN) socket.send("ping");
      },
    },
    options.hostId,
  );
  let heard = true;
  const keepaliveMs = options.keepaliveMs ?? KEEPALIVE_MS;
  const keepalive = setInterval(() => {
    // A dead socket may never fire its close, so the session's own close stops the keepalive too.
    if (session.closed !== undefined) return clearInterval(keepalive);
    if (!heard) return session.close(CloseCode.Timeout, `the relay did not answer for ${keepaliveMs / 1000} s`);
    heard = false;
    if (socket.readyState === socket.OPEN) socket.send("ping");
  }, keepaliveMs);
  socket.addEventListener("message", (event: MessageEvent) => {
    heard = true;
    session.heard();
    const data: unknown = event.data;
    if (typeof data === "string") {
      if (data === "pong") return;
      const total = readAckText(data);
      if (total === undefined) session.close(CloseCode.ProtocolError, "unexpected text message");
      else session.receiveAck(total);
      return;
    }
    if (data instanceof ArrayBuffer && data.byteLength <= MAX_MESSAGE_BYTES) session.receiveData(new Uint8Array(data));
    else session.close(CloseCode.TooBig, "message too big");
  });
  socket.addEventListener("close", (event: CloseEvent) => {
    clearInterval(keepalive);
    session.receiveClose(event.code, event.reason);
  });
  await new Promise<void>((resolve, reject) => {
    const opened = () => {
      socket.removeEventListener("close", closed);
      resolve();
    };
    const closed = (event: CloseEvent) => {
      socket.removeEventListener("open", opened);
      reject(new SessionClosed(event.code, event.reason));
    };
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("close", closed, { once: true });
  });
  await session.handshake();
  return session;
}
