import { afterEach, describe, expect, it, vi } from "vitest";
import { readServerSentEvents } from "@/web/event";
import { parseServerSentEvents, type ServerSentEvent } from "@/web/server-sent-events";

const TOKEN_KEY = "toodo-server-token";

/** A stream that stays open until the test ends, or one that ends at once. */
function eventStream(open: boolean): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (!open) controller.close();
      },
    }),
    { status: 200 },
  );
}

/** A stream that sends `text`, then stays open or ends. */
function eventStreamOf(text: string, open: boolean): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        if (!open) controller.close();
      },
    }),
    { status: 200 },
  );
}

/** A fresh copy of the module, since it keeps one connection for the whole page. */
async function freshEventModule() {
  vi.resetModules();
  return import("@/web/event");
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("event stream connection", () => {
  it("tells reconnect listeners only once the server answers again", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    const stream = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(eventStream(false))
      .mockRejectedValueOnce(new TypeError("connection refused"))
      .mockRejectedValueOnce(new TypeError("connection refused"))
      .mockResolvedValueOnce(eventStream(true));
    // The failed connections make the app probe the server (see connection.ts), which stays down.
    vi.stubGlobal("fetch", (path: string) =>
      path === "/api/events" ? stream() : Promise.reject(new TypeError("connection refused")),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen, onReconnect } = await freshEventModule();
    const reconnected = vi.fn();
    onReconnect(reconnected);
    const unlisten = await listen("tasks-changed", () => {});

    await vi.advanceTimersByTimeAsync(1000 + 2000);
    expect(stream).toHaveBeenCalledTimes(3);
    expect(reconnected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4000);
    expect(stream).toHaveBeenCalledTimes(4);
    expect(reconnected).toHaveBeenCalledTimes(1);
    unlisten();
  });

  it("reconnects at once when the server answers again", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    const stream = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(eventStream(false))
      .mockRejectedValueOnce(new TypeError("connection refused"))
      .mockResolvedValueOnce(eventStream(true));
    vi.stubGlobal("fetch", (path: string) =>
      path === "/api/events" ? stream() : Promise.resolve(new Response(null, { status: 401 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen, onReconnect } = await freshEventModule();
    const reconnected = vi.fn();
    onReconnect(reconnected);
    const unlisten = await listen("tasks-changed", () => {});

    // The second connection fails, the probe it starts gets an answer, and the stream does
    // not wait out its 2 s delay.
    await vi.advanceTimersByTimeAsync(1000);
    expect(stream).toHaveBeenCalledTimes(3);
    expect(reconnected).toHaveBeenCalledTimes(1);
    unlisten();
  });

  it.each([
    ["starts again with a resync", "id: cd-1\nevent: resync\ndata:\n\n"],
    ["replays what was missed", "id: ab-2\nevent: tasks-changed\ndata: 2\n\n"],
  ])("tells reconnect listeners once when the server answers again and %s", async (_, reopened) => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    let serverUp = false;
    const stream = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(eventStreamOf("id: ab-1\nevent: ready\ndata:\n\n", false))
      .mockRejectedValueOnce(new TypeError("connection refused"))
      .mockResolvedValueOnce(eventStreamOf(reopened, true));
    vi.stubGlobal("fetch", (path: string) => {
      if (path === "/api/events") return stream();
      return serverUp ? Promise.resolve(new Response(null, { status: 401 })) : Promise.reject(new TypeError("connection refused"));
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen, onReconnect } = await freshEventModule();
    const { reachability } = await import("@/web/connection");
    const reconnected = vi.fn();
    onReconnect(reconnected);
    const unlisten = await listen("tasks-changed", () => {});

    // The second connection fails and the probe it starts finds the server down.
    await vi.advanceTimersByTimeAsync(1000);
    expect(reachability()).toBe("unreachable");
    serverUp = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(reachability()).toBe("reachable");
    expect(stream).toHaveBeenCalledTimes(3);
    expect(reconnected).toHaveBeenCalledTimes(1);
    unlisten();
  });

  it("tells reconnect listeners when the server answers again and no stream is open", async () => {
    vi.useFakeTimers();
    let serverUp = false;
    vi.stubGlobal("fetch", () =>
      serverUp ? Promise.resolve(new Response(null, { status: 401 })) : Promise.reject(new TypeError("connection refused")),
    );
    const { onReconnect } = await freshEventModule();
    const { reachability, retryNow, serverFetch } = await import("@/web/connection");
    const reconnected = vi.fn();
    onReconnect(reconnected);

    await expect(serverFetch("/api/tasks")).rejects.toThrow(TypeError);
    await vi.advanceTimersByTimeAsync(0);
    expect(reachability()).toBe("unreachable");
    serverUp = true;
    retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(reachability()).toBe("reachable");
    expect(reconnected).toHaveBeenCalledTimes(1);
  });

  it("resumes from the last event id instead of refetching everything", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    const stream = vi
      .fn<(init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(eventStreamOf("id: ab-0\nevent: ready\ndata:\n\nid: ab-1\nevent: tasks-changed\ndata: 1\n\n", false))
      .mockResolvedValueOnce(eventStreamOf("id: ab-2\nevent: tasks-changed\ndata: 2\n\n", true));
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/events" ? stream(init) : Promise.resolve(new Response(null, { status: 401 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen, onReconnect } = await freshEventModule();
    const reconnected = vi.fn();
    onReconnect(reconnected);
    const payloads: unknown[] = [];
    const unlisten = await listen("tasks-changed", (event) => payloads.push(event.payload));

    await vi.advanceTimersByTimeAsync(1000);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(new Headers(stream.mock.calls[0][0]?.headers).get("Last-Event-ID")).toBeNull();
    expect(new Headers(stream.mock.calls[1][0]?.headers).get("Last-Event-ID")).toBe("ab-1");
    expect(payloads).toEqual([1, 2]);
    expect(reconnected).not.toHaveBeenCalled();
    unlisten();
  });

  it("reconnects a stream that sends nothing, not even a keep-alive, for 45 s", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    const cancelled = vi.fn();
    const silent = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("id: ab-4\nevent: ready\ndata:\n\n"));
        },
        cancel: cancelled,
      }),
      { status: 200 },
    );
    const stream = vi
      .fn<(init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(silent)
      .mockResolvedValueOnce(eventStream(true));
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/events" ? stream(init) : Promise.resolve(new Response(null, { status: 401 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen } = await freshEventModule();
    const unlisten = await listen("tasks-changed", () => {});

    await vi.advanceTimersByTimeAsync(44_999);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();

    // The stalled stream is dropped, and the next one starts after the first retry delay.
    await vi.advanceTimersByTimeAsync(1 + 1000);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(new Headers(stream.mock.calls[1][0]?.headers).get("Last-Event-ID")).toBe("ab-4");
    unlisten();
  });

  it("keeps a stream open while keep-alives arrive", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    const stream = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              keepAlive = setInterval(() => controller.enqueue(new TextEncoder().encode(":\n\n")), 15_000);
            },
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", (path: string) =>
      path === "/api/events" ? stream() : Promise.resolve(new Response(null, { status: 401 })),
    );
    const { listen } = await freshEventModule();
    const unlisten = await listen("tasks-changed", () => {});

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(stream).toHaveBeenCalledTimes(1);
    unlisten();
    clearInterval(keepAlive);
  });

  it("tells reconnect listeners to refetch when the server sends a resync", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    vi.stubGlobal("fetch", () => Promise.resolve(eventStreamOf("id: ab-7\nevent: resync\ndata:\n\n", true)));
    const { listen, onReconnect } = await freshEventModule();
    const refetch = new Promise<void>((resolve) => onReconnect(resolve));
    const unlisten = await listen("tasks-changed", () => {});

    await expect(refetch).resolves.toBeUndefined();
    unlisten();
  });

  it("keeps the stream open past a payload that is not JSON and a listener that throws", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        eventStreamOf("event: tasks-changed\ndata: {oops\n\nevent: tasks-changed\ndata: 1\n\nevent: tasks-changed\ndata: 2\n\n", true),
      );
    vi.stubGlobal("fetch", fetch);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { listen } = await freshEventModule();
    const unlistenThrowing = await listen("tasks-changed", (event) => {
      if (event.payload === 1) throw new Error("listener failed");
    });
    const payloads: unknown[] = [];
    let resolve = () => {};
    const lastDelivered = new Promise<void>((done) => (resolve = done));
    const unlisten = await listen("tasks-changed", (event) => {
      payloads.push(event.payload);
      if (event.payload === 2) resolve();
    });

    await lastDelivered;
    expect(payloads).toEqual([1, 2]);
    expect(error).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    unlisten();
    unlistenThrowing();
  });

  it("logs a listener that rejects instead of leaving the rejection unhandled", async () => {
    localStorage.setItem(TOKEN_KEY, "secret");
    vi.stubGlobal("fetch", () => Promise.resolve(eventStreamOf("event: tasks-changed\ndata: 1\n\n", true)));
    const failure = new Error("refetch failed");
    const logged = new Promise<unknown[]>((resolve) => {
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => resolve(args));
    });
    const { listen } = await freshEventModule();
    const unlisten = await listen("tasks-changed", async () => {
      throw failure;
    });

    await expect(logged).resolves.toContain(failure);
    unlisten();
  });

  it("forgets a token the server rejects and stops retrying", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "revoked");
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("Toodo API: this device's token has expired.", { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen } = await freshEventModule();
    const unlisten = await listen("tasks-changed", () => {});

    await vi.advanceTimersByTimeAsync(60_000);
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    unlisten();
  });
});

describe("parseServerSentEvents", () => {
  it("returns complete events and keeps the incomplete rest", () => {
    const { events, rest } = parseServerSentEvents(
      'event: tasks-changed\ndata: {"workspaceId":1}\n\n:keep-alive\n\nevent: agent-statuses-changed\ndata: {"sta',
    );
    expect(events).toEqual([{ event: "tasks-changed", data: '{"workspaceId":1}' }]);
    expect(rest).toBe('event: agent-statuses-changed\ndata: {"sta');
  });

  it("joins multi-line data and accepts CRLF line ends", () => {
    const { events, rest } = parseServerSentEvents("event: x\r\ndata: a\r\ndata: b\r\n\r\n");
    expect(events).toEqual([{ event: "x", data: "a\nb" }]);
    expect(rest).toBe("");
  });

  it("reads the event id", () => {
    const { events } = parseServerSentEvents("id: ab-3\nevent: tasks-changed\ndata: {}\n\n");
    expect(events).toEqual([{ event: "tasks-changed", data: "{}", id: "ab-3" }]);
  });
});

describe("readServerSentEvents", () => {
  it("delivers events split across chunks in order and resolves when the stream ends", async () => {
    const chunks = ["event: a\nda", "ta: 1\n\nevent: b\n", "data: 2\n\n"];
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const events: ServerSentEvent[] = [];

    await readServerSentEvents(body, (event) => {
      events.push(event);
    });
    expect(events).toEqual([
      { event: "a", data: "1" },
      { event: "b", data: "2" },
    ]);
  });

  it("cancels the stream and skips the events left once the callback returns true", async () => {
    const cancelled = vi.fn();
    // The stream stays open: only the cancel lets the read resolve.
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: a\ndata: 1\n\nevent: stop\ndata: 2\n\nevent: c\ndata: 3\n\n"));
      },
      cancel: cancelled,
    });
    const events: string[] = [];

    await readServerSentEvents(body, ({ event }) => {
      events.push(event);
      return event === "stop";
    });
    expect(events).toEqual(["a", "stop"]);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });
});

describe("event stream after the app resumes", () => {
  afterEach(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  });

  it("reconnects at once instead of waiting out the retry delay", async () => {
    vi.useFakeTimers();
    localStorage.setItem(TOKEN_KEY, "secret");
    const stream = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(eventStream(false))
      .mockResolvedValueOnce(eventStream(false))
      .mockResolvedValueOnce(eventStream(true));
    vi.stubGlobal("fetch", (path: string) =>
      path === "/api/events" ? stream() : Promise.resolve(new Response(null, { status: 401 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { listen } = await freshEventModule();
    const unlisten = await listen("tasks-changed", () => {});

    await vi.advanceTimersByTimeAsync(1000);
    expect(stream).toHaveBeenCalledTimes(2);

    // The next retry waits 2 s; the app coming back to the foreground cuts it short.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(stream).toHaveBeenCalledTimes(3);
    unlisten();
  });
});
