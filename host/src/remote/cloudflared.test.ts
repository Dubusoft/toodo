import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOUDFLARED_VERSION,
  type ConnectorChild,
  type ConnectorEvent,
  ConnectorSupervisor,
  ensureCloudflared,
  sha256Hex,
} from "./cloudflared.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "cloudflared-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const serving = (bytes: Uint8Array) => {
  const urls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(bytes);
  }) as typeof fetch;
  return { urls, fetcher };
};

describe("ensureCloudflared", () => {
  test("refuses a download whose SHA-256 is not the pinned one and keeps nothing of it", async () => {
    const { fetcher } = serving(new TextEncoder().encode("not cloudflared"));
    await expect(ensureCloudflared(dir, { platform: "linux-x64", fetch: fetcher })).rejects.toThrow(/refusing to run it/);
    expect(await readdir(dir)).toEqual([]);
  });

  test("installs a download that matches the pinned SHA-256 as an executable, once", async () => {
    const bytes = new TextEncoder().encode("#!/bin/sh\n");
    const options = { platform: "linux-x64", assets: { "linux-x64": { name: "cloudflared-linux-amd64", sha256: sha256Hex(bytes) } } };
    const { urls, fetcher } = serving(bytes);
    const path = await ensureCloudflared(dir, { ...options, fetch: fetcher });
    expect(path).toBe(join(dir, `cloudflared-${CLOUDFLARED_VERSION}`));
    expect((await stat(path)).mode & 0o111).not.toBe(0);
    expect(urls).toEqual([`https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`]);
    await ensureCloudflared(dir, { ...options, fetch: fetcher });
    expect(urls).toHaveLength(1);
  });

  test("names the platforms it supports for one it does not", async () => {
    await expect(ensureCloudflared(dir, { platform: "plan9-mips" })).rejects.toThrow(/no cloudflared build for plan9-mips/);
  });
});

/** A connector process under test control: lines it logs, and an exit it can be told to make. */
function fakeChild() {
  let exit: (code: number) => void = () => {};
  let push: (line: string) => void = () => {};
  let end: () => void = () => {};
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const lines = (async function* () {
    while (!done || queue.length > 0) {
      if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      while (queue.length > 0) yield queue.shift()!;
    }
  })();
  push = (line) => { queue.push(line); wake?.(); };
  end = () => { done = true; wake?.(); };
  const exited = new Promise<number>((resolve) => { exit = (code) => { end(); resolve(code); }; });
  let killed = false;
  const child: ConnectorChild = { exited, lines, kill: () => { killed = true; exit(0); } };
  return { child, log: push, exit, killed: () => killed };
}

describe("ConnectorSupervisor", () => {
  test("reports online on cloudflared's registration line, restarts after an exit, and stops for good", async () => {
    const children: ReturnType<typeof fakeChild>[] = [];
    const events: ConnectorEvent[] = [];
    let notify: (() => void) | null = null;
    const next = () => new Promise<void>((resolve) => { notify = resolve; });
    const supervisor = new ConnectorSupervisor("/bin/cloudflared", "token", (event) => { events.push(event); notify?.(); }, (binary, token) => {
      expect([binary, token]).toEqual(["/bin/cloudflared", "token"]);
      const fake = fakeChild();
      children.push(fake);
      return fake.child;
    });

    supervisor.start();
    let event = next();
    children[0]!.log("INF Registered tunnel connection connIndex=0");
    await event;
    expect(events).toEqual([{ kind: "online" }]);

    event = next();
    children[0]!.log("ERR lost the edge");
    children[0]!.exit(1);
    await event;
    expect(events[1]).toEqual({ kind: "exited", code: 1, retryInMs: 1_000, lastLine: "ERR lost the edge" });

    await supervisor.stop();
    expect(children).toHaveLength(1);
  });
});
