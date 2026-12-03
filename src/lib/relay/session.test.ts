// @vitest-environment node
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPair } from "./noise";
import { ClientSession, connectSession, HostSession, hostIdentity, type Link, SessionClosed, type SessionHandler, type WebSocketConstructor } from "./session";
import { ackText, CloseCode, hostIdOf, readAckText, SESSION_WINDOW_BYTES } from "./wire";

/**
 * A client and a host session joined the way the relay joins them: each DATA message and ack is delivered on a later
 * task, and a side that has more than the window in flight fails the test, as the relay would close its session.
 */
async function pair(handler: SessionHandler, options: { readonly hostId?: string } = {}) {
  const signSecret = ed25519.utils.randomSecretKey();
  const realId = await hostIdOf(ed25519.getPublicKey(signSecret));
  const identity = hostIdentity(realId, signSecret, generateKeyPair());
  const inFlight = { toHost: 0, toClient: 0, peak: 0 };
  let client!: ClientSession;
  let host!: HostSession;
  const later = (task: () => void) => setTimeout(task, 0);
  const clientLink: Link = {
    sendData: (message) => {
      inFlight.toHost += message.byteLength;
      inFlight.peak = Math.max(inFlight.peak, inFlight.toHost);
      expect(inFlight.toHost).toBeLessThanOrEqual(SESSION_WINDOW_BYTES);
      later(() => host.receiveData(message));
    },
    sendAck: (total) => later(() => host.receiveAck(total)),
    close: (code, reason) => later(() => host.receiveClose(code, reason)),
  };
  const hostLink: Link = {
    sendData: (message) => {
      inFlight.toClient += message.byteLength;
      inFlight.peak = Math.max(inFlight.peak, inFlight.toClient);
      expect(inFlight.toClient).toBeLessThanOrEqual(SESSION_WINDOW_BYTES);
      later(() => client.receiveData(message));
    },
    sendAck: (total) => later(() => client.receiveAck(total)),
    close: (code, reason) => later(() => client.receiveClose(code, reason)),
  };
  // The window counts what the receiver has not acked yet, so an ack releases what it covers.
  let ackedByHost = 0;
  let ackedByClient = 0;
  const hostAck = hostLink.sendAck;
  hostLink.sendAck = (total) => {
    inFlight.toHost -= total - ackedByHost;
    ackedByHost = total;
    hostAck(total);
  };
  const clientAck = clientLink.sendAck;
  clientLink.sendAck = (total) => {
    inFlight.toClient -= total - ackedByClient;
    ackedByClient = total;
    clientAck(total);
  };
  host = new HostSession(hostLink, identity, handler);
  client = new ClientSession(clientLink, options.hostId ?? realId);
  return { client, host, inFlight };
}

const echo: SessionHandler = async (head, body) =>
  new Response(body === null ? `${head.method} ${head.path}` : await new Response(body).arrayBuffer(), {
    status: 201,
    headers: { "x-seen-type": new Headers(head.headers as [string, string][]).get("content-type") ?? "" },
  });

describe("relay sessions", () => {
  it("answers a request with the host's status, headers, and body", async () => {
    const { client } = await pair(echo);
    await client.handshake();
    const response = await client.fetch({ path: "/api/health?x=1" });
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("GET /api/health?x=1");
  });

  it("carries bodies larger than the window both ways without passing it", async () => {
    const { client, inFlight } = await pair(echo);
    await client.handshake();
    const payload = new Uint8Array(1024 * 1024 + 7).map((_, index) => index % 251);
    const response = await client.fetch({ method: "POST", path: "/upload", body: payload, headers: { "content-type": "application/octet-stream" } });
    expect(response.headers.get("x-seen-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
    expect(inFlight.peak).toBeGreaterThan(SESSION_WINDOW_BYTES / 2);
  });

  it("streams a response as the host writes it, like an event stream", async () => {
    let push!: (text: string) => void;
    const { client } = await pair(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          push = (text) => controller.enqueue(new TextEncoder().encode(text));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    await client.handshake();
    const response = await client.fetch({ path: "/api/events" });
    const reader = response.body!.getReader();
    push("data: one\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: one\n\n");
    push("data: two\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: two\n\n");
  });

  it("aborts the host's handler when the client cancels the response", async () => {
    let aborted!: Promise<void>;
    const { client } = await pair(async (_head, _body, signal) => {
      aborted = new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([1])) }));
    });
    await client.handshake();
    const response = await client.fetch({ path: "/api/events" });
    await response.body!.cancel();
    await aborted;
  });

  it("resets a request whose body the host leaves unread past its buffer", async () => {
    let aborted!: Promise<void>;
    const { client } = await pair(async (_head, _body, signal) => {
      aborted = new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return new Promise<Response>(() => undefined);
    });
    await client.handshake();
    const failure = await client.fetch({ method: "POST", path: "/upload", body: new Uint8Array(5 * 1024 * 1024) }).catch((error: unknown) => error);
    expect(String(failure)).toContain("not read in time");
    await aborted;
  });

  it("rejects a request with its signal's reason when it is aborted before the host answers", async () => {
    let aborted!: Promise<void>;
    const { client } = await pair(async (_head, _body, signal) => {
      aborted = new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return new Promise<Response>(() => undefined);
    });
    await client.handshake();
    const controller = new AbortController();
    const pending = client.fetch({ path: "/api", signal: controller.signal });
    const reason = new DOMException("timed out", "TimeoutError");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await aborted;
    await expect(client.fetch({ path: "/api", signal: controller.signal })).rejects.toBe(reason);
  });

  it("fails the body of a response whose request is aborted while it streams", async () => {
    const { client } = await pair(async () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([1])) })));
    await client.handshake();
    const controller = new AbortController();
    const response = await client.fetch({ path: "/api/events", signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await expect(reader.read()).rejects.toBeInstanceOf(DOMException);
  });

  it("refuses a host whose identity is not the id the client asked for", async () => {
    const other = await hostIdOf(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
    const { client } = await pair(echo, { hostId: other });
    const failure = await client.handshake().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SessionClosed);
    expect((failure as SessionClosed).code).toBe(CloseCode.AuthFailed);
  });

  it("fails open requests when the session closes", async () => {
    const { client, host } = await pair(() => new Promise<Response>(() => undefined));
    await client.handshake();
    const pending = client.fetch({ path: "/never" });
    host.close(CloseCode.HostOffline, "host offline");
    await expect(pending).rejects.toBeInstanceOf(SessionClosed);
  });
});

/**
 * Client sockets joined to a host through a relay that answers `ping` with `pong` while `answers` holds. A socket that
 * stops answering is one whose path died silently: its close never comes, as when the relay's close is lost.
 */
async function relay(handler: SessionHandler) {
  const signSecret = ed25519.utils.randomSecretKey();
  const hostId = await hostIdOf(ed25519.getPublicKey(signSecret));
  const identity = hostIdentity(hostId, signSecret, generateKeyPair());
  const sockets: RelaySocket[] = [];
  const later = (task: () => void) => void Promise.resolve().then(task);
  class RelaySocket extends EventTarget {
    readonly OPEN = 1;
    readyState = 0;
    binaryType = "blob";
    answers = true;
    pings = 0;
    readonly #host = new HostSession(
      {
        sendData: (message) => later(() => this.#deliver(message.slice().buffer)),
        sendAck: (total) => later(() => this.#deliver(ackText(total))),
        close: () => undefined,
      },
      identity,
      handler,
    );

    constructor() {
      super();
      sockets.push(this);
      later(() => {
        this.readyState = this.OPEN;
        this.dispatchEvent(new Event("open"));
      });
    }

    #deliver(data: ArrayBuffer | string): void {
      if (this.answers) this.dispatchEvent(new MessageEvent("message", { data }));
    }

    send(data: string | Uint8Array): void {
      if (data === "ping") {
        this.pings += 1;
        later(() => this.#deliver("pong"));
      } else if (typeof data === "string") {
        const total = readAckText(data);
        if (total !== undefined) later(() => this.#host.receiveAck(total));
      } else {
        const message = data.slice();
        later(() => this.#host.receiveData(message));
      }
    }

    close(): void {
      this.readyState = 3;
    }
  }
  const connect = (keepaliveMs?: number) =>
    connectSession({
      relay: "wss://relay.test",
      hostId,
      WebSocket: RelaySocket as unknown as WebSocketConstructor,
      ...(keepaliveMs === undefined ? {} : { keepaliveMs }),
    });
  return { connect, sockets };
}

describe("relay session liveness", () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("closes a session that hears nothing for a whole keepalive interval, and keeps one that hears the pong", async () => {
    vi.useFakeTimers();
    const { connect, sockets } = await relay(() => new Promise<Response>(() => undefined));
    const live = await connect(1000);
    const dead = await connect(1000);
    const pending = dead.fetch({ path: "/never" });
    const failed = expect(pending).rejects.toBeInstanceOf(SessionClosed);
    sockets[1]!.answers = false;

    // The first ping goes out after an interval; the close comes when the next tick finds it unanswered.
    await vi.advanceTimersByTimeAsync(1000);
    expect(dead.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(dead.closed?.code).toBe(CloseCode.Timeout);
    await failed;

    await vi.advanceTimersByTimeAsync(3000);
    expect(live.closed).toBeUndefined();
    expect(sockets[0]!.pings).toBe(5);
  });

  it("verifies a session that answers, and closes one that does not answer in time", async () => {
    vi.useFakeTimers();
    const { connect, sockets } = await relay(() => new Promise<Response>(() => undefined));
    const session = await connect();
    expect(await session.verify(5000)).toBe(true);
    expect(session.closed).toBeUndefined();

    sockets[0]!.answers = false;
    const verified = session.verify(5000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(session.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await verified).toBe(false);
    expect(session.closed?.code).toBe(CloseCode.Timeout);
    expect(await session.verify(5000)).toBe(false);
  });
});
