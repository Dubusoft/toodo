import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUPERVISOR_STATUS_EVENT, type SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { reopenSupervisorStatus, useSupervisorStatus } from "@/web/supervisor-status";

const serverFetch = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Response>>());

vi.mock("@/web/connection", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/web/connection")>()), serverFetch }));

const TOKEN_KEY = "toodo-server-token";

// The delays of supervisor-status.ts.
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

const snapshot = (at: number): SupervisorStatusSnapshot => ({ at, status: [`page ${at}`], quota: null, lanes: [] });

const frame = (value: SupervisorStatusSnapshot, event: string = SUPERVISOR_STATUS_EVENT) =>
  `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;

/** A response whose body the test feeds and ends. */
function controlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(body, { status: 200 }),
    push: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
    end: () => controller.close(),
  };
}

/** Lets pending promise work (stream reads, state updates) run without moving the clock. */
async function settle() {
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0);
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** A connection that ends at once. */
function endedStream(): Response {
  const stream = controlledStream();
  stream.end();
  return stream.response;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem(TOKEN_KEY, "secret");
  serverFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("useSupervisorStatus opening", () => {
  it("opens the status stream with the token and an abort signal while active", async () => {
    serverFetch.mockResolvedValue(controlledStream().response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    expect(serverFetch).toHaveBeenCalledTimes(1);
    const [path, init] = serverFetch.mock.calls[0]!;
    expect(path).toBe("/api/supervisor/status");
    expect(init?.headers).toEqual({ Authorization: "Bearer secret" });
    expect(init?.signal?.aborted).toBe(false);
    expect(result.current).toEqual({ snapshot: null, error: null });
  });

  it("adds ?watch=0 when watch is false", async () => {
    serverFetch.mockResolvedValue(controlledStream().response);
    renderHook(() => useSupervisorStatus(true, { watch: false }));
    await settle();

    expect(serverFetch.mock.calls.map(([path]) => path)).toEqual(["/api/supervisor/status?watch=0"]);
  });

  it("does not open the stream while inactive", async () => {
    renderHook(() => useSupervisorStatus(false));
    await advance(MAX_RETRY_MS * 2);

    expect(serverFetch).not.toHaveBeenCalled();
  });

  it("shows the missing token as the error and retries after the first delay without calling the server", async () => {
    localStorage.clear();
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    expect(serverFetch).not.toHaveBeenCalled();
    expect(result.current.error).toBe("No access token for the Toodo server.");

    localStorage.setItem(TOKEN_KEY, "late");
    serverFetch.mockResolvedValue(controlledStream().response);
    await advance(FIRST_RETRY_MS - 1);
    expect(serverFetch).not.toHaveBeenCalled();
    await advance(1);
    expect(serverFetch).toHaveBeenCalledTimes(1);
  });
});

describe("useSupervisorStatus reconnecting", () => {
  it("reconnects once, only after the first delay, when the stream ends", async () => {
    serverFetch.mockResolvedValueOnce(endedStream()).mockResolvedValue(controlledStream().response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    expect(serverFetch).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe("The status stream ended.");

    await advance(FIRST_RETRY_MS - 1);
    expect(serverFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(serverFetch).toHaveBeenCalledTimes(2);
    await advance(FIRST_RETRY_MS - 1);
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });

  it("reconnects once, only after the first delay, when serverFetch rejects, and shows the error message", async () => {
    serverFetch.mockRejectedValueOnce(new TypeError("connection refused")).mockResolvedValue(controlledStream().response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    expect(serverFetch).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe("connection refused");

    await advance(FIRST_RETRY_MS - 1);
    expect(serverFetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });

  it("shows the HTTP status of a failed response and reconnects after the first delay", async () => {
    serverFetch
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValue(controlledStream().response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    expect(result.current.error).toBe("The status stream failed: HTTP 503");
    await advance(FIRST_RETRY_MS);
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });

  it("doubles the delay after each consecutive failure and caps it at the maximum", async () => {
    serverFetch.mockRejectedValue(new TypeError("down"));
    renderHook(() => useSupervisorStatus(true));
    await settle();
    expect(serverFetch).toHaveBeenCalledTimes(1);

    const delays: number[] = [];
    for (let delay = FIRST_RETRY_MS; delays.length < 9; delay = Math.min(delay * 2, MAX_RETRY_MS)) delays.push(delay);
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000]);

    let calls = 1;
    for (const delay of delays) {
      await advance(delay - 1);
      expect(serverFetch).toHaveBeenCalledTimes(calls);
      await advance(1);
      calls += 1;
      expect(serverFetch).toHaveBeenCalledTimes(calls);
    }
  });

  it("resets the delay to the first one after a frame arrives on a connection", async () => {
    const third = controlledStream();
    serverFetch
      .mockRejectedValueOnce(new TypeError("down"))
      .mockRejectedValueOnce(new TypeError("down"))
      .mockResolvedValueOnce(third.response)
      .mockResolvedValue(controlledStream().response);
    renderHook(() => useSupervisorStatus(true));
    await settle();
    await advance(FIRST_RETRY_MS);
    await advance(2 * FIRST_RETRY_MS);
    expect(serverFetch).toHaveBeenCalledTimes(3);

    third.push(frame(snapshot(1)));
    await settle();
    third.end();
    await settle();

    // Without the reset the next wait would be 4 * FIRST_RETRY_MS.
    await advance(FIRST_RETRY_MS - 1);
    expect(serverFetch).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(serverFetch).toHaveBeenCalledTimes(4);
  });

  it("keeps doubling when a connection opens but sends no frame", async () => {
    serverFetch
      .mockResolvedValueOnce(endedStream())
      .mockResolvedValueOnce(endedStream())
      .mockResolvedValue(controlledStream().response);
    renderHook(() => useSupervisorStatus(true));
    await settle();
    await advance(FIRST_RETRY_MS);
    expect(serverFetch).toHaveBeenCalledTimes(2);

    await advance(2 * FIRST_RETRY_MS - 1);
    expect(serverFetch).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(serverFetch).toHaveBeenCalledTimes(3);
  });
});

describe("useSupervisorStatus state", () => {
  it("exposes each snapshot and ignores frames of other events", async () => {
    const stream = controlledStream();
    serverFetch.mockResolvedValue(stream.response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    stream.push(frame(snapshot(1), "other"));
    await settle();
    expect(result.current.snapshot).toBeNull();

    stream.push(frame(snapshot(1)));
    await settle();
    expect(result.current).toEqual({ snapshot: snapshot(1), error: null });

    stream.push(frame(snapshot(2)));
    await settle();
    expect(result.current.snapshot).toEqual(snapshot(2));
  });

  it("assembles a frame split across chunks", async () => {
    const stream = controlledStream();
    serverFetch.mockResolvedValue(stream.response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();

    const text = frame(snapshot(7));
    stream.push(text.slice(0, 20));
    await settle();
    expect(result.current.snapshot).toBeNull();
    stream.push(text.slice(20));
    await settle();
    expect(result.current.snapshot).toEqual(snapshot(7));
  });

  it("keeps the last snapshot while down, shows why, and clears the error with the next snapshot", async () => {
    const first = controlledStream();
    const second = controlledStream();
    serverFetch.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();
    first.push(frame(snapshot(1)));
    await settle();
    first.end();
    await settle();

    expect(result.current).toEqual({ snapshot: snapshot(1), error: "The status stream ended." });

    // Reconnecting does not clear the error until a snapshot arrives.
    await advance(FIRST_RETRY_MS);
    expect(serverFetch).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual({ snapshot: snapshot(1), error: "The status stream ended." });

    second.push(frame(snapshot(2)));
    await settle();
    expect(result.current).toEqual({ snapshot: snapshot(2), error: null });
  });

  it("keeps the snapshot across a rejected reconnect and replaces the error", async () => {
    const first = controlledStream();
    serverFetch
      .mockResolvedValueOnce(first.response)
      .mockRejectedValueOnce(new TypeError("connection refused"))
      .mockResolvedValue(controlledStream().response);
    const { result } = renderHook(() => useSupervisorStatus(true));
    await settle();
    first.push(frame(snapshot(1)));
    await settle();
    first.end();
    await settle();
    await advance(FIRST_RETRY_MS);

    expect(result.current).toEqual({ snapshot: snapshot(1), error: "connection refused" });
  });
});

describe("useSupervisorStatus kept snapshot", () => {
  it("starts a hook mounted later with the snapshot another one already received", async () => {
    const first = controlledStream();
    serverFetch.mockResolvedValueOnce(first.response).mockResolvedValue(controlledStream().response);
    renderHook(() => useSupervisorStatus(true, { watch: false }));
    await settle();
    first.push(frame(snapshot(1)));
    await settle();

    const second = renderHook(() => useSupervisorStatus(true));
    expect(second.result.current).toEqual({ snapshot: snapshot(1), error: null });
  });

  it("starts a new hook at null once every follower has unmounted", async () => {
    const first = controlledStream();
    serverFetch.mockResolvedValueOnce(first.response).mockResolvedValue(controlledStream().response);
    const { unmount } = renderHook(() => useSupervisorStatus(true));
    await settle();
    first.push(frame(snapshot(1)));
    await settle();
    unmount();

    const next = renderHook(() => useSupervisorStatus(true));
    expect(next.result.current.snapshot).toBeNull();
  });
});

describe("useSupervisorStatus sharing", () => {
  const paths = () => serverFetch.mock.calls.map(([path]) => path);
  const signalOf = (call: number) => serverFetch.mock.calls[call]![1]!.signal!;
  const WATCHING = "/api/supervisor/status";
  const QUIET = "/api/supervisor/status?watch=0";

  it("opens one watching stream for followers of both kinds and gives each its snapshot", async () => {
    const stream = controlledStream();
    serverFetch.mockResolvedValue(stream.response);
    const { result } = renderHook(() => [
      useSupervisorStatus(true),
      useSupervisorStatus(true, { watch: false }),
      useSupervisorStatus(true),
    ]);
    await settle();
    stream.push(frame(snapshot(1)));
    await settle();

    expect(paths()).toEqual([WATCHING]);
    expect(result.current.map((state) => state.snapshot)).toEqual([snapshot(1), snapshot(1), snapshot(1)]);
  });

  it("switches between quiet and watching as watchers join and leave, keeping the snapshot", async () => {
    const quiet = controlledStream();
    const watching = controlledStream();
    serverFetch
      .mockResolvedValueOnce(quiet.response)
      .mockResolvedValueOnce(watching.response)
      .mockResolvedValue(controlledStream().response);
    const first = renderHook(() => useSupervisorStatus(true, { watch: false }));
    await settle();
    quiet.push(frame(snapshot(1)));
    await settle();

    const second = renderHook(() => useSupervisorStatus(true));
    await settle();
    expect(paths()).toEqual([QUIET, WATCHING]);
    expect(signalOf(0).aborted).toBe(true);
    expect(second.result.current.snapshot).toEqual(snapshot(1));

    // What the aborted stream still sends, and its end, reach nobody.
    quiet.push(frame(snapshot(9)));
    quiet.end();
    await settle();
    expect(first.result.current).toEqual({ snapshot: snapshot(1), error: null });

    second.unmount();
    await settle();
    expect(paths()).toEqual([QUIET, WATCHING, QUIET]);
    expect(signalOf(1).aborted).toBe(true);
    expect(signalOf(2).aborted).toBe(false);
    expect(first.result.current.snapshot).toEqual(snapshot(1));
  });

  it("leaves the stream alone when a join or a leave does not change the need to watch", async () => {
    serverFetch.mockResolvedValue(controlledStream().response);
    renderHook(() => useSupervisorStatus(true));
    await settle();
    const quiet = renderHook(() => useSupervisorStatus(true, { watch: false }));
    const watching = renderHook(() => useSupervisorStatus(true));
    await settle();
    quiet.unmount();
    watching.unmount();
    await settle();

    expect(paths()).toEqual([WATCHING]);
    expect(signalOf(0).aborted).toBe(false);
  });

  it("shows a follower that joins the current error at once", async () => {
    serverFetch.mockRejectedValue(new TypeError("down"));
    renderHook(() => useSupervisorStatus(true));
    await settle();

    const late = renderHook(() => useSupervisorStatus(true));

    expect(late.result.current.error).toBe("down");
    expect(serverFetch).toHaveBeenCalledTimes(1);
  });

  it("reopens the shared stream at once, for every follower, only while there is one", async () => {
    const second = controlledStream();
    serverFetch.mockRejectedValueOnce(new TypeError("down")).mockResolvedValue(second.response);
    const { result, unmount } = renderHook(() => [useSupervisorStatus(true), useSupervisorStatus(true)]);
    await settle();

    reopenSupervisorStatus();
    await settle();
    expect(paths()).toEqual([WATCHING, WATCHING]);
    expect(signalOf(0).aborted).toBe(true);
    second.push(frame(snapshot(1)));
    await settle();
    expect(result.current).toEqual([
      { snapshot: snapshot(1), error: null },
      { snapshot: snapshot(1), error: null },
    ]);

    unmount();
    reopenSupervisorStatus();
    await advance(MAX_RETRY_MS);
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });
});

describe("useSupervisorStatus stopping", () => {
  it("aborts the signal on unmount and never reconnects", async () => {
    serverFetch.mockResolvedValue(controlledStream().response);
    const { unmount } = renderHook(() => useSupervisorStatus(true));
    await settle();
    const signal = serverFetch.mock.calls[0]![1]!.signal!;

    unmount();
    expect(signal.aborted).toBe(true);
    await advance(MAX_RETRY_MS * 3);
    expect(serverFetch).toHaveBeenCalledTimes(1);
  });

  it("does not reconnect when unmounted while waiting to reconnect", async () => {
    serverFetch.mockRejectedValue(new TypeError("down"));
    const { unmount } = renderHook(() => useSupervisorStatus(true));
    await settle();
    await advance(FIRST_RETRY_MS);
    expect(serverFetch).toHaveBeenCalledTimes(2);

    unmount();
    await advance(MAX_RETRY_MS * 3);
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });

  it("aborts and stops when active turns false, and follows again when it turns true", async () => {
    serverFetch.mockResolvedValue(controlledStream().response);
    const { rerender } = renderHook(({ active }) => useSupervisorStatus(active), { initialProps: { active: true } });
    await settle();
    const signal = serverFetch.mock.calls[0]![1]!.signal!;

    rerender({ active: false });
    expect(signal.aborted).toBe(true);
    await advance(MAX_RETRY_MS * 3);
    expect(serverFetch).toHaveBeenCalledTimes(1);

    rerender({ active: true });
    await settle();
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });

  it("restarts the stream with the new URL when watch changes", async () => {
    serverFetch.mockResolvedValue(controlledStream().response);
    const { rerender } = renderHook(({ watch }) => useSupervisorStatus(true, { watch }), { initialProps: { watch: true } });
    await settle();
    const signal = serverFetch.mock.calls[0]![1]!.signal!;

    rerender({ watch: false });
    await settle();

    expect(signal.aborted).toBe(true);
    expect(serverFetch.mock.calls.map(([path]) => path)).toEqual(["/api/supervisor/status", "/api/supervisor/status?watch=0"]);
  });
});
