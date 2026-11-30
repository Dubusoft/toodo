import { describe, expect, it } from "vitest";
import { SessionClosed, type ClientSession, type SessionRequest } from "@/lib/relay/session";
import { hostIn, hostOfPage, relayedServer } from "@/web/server";

const HOST = "abcdefghijklmnopqrstuvwxya";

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
  return session as unknown as ClientSession & { close: () => void };
}

describe("relayedServer", () => {
  it("sends requests through one session and opens a new one after it closed", async () => {
    const seen: SessionRequest[] = [];
    const sessions: (ClientSession & { close: () => void })[] = [];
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

  it("keeps each host's local storage apart", () => {
    expect(relayedServer("wss://relay.test", HOST).key("toodo-server-token")).toBe(`relay:${HOST}:toodo-server-token`);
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

describe("hostOfPage", () => {
  const page = (head: string) => new DOMParser().parseFromString(`<html><head>${head}</head></html>`, "text/html");

  it("reads the host id a handle's page names, and nothing else", () => {
    expect(hostOfPage(page(`<meta name="toodo-relay-host" content="${HOST}">`))).toBe(HOST);
    expect(hostOfPage(page(""))).toBeNull();
    expect(hostOfPage(page('<meta name="toodo-relay-host" content="not-a-host">'))).toBeNull();
  });
});
