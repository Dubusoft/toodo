import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/web/stream-worker";

const PATH = "/api/events";
const HEADERS = { Authorization: "Bearer secret" };

/** The upstream requests, as the hub and a page that falls back make them, each answered with `respond`. */
let requests: { path: string; signal: AbortSignal | undefined }[];
let respond: () => Promise<Response>;
let workers: FakeSharedWorker[];
/** Whether the worker script loads; its hub gets no page while it does not. */
let loads: boolean;

/** Connects each page to the real worker script, which this test imports into the page. */
class FakeSharedWorker extends EventTarget {
  readonly port: MessagePort;
  constructor() {
    super();
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    workers.push(this);
    if (loads) dispatchEvent(Object.assign(new Event("connect"), { ports: [port2] }));
  }
}

function openStream(): Promise<Response> {
  return Promise.resolve(new Response(new ReadableStream<Uint8Array>()));
}

/** Resolves once `signal` aborts. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** A fresh copy of the page's module, as another tab has. */
async function tab() {
  vi.resetModules();
  return (await import("@/web/shared-streams")).sharedStream;
}

beforeEach(() => {
  requests = [];
  workers = [];
  loads = true;
  respond = openStream;
  vi.stubGlobal("SharedWorker", FakeSharedWorker);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    requests.push({ path, signal: init?.signal ?? undefined });
    return respond();
  });
});

afterEach(async () => {
  dispatchEvent(new Event("pagehide"));
  // The hub outlives a test, so the next one starts once this one's streams are closed there.
  if (loads) await Promise.all(requests.map(({ signal }) => aborted(signal)));
  vi.unstubAllGlobals();
});

describe("sharedStream", () => {
  it("streams to two tabs over one connection, which closes when both cancelled", async () => {
    const [one, two] = [await tab(), await tab()];
    const responses = await Promise.all([one(PATH, { headers: HEADERS }), two(PATH, { headers: HEADERS })]);
    const readers = responses.map((response) => response.body!.getReader());
    for (const reader of readers) expect(new TextDecoder().decode((await reader.read()).value)).toBe(":\n\n");
    expect(requests).toHaveLength(1);
    await readers[0]!.cancel();
    expect(requests[0]!.signal!.aborted).toBe(false);
    await readers[1]!.cancel();
    await aborted(requests[0]!.signal);
  });

  it("rejects with the reason of an abort before the answer, and errors the body with one after it", async () => {
    const sharedStream = await tab();
    const reason = new Error("left");
    await expect(sharedStream(PATH, { headers: HEADERS, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(workers).toHaveLength(0);

    const waiting = new AbortController();
    const requested = new Promise<void>((resolve) => {
      respond = () => {
        resolve();
        return new Promise(() => {});
      };
    });
    const unanswered = sharedStream(PATH, { headers: HEADERS, signal: waiting.signal });
    await requested;
    waiting.abort(reason);
    await expect(unanswered).rejects.toBe(reason);
    await aborted(requests[0]!.signal);

    respond = openStream;
    const open = new AbortController();
    const reader = (await sharedStream(PATH, { headers: HEADERS, signal: open.signal })).body!.getReader();
    await reader.read();
    open.abort(reason);
    await expect(reader.read()).rejects.toBe(reason);
    await aborted(requests[1]!.signal);
  });

  it("answers with a refusal as the server sent it, and rejects with a TypeError when none answers", async () => {
    const sharedStream = await tab();
    respond = () => Promise.resolve(new Response("Toodo API: no", { status: 401, headers: { "x-from": "server" } }));
    const response = await sharedStream(PATH, { headers: HEADERS });
    expect([response.status, response.headers.get("x-from")]).toEqual([401, "server"]);
    expect(await response.text()).toBe("Toodo API: no");
    respond = () => Promise.reject(new TypeError("connection refused"));
    await expect(sharedStream(PATH, { headers: HEADERS })).rejects.toThrow(TypeError);
  });

  it("ends every stream on pagehide and connects anew afterwards", async () => {
    const sharedStream = await tab();
    const reader = (await sharedStream(PATH, { headers: HEADERS })).body!.getReader();
    await reader.read();
    dispatchEvent(new Event("pagehide"));
    expect((await reader.read()).done).toBe(true);
    await aborted(requests[0]!.signal);
    expect((await sharedStream(PATH, { headers: HEADERS })).ok).toBe(true);
    expect(workers).toHaveLength(2);
  });

  it("fetches by itself what waits for a worker that cannot load, and every later stream", async () => {
    loads = false;
    const sharedStream = await tab();
    const waiting = sharedStream(PATH, { headers: HEADERS });
    expect(requests).toHaveLength(0);
    workers[0]!.dispatchEvent(new Event("error"));
    expect((await waiting).ok).toBe(true);
    expect((await sharedStream(PATH, { headers: HEADERS })).ok).toBe(true);
    expect(requests.map(({ path }) => path)).toEqual([PATH, PATH]);
    expect(workers).toHaveLength(1);
  });
});
