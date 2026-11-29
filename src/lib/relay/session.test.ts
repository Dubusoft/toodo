// @vitest-environment node
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { generateKeyPair } from "./noise";
import { ClientSession, HostSession, hostIdentity, type Link, SessionClosed, type SessionHandler } from "./session";
import { CloseCode, hostIdOf, SESSION_WINDOW_BYTES } from "./wire";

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
