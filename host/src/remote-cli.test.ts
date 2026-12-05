import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RemoteAccessView } from "../../src/lib/remote-access.ts";
import { WEB_TOKEN_FILE } from "../../server/src/home/data-files.ts";
import { remoteCommand } from "./remote-cli.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BASE = "http://127.0.0.1:47616";
const SERVICE = "https://toodo.dev";
const CONNECTING: RemoteAccessView = { state: "connecting", userCode: "ABCD-EFGH", verificationUrl: `${SERVICE}/connect?code=ABCD-EFGH`, expiresAt: 1_900_000_000, service: SERVICE };
const STARTING: RemoteAccessView = { state: "starting", handle: "alice", service: SERVICE };
const ONLINE: RemoteAccessView = { state: "online", handle: "alice", service: SERVICE, relayHost: "h1" };

/** A data directory with a web token, and a server whose `/api/remote` answers `posted` to a change and then `views`
 * in turn to each read (the last one again once they run out). */
const setup = (posted: RemoteAccessView | Response, views: readonly RemoteAccessView[] = []) => {
  const dataDir = mkdtempSync(join(tmpdir(), "toodo-remote-"));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, WEB_TOKEN_FILE), "web-token\n");
  const requests: { method: string; auth: string | null; body: string | null }[] = [];
  const lines: string[] = [];
  let read = 0;
  const deps = {
    fetch: async (input: string, init?: RequestInit) => {
      expect(input).toBe(`${BASE}/api/remote`);
      const method = init?.method ?? "GET";
      requests.push({ method, auth: new Headers(init?.headers).get("authorization"), body: typeof init?.body === "string" ? init.body : null });
      if (method === "POST") return posted instanceof Response ? posted : Response.json(posted);
      return Response.json(views[Math.min(read++, views.length - 1)]);
    },
    log: (line: string) => { lines.push(line); },
    sleep: async () => undefined,
  };
  return { deps, server: { base: BASE, dataDir }, requests, out: () => lines.join("\n") };
};

describe("toodo remote connect", () => {
  test("--link passes the install command's link code with the connect", async () => {
    const t = setup(ONLINE, [ONLINE]);
    expect(await remoteCommand(t.deps, t.server, ["connect", "--link", "c".repeat(64)])).toBe(0);
    expect(t.requests[0]?.body).toBe(JSON.stringify({ op: "connect", linkCode: "c".repeat(64) }));
    await expect(remoteCommand(t.deps, t.server, ["connect", "--link"])).rejects.toThrow("--link takes the code");
  });

  test("prints the approval link and code once, then waits until the relay is online", async () => {
    const t = setup(CONNECTING, [CONNECTING, CONNECTING, STARTING, ONLINE]);
    expect(await remoteCommand(t.deps, t.server, ["connect"])).toBe(0);
    expect(t.requests[0]).toEqual({ method: "POST", auth: "Bearer web-token", body: JSON.stringify({ op: "connect" }) });
    expect(t.requests.slice(1).map((r) => r.method)).toEqual(["GET", "GET", "GET", "GET"]);
    expect(t.out().match(/ABCD-EFGH \(check/g)?.length).toBe(1);
    expect(t.out()).toContain(`Open:  ${SERVICE}/connect?code=ABCD-EFGH`);
    expect(t.out()).toContain("Remote access is online for alice.");
    expect(t.out()).toContain("https://app.toodo.dev/#host=h1");
  });

  test("exits 1 with the reason when the sign-in fails", async () => {
    const t = setup(CONNECTING, [{ state: "failed", handle: null, error: "the sign-in was denied on the service", service: SERVICE }]);
    expect(await remoteCommand(t.deps, t.server, ["connect"])).toBe(1);
    expect(t.out()).toContain("Remote access failed: the sign-in was denied on the service");
  });

  test("a machine already signed in turns on without an approval", async () => {
    const t = setup(STARTING, [ONLINE]);
    expect(await remoteCommand(t.deps, t.server, ["connect"])).toBe(0);
    expect(t.out()).not.toContain("Approve");
  });
});

describe("toodo remote status and disconnect", () => {
  test("status exits 0 while remote access is on and 3 while it is off", async () => {
    const on = setup(ONLINE, [ONLINE]);
    expect(await remoteCommand(on.deps, on.server, ["status"])).toBe(0);
    const off = setup(ONLINE, [{ state: "stopped", handle: "alice", service: SERVICE }]);
    expect(await remoteCommand(off.deps, off.server, ["status"])).toBe(3);
    expect(off.out()).toContain("signed in as alice");
  });

  test("status prints the app link of the host's channel, and app.toodo.dev for a host that names none", async () => {
    const dev = setup(ONLINE, [{ ...ONLINE, relayApp: "https://dev.toodo.dev" }]);
    expect(await remoteCommand(dev.deps, dev.server, ["status"])).toBe(0);
    expect(dev.out()).toContain("App link: https://dev.toodo.dev/#host=h1 ");
    const old = setup(ONLINE, [ONLINE]);
    expect(await remoteCommand(old.deps, old.server, ["status"])).toBe(0);
    expect(old.out()).toContain("App link: https://app.toodo.dev/#host=h1 ");
  });

  test("disconnect posts the change and prints the new state", async () => {
    const t = setup({ state: "stopped", handle: "alice", service: SERVICE });
    expect(await remoteCommand(t.deps, t.server, ["disconnect"])).toBe(0);
    expect(t.requests).toEqual([{ method: "POST", auth: "Bearer web-token", body: JSON.stringify({ op: "disconnect" }) }]);
    expect(t.out()).toContain("Remote access is off");
  });
});

describe("toodo remote failures", () => {
  test("a server without the host says so", async () => {
    const t = setup(new Response(null, { status: 404 }));
    await expect(remoteCommand(t.deps, t.server, ["connect"])).rejects.toThrow("runs without remote access");
  });

  test("a data directory without a web token names the file", async () => {
    const t = setup(ONLINE);
    rmSync(join(t.server.dataDir, WEB_TOKEN_FILE));
    await expect(remoteCommand(t.deps, t.server, ["status"])).rejects.toThrow(`no web token at ${join(t.server.dataDir, WEB_TOKEN_FILE)}`);
  });

  test("a server that does not answer is named with its address", async () => {
    const t = setup(ONLINE);
    const deps = { ...t.deps, fetch: async () => { throw new TypeError("Unable to connect"); } };
    await expect(remoteCommand(deps, t.server, ["status"])).rejects.toThrow(`the server does not answer on ${BASE}`);
  });

  test("an unknown subcommand is refused", async () => {
    const t = setup(ONLINE);
    await expect(remoteCommand(t.deps, t.server, ["on"])).rejects.toThrow('unknown remote command "on"');
  });
});
