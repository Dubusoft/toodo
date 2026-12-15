import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The callbacks `watchConnection` gave the platform for the app's return from the background. */
const resumes = vi.hoisted(() => new Set<() => void>());

vi.mock("@/platform", () => ({
  platform: {
    kind: "web",
    onNetwork: () => () => undefined,
    onResume: (cb: () => void) => {
      resumes.add(cb);
      return () => resumes.delete(cb);
    },
  },
}));

/** The app returns from the background. */
function resume() {
  for (const cb of resumes) cb();
}

/** A fresh copy of the module, since it remembers whether the server answers. */
async function freshConnection() {
  vi.resetModules();
  return import("@/web/connection");
}

function html(status: number): Response {
  return new Response("<h1>Bad gateway</h1>", { status, headers: { "Content-Type": "text/html" } });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function serve(request: () => Response, probe: () => Response | Promise<Response>) {
  const fetch = vi.fn(async (path: string) => (path === "/api" ? probe() : request()));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const down = () => {
  throw new TypeError("Failed to fetch");
};

/** Stands in for the page's reload, which jsdom does not do. */
function stubReload() {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...location, reload });
  return reload;
}

// What `redirect: "manual"` gives when the proxy sends the browser to sign in.
const signIn = () => ({ type: "opaqueredirect", status: 0, headers: new Headers(), body: null }) as Response;

describe("reachability", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
  });

  afterEach(() => {
    resumes.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the server unreachable until a later probe gets an answer", async () => {
    const connection = await freshConnection();
    const reload = stubReload();
    let answer: () => Response = down;
    serve(down, () => answer());
    const reachable = vi.fn();
    connection.onReachable(reachable);

    await expect(connection.serverFetch("/api/rpc/list_tasks")).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(connection.reachability()).toBe("unreachable"));

    answer = () => new Response(null, { status: 401 });
    await vi.advanceTimersByTimeAsync(2000);

    expect(connection.reachability()).toBe("reachable");
    expect(reachable).toHaveBeenCalledOnce();
    // An outage keeps what was loaded on screen; only a proxy's sign-in reloads.
    expect(reload).not.toHaveBeenCalled();
  });

  it("never shows a blip that the probe answers as an outage", async () => {
    const connection = await freshConnection();
    serve(down, () => new Response(null, { status: 401 }));
    const states: string[] = [];
    connection.subscribeReachability(() => states.push(connection.reachability()));

    await expect(connection.serverFetch("/api/rpc/list_tasks")).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(connection.reachability()).toBe("reachable"));

    expect(states).toEqual(["checking", "reachable"]);
  });

  it("lets a probe tell a missed heartbeat from an outage", async () => {
    const connection = await freshConnection();
    let asks = 0;
    serve(down, () => {
      asks += 1;
      if (asks === 1) throw new TypeError("Failed to fetch");
      return new Response(null, { status: 401 });
    });
    const states: string[] = [];
    connection.subscribeReachability(() => states.push(connection.reachability()));

    connection.watchConnection();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(connection.reachability()).toBe("reachable"));

    expect(asks).toBe(2);
    expect(states).toEqual(["checking", "reachable"]);
  });

  it("tells a proxy's error page from the server's own command errors", async () => {
    const connection = await freshConnection();
    let answer = () => json({ kind: "external", code: "external", message: "gh failed" }, 502);
    serve(() => answer(), () => html(530));

    await connection.serverFetch("/api/rpc/open_pull_request");
    expect(connection.reachability()).toBe("reachable");

    answer = () => html(502);
    await connection.serverFetch("/api/rpc/open_pull_request");
    await vi.waitFor(() => expect(connection.reachability()).toBe("unreachable"));
  });

  it("tells a proxy that wants a new sign-in from an outage", async () => {
    const connection = await freshConnection();
    stubReload();
    let answer: () => Response = signIn;
    serve(down, () => answer());

    await expect(connection.serverFetch("/api/rpc/list_tasks")).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(connection.reachability()).toBe("unreachable"));
    expect(connection.signInExpired()).toBe(true);

    answer = down;
    await vi.advanceTimersByTimeAsync(2000);
    expect(connection.signInExpired()).toBe(false);
  });

  it("reloads to the proxy's sign-in once, not again while a reload brought none", async () => {
    const connection = await freshConnection();
    const reload = stubReload();
    serve(down, signIn);

    await expect(connection.serverFetch("/api/rpc/list_tasks")).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(connection.reachability()).toBe("unreachable"));
    expect(reload).toHaveBeenCalledOnce();

    // The reload came back to the app without a sign-in: the same tab, a fresh module.
    const reloaded = await freshConnection();
    await expect(reloaded.serverFetch("/api/rpc/list_tasks")).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(reloaded.reachability()).toBe("unreachable"));
    await vi.advanceTimersByTimeAsync(2000 + 4000);
    expect(reloaded.signInExpired()).toBe(true);
    expect(reload).toHaveBeenCalledOnce();

    // Long after, a sign-in that ran out again reloads again.
    // The probe repeats at most every 30 s.
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("probes at once when asked to try again", async () => {
    const connection = await freshConnection();
    let answer: () => Response = down;
    const fetch = serve(down, () => answer());
    await expect(connection.serverFetch("/api/events")).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(connection.reachability()).toBe("unreachable"));
    const probes = () => fetch.mock.calls.filter(([path]) => path === "/api").length;
    expect(probes()).toBe(1);

    answer = () => new Response(null, { status: 404 });
    connection.retryNow();
    await vi.waitFor(() => expect(connection.reachability()).toBe("reachable"));

    expect(probes()).toBe(2);
  });

  /** Watches a server that does not answer until its retry delay grew to the most, with the next probe 16 s away. */
  async function grownBackoff(answer: () => Response | Promise<Response>) {
    const connection = await freshConnection();
    const probe = { answer: down as () => Response | Promise<Response> };
    const fetch = serve(down, () => probe.answer());
    connection.watchConnection();
    await expect(connection.serverFetch("/api/rpc/list_tasks")).rejects.toThrow(TypeError);
    // Probes at 0, 2, 6, and 14 s all fail.
    await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000);
    expect(connection.reachability()).toBe("unreachable");
    probe.answer = answer;
    const probes = () => fetch.mock.calls.filter(([path]) => path === "/api").length;
    expect(probes()).toBe(4);
    return { connection, probe, probes };
  }

  it("replaces a probe hung on a cut socket when the app returns, without waiting for it or the grown delay", async () => {
    const { connection, probe } = await grownBackoff(() => new Promise<Response>(() => undefined));
    await vi.advanceTimersByTimeAsync(16_000);
    expect(connection.reachability()).toBe("retrying");

    probe.answer = () => new Response(null, { status: 401 });
    resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(connection.reachability()).toBe("reachable");
  });

  it("starts the retry delay over when the app returns", async () => {
    const { connection, probes } = await grownBackoff(down);

    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(probes()).toBe(5);
    expect(connection.reachability()).toBe("unreachable");

    await vi.advanceTimersByTimeAsync(2000);
    expect(probes()).toBe(6);
  });

  it("ignores a replaced probe that fails later: it neither shows an outage nor schedules a retry", async () => {
    let failReplaced!: (error: Error) => void;
    const replaced = new Promise<Response>((_, reject) => (failReplaced = reject));
    let answerLatest!: (response: Response) => void;
    const latest = new Promise<Response>((resolve) => (answerLatest = resolve));
    const { connection, probe, probes } = await grownBackoff(() => replaced);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(connection.reachability()).toBe("retrying");
    const states: string[] = [];
    connection.subscribeReachability(() => states.push(connection.reachability()));

    probe.answer = () => latest;
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(probes()).toBe(6);
    failReplaced(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connection.reachability()).toBe("retrying");
    expect(probes()).toBe(6);

    answerLatest(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.reachability()).toBe("reachable");
    expect(states).toEqual(["reachable"]);
  });

  it("checks a server it counted reachable at once when the app returns", async () => {
    const connection = await freshConnection();
    const fetch = serve(down, down);
    connection.watchConnection();

    resume();
    await vi.advanceTimersByTimeAsync(0);

    // The check found no answer and started the probe, long before the next heartbeat.
    expect(fetch.mock.calls.filter(([path]) => path === "/api")).toHaveLength(2);
    expect(connection.reachability()).toBe("unreachable");
  });

  it("leaves aborted requests out", async () => {
    const connection = await freshConnection();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("aborted", "AbortError");
      }),
    );

    await expect(connection.serverFetch("/api/events")).rejects.toThrow("aborted");

    expect(connection.reachability()).toBe("reachable");
  });
});
