import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionClosed, type ClientSession, type SessionRequest } from "@/lib/relay/session";
import { DIRECT_HEAD_START_MS, followOpenedLinks, hostIn, openedLinkHash, relayedServer } from "@/web/server";

const HOST = "abcdefghijklmnopqrstuvwxya";

type FakeSession = ClientSession & { close: () => void };

/** A session that answers each request with its method and path, until `close` ends it. */
function fakeSession(seen: SessionRequest[]) {
  let closed: SessionClosed | undefined;
  const session = {
    get closed() {
      return closed;
    },
    close: () => {
      closed = new SessionClosed(1000, "");
    },
    fetch: async (request: SessionRequest) => {
      seen.push(request);
      if (closed !== undefined) throw closed;
      return new Response(`${request.method ?? "GET"} ${request.path}`);
    },
  };
  return session as unknown as FakeSession;
}

describe("relayedServer", () => {
  it("sends requests through one session and opens a new one after it closed", async () => {
    const seen: SessionRequest[] = [];
    const sessions: FakeSession[] = [];
    const server = relayedServer("wss://relay.test", HOST, async () => {
      const session = fakeSession(seen);
      sessions.push(session);
      return session;
    });
    expect(await (await server.fetch("/api/rpc/x", { method: "POST", body: "{}" })).text()).toBe("POST /api/rpc/x");
    expect(await (await server.fetch("/api")).text()).toBe("GET /api");
    expect(sessions).toHaveLength(1);
    sessions[0]!.close();
    expect(await (await server.fetch("/api")).text()).toBe("GET /api");
    expect(sessions).toHaveLength(2);
    expect(seen[0]).toMatchObject({ path: "/api/rpc/x", method: "POST", body: "{}" });
  });

  it("rejects with a TypeError while the host cannot be reached, and tries again on the next request", async () => {
    let attempts = 0;
    const server = relayedServer("wss://relay.test", HOST, async () => {
      attempts += 1;
      if (attempts === 1) throw new SessionClosed(4404, "the host is offline");
      return fakeSession([]);
    });
    await expect(server.fetch("/api")).rejects.toBeInstanceOf(TypeError);
    expect((await server.fetch("/api")).ok).toBe(true);
  });

  it("rejects with the signal's reason when the request is aborted while the session opens", async () => {
    const server = relayedServer("wss://relay.test", HOST, () => new Promise<ClientSession>(() => undefined));
    const controller = new AbortController();
    const pending = server.fetch("/api", { signal: controller.signal });
    const reason = new DOMException("timed out", "TimeoutError");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("closes its session when the app goes to the background and opens a new one for the next request", async () => {
    const sessions: FakeSession[] = [];
    let pause = () => {};
    const server = relayedServer(
      "wss://relay.test",
      HOST,
      async () => {
        const session = fakeSession([]);
        sessions.push(session);
        return session;
      },
      (cb) => {
        pause = cb;
        return () => {};
      },
    );
    expect((await server.fetch("/api")).ok).toBe(true);

    pause();
    await vi.waitFor(() => expect(sessions[0]!.closed).toBeDefined());
    expect((await server.fetch("/api")).ok).toBe(true);

    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.closed).toBeUndefined();
  });

  it("drops its session when the app returns and opens a new one for the next request", async () => {
    const sessions: FakeSession[] = [];
    let resume = () => {};
    const server = relayedServer(
      "wss://relay.test",
      HOST,
      async () => {
        const session = fakeSession([]);
        sessions.push(session);
        return session;
      },
      () => () => {},
      (cb) => {
        resume = cb;
        return () => {};
      },
    );
    expect((await server.fetch("/api")).ok).toBe(true);

    resume();
    expect((await server.fetch("/api")).ok).toBe(true);

    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBeDefined();
    expect(sessions[1]!.closed).toBeUndefined();
  });

  it("fails what waits for a session still opening when the app returns, and closes that session once it comes", async () => {
    vi.useFakeTimers();
    try {
      let arrive!: (session: ClientSession) => void;
      const hung = new Promise<ClientSession>((resolve) => (arrive = resolve));
      const sessions: FakeSession[] = [];
      let resume = () => {};
      const server = relayedServer(
        "wss://relay.test",
        HOST,
        async () => {
          const session = fakeSession([]);
          sessions.push(session);
          return sessions.length === 1 ? hung : session;
        },
        () => () => {},
        (cb) => {
          resume = cb;
          return () => {};
        },
      );
      const waiting = server.fetch("/api");

      resume();
      // At once: no timer had to run out.
      await expect(waiting).rejects.toBeInstanceOf(TypeError);
      expect((await server.fetch("/api")).ok).toBe(true);
      expect(sessions).toHaveLength(2);

      arrive(sessions[0]!);
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions[0]!.closed).toBeDefined();
      expect(sessions[1]!.closed).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("direct endpoints", () => {
    const DIRECT = "ws://127.0.0.1:48018";
    const directKey = `relay:${HOST}:toodo-direct`;

    afterEach(() => {
      vi.useRealTimers();
      localStorage.clear();
    });

    it("opens the session at a stored endpoint first and uses it when it opens, ignoring malformed entries", async () => {
      localStorage.setItem(directKey, JSON.stringify([DIRECT, "http://127.0.0.1:1", "ws://127.0.0.1:2/v1", 3]));
      const tried: string[] = [];
      const server = relayedServer("wss://relay.test", HOST, async ({ relay }) => {
        tried.push(relay);
        return fakeSession([]);
      });
      expect((await server.fetch("/api")).ok).toBe(true);
      expect(tried).toEqual([DIRECT]);
    });

    it("ignores stored endpoints that are public addresses or names and keeps loopback and private ones", async () => {
      localStorage.setItem(directKey, JSON.stringify(["ws://203.0.113.5:47618", "ws://example.com:47618"]));
      const ignored: string[] = [];
      const relayOnly = relayedServer("wss://relay.test", HOST, async ({ relay }) => {
        ignored.push(relay);
        return fakeSession([]);
      });
      expect((await relayOnly.fetch("/api")).ok).toBe(true);
      expect(ignored).toEqual(["wss://relay.test"]);

      localStorage.setItem(
        directKey,
        JSON.stringify(["ws://203.0.113.5:47618", "ws://10.0.0.5:47618", "ws://example.com:47618", "ws://127.0.0.1:47618"]),
      );
      const tried: string[] = [];
      const server = relayedServer("wss://relay.test", HOST, async ({ relay }) => {
        tried.push(relay);
        return fakeSession([]);
      });
      expect((await server.fetch("/api")).ok).toBe(true);
      expect(tried).toEqual(["ws://10.0.0.5:47618", "ws://127.0.0.1:47618"]);
    });

    it("dials only wss: and loopback endpoints from a secure page, so no ws: socket to the LAN marks it not secure", async () => {
      localStorage.setItem(
        directKey,
        JSON.stringify(["ws://192.168.1.5:47618", "ws://127.0.0.1:47618", "wss://10.0.0.5:47618", "ws://172.20.0.1:47618"]),
      );
      const tried: string[] = [];
      const connect = async ({ relay }: { relay: string }) => {
        tried.push(relay);
        return fakeSession([]);
      };
      const server = relayedServer("wss://relay.test", HOST, connect, undefined, undefined, true);
      expect((await server.fetch("/api")).ok).toBe(true);
      expect(tried).toEqual(["ws://127.0.0.1:47618", "wss://10.0.0.5:47618"]);
    });

    it("falls back to the relay at once when every direct endpoint fails", async () => {
      vi.useFakeTimers();
      localStorage.setItem(directKey, JSON.stringify([DIRECT]));
      const tried: string[] = [];
      const server = relayedServer("wss://relay.test", HOST, async ({ relay }) => {
        tried.push(relay);
        if (relay === DIRECT) throw new Error("refused");
        return fakeSession([]);
      });
      // No timer runs: the relay starts as soon as the direct attempt failed.
      expect((await server.fetch("/api")).ok).toBe(true);
      expect(tried).toEqual([DIRECT, "wss://relay.test"]);
    });

    it("rejects with the relay's error when every attempt fails", async () => {
      localStorage.setItem(directKey, JSON.stringify([DIRECT]));
      const offline = new SessionClosed(4404, "the host is offline");
      const server = relayedServer("wss://relay.test", HOST, async ({ relay }) => {
        throw relay === DIRECT ? new Error("refused") : offline;
      });
      const error = await server.fetch("/api").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as TypeError).cause).toBe(offline);
    });

    it("starts the relay after the head start while a direct endpoint hangs, and closes the late direct session", async () => {
      vi.useFakeTimers();
      localStorage.setItem(directKey, JSON.stringify([DIRECT]));
      let arrive!: (session: ClientSession) => void;
      const hung = new Promise<ClientSession>((resolve) => (arrive = resolve));
      const tried: string[] = [];
      const relayed = fakeSession([]);
      const server = relayedServer("wss://relay.test", HOST, async ({ relay }) => {
        tried.push(relay);
        return relay === DIRECT ? hung : relayed;
      });
      const pending = server.fetch("/api");

      await vi.advanceTimersByTimeAsync(DIRECT_HEAD_START_MS - 1);
      expect(tried).toEqual([DIRECT]);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).ok).toBe(true);
      expect(tried).toEqual([DIRECT, "wss://relay.test"]);

      const late = fakeSession([]);
      arrive(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.closed).toBeDefined();
      expect(relayed.closed).toBeUndefined();
    });

    it("learns the endpoints from /api/host once signed in, and forgets them when the direct listener is off", async () => {
      localStorage.setItem(`relay:${HOST}:toodo-server-token`, "secret");
      const asked: SessionRequest[] = [];
      const serverAnswering = (direct: unknown) =>
        relayedServer("wss://relay.test", HOST, async () => {
          const session = fakeSession([]);
          const fetch = session.fetch.bind(session);
          return Object.assign(session, {
            fetch: async (request: SessionRequest) => {
              if (request.path !== "/api/host") return fetch(request);
              asked.push(request);
              return Response.json({ supervisor: "running", direct });
            },
          });
        });

      const endpoints = [DIRECT, "ws://192.168.1.5:48018"];
      expect((await serverAnswering({ state: "on", listen: "0.0.0.0:48018", endpoints }).fetch("/api")).ok).toBe(true);
      await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(directKey) ?? "null")).toEqual(endpoints));
      expect(asked[0]!.headers).toEqual({ Authorization: "Bearer secret" });

      expect((await serverAnswering({ state: "off" }).fetch("/api")).ok).toBe(true);
      await vi.waitFor(() => expect(localStorage.getItem(directKey)).toBeNull());
    });
  });

  it("keeps each host's local storage apart", () => {
    expect(relayedServer("wss://relay.test", HOST).key("toodo-server-token")).toBe(`relay:${HOST}:toodo-server-token`);
  });
});

describe("demo mode", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    localStorage.clear();
  });

  it("talks to the demo server, signed in, instead of asking a relay build for its host, until it is left", async () => {
    vi.stubEnv("VITE_TOODO_RELAY", "wss://relay.test");
    localStorage.setItem("toodo-demo", "on");
    vi.resetModules();
    const server = await import("@/web/server");

    expect(server.demoMode).toBe(true);
    expect(server.needsRelayHost).toBe(false);
    expect(server.relayHost).toBeNull();
    expect(server.activeServer.key("toodo-server-token")).toBe("demo:toodo-server-token");
    expect(localStorage.getItem("demo:toodo-server-token")).not.toBeNull();
    expect(await (await server.activeServer.fetch("/api/rpc/app_info", { method: "POST", body: "{}" })).json()).toEqual({
      name: "toodo",
      version: "demo",
    });

    server.leaveDemo();
    expect(localStorage.getItem("toodo-demo")).toBeNull();
    expect(localStorage.getItem("demo:toodo-server-token")).toBeNull();
  });

  it("is off until the demo is entered", async () => {
    vi.stubEnv("VITE_TOODO_RELAY", "wss://relay.test");
    vi.resetModules();
    const server = await import("@/web/server");
    expect(server.demoMode).toBe(false);
    expect(server.needsRelayHost).toBe(true);

    server.enterDemo();
    expect(localStorage.getItem("toodo-demo")).not.toBeNull();
  });
});

describe("hostIn", () => {
  it("reads the host id of a link, alone or after a pairing code", () => {
    expect(hostIn(`#host=${HOST}`)).toBe(HOST);
    expect(hostIn(`#pair=7K2M-9QXD-4TRB&host=${HOST}`)).toBe(HOST);
    expect(hostIn("#pair=7K2M-9QXD-4TRB")).toBeNull();
    expect(hostIn("#host=not-a-host")).toBeNull();
  });
});

describe("openedLinkHash", () => {
  it("takes the hash of a universal link or the custom scheme when it names a host", () => {
    expect(openedLinkHash(`https://app.toodo.dev/#host=${HOST}`)).toBe(`#host=${HOST}`);
    expect(openedLinkHash(`https://dev.toodo.dev/#pair=7K2M-9QXD-4TRB&host=${HOST}`)).toBe(`#pair=7K2M-9QXD-4TRB&host=${HOST}`);
    expect(openedLinkHash(`toodo://open#host=${HOST}&grant=${"a".repeat(64)}`)).toBe(`#host=${HOST}&grant=${"a".repeat(64)}`);
    expect(openedLinkHash("toodo://open#error=machine")).toBe("#error=machine");
    expect(openedLinkHash("toodo://open#error=machine&server=offline")).toBe("#error=machine&server=offline");
    expect(openedLinkHash("toodo://open#error=other")).toBeNull();
    expect(openedLinkHash("https://app.toodo.dev/")).toBeNull();
    expect(openedLinkHash("toodo://open#host=not-a-host")).toBeNull();
    expect(openedLinkHash("not a url")).toBeNull();
  });
});

describe("followOpenedLinks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
    history.replaceState(null, "", "/");
  });

  it("reloads the page with the hash of a link naming a host, once per link", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { pathname: "/", search: "", reload });
    let open: (url: string) => void = () => {};
    followOpenedLinks((cb) => {
      open = cb;
      return () => {};
    });

    open("https://app.toodo.dev/");
    open(`toodo://open#host=${HOST}`);
    expect(new URL(document.URL).hash).toBe(`#host=${HOST}`);
    // The shell hands the launch link again after the reload.
    open(`toodo://open#host=${HOST}`);

    expect(reload).toHaveBeenCalledOnce();
  });
});

