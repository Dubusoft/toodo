import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { admitLaunch, type PlacedLaunch } from "../src/launch-service.ts";
import type { ToodoPlace } from "../src/messenger/toodo-chat.ts";
import { sandboxNoticeText } from "../src/owner-post.ts";
import { postSandboxNotice, postSkippedNotices } from "../src/sandbox-notice.ts";
import type { Ran } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, taskInput, withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const T0 = Date.parse("2026-01-01T12:00:00.000Z");

/** The fixed body the owner reads: one of two sandbox facts in the owner's language, never the lead's event line. */
const refused = (deps: { config: { ownerLanguage?: string } }) => sandboxNoticeText("refused", deps.config.ownerLanguage);
const unsandboxed = (deps: { config: { ownerLanguage?: string } }) => sandboxNoticeText("unsandboxed", deps.config.ownerLanguage);

/**
 * deps whose threadReply hook answers `hook` and records its argv, and a Toodo chat that records each post with its place
 * (task threads are thread 70 + task id) or throws (`chatFails`).
 */
const setup = (hook: Ran | undefined, chatFails = false) => {
  const hooked: string[][] = [];
  const posts: { place: string; body: string }[] = [];
  const base = depsFor(newWorld(), fakeClock(T0), state.dir, { hooks: hook ? { threadReply: ["reply", "{thread}", "{text}"] } : {} });
  const deps = { ...base, run: async (argv: readonly string[]): Promise<Ran> => { hooked.push([...argv]); return hook ?? { code: 1, out: "", err: "no hook" }; } };
  const chat = {
    taskThread: async (task: number): Promise<ToodoPlace> => ({ kind: "thread", id: 70 + task }),
    reply: async (place: ToodoPlace, body: string) => {
      if (chatFails) throw new Error("toodo-server 500");
      posts.push({ place: `${place.kind}/${place.id}`, body });
      return { id: 1, place, author: "agent" as const, body, attachments: [] };
    },
  };
  return { deps, chat, hooked, posts };
};

test("a lane with a Toodo task gets the fixed notice in its task thread, even with a thread and a hook", async () => {
  const s = setup({ code: 0, out: "", err: "" });
  expect(await postSandboxNotice(s.deps, { key: "k1", thread: "none", task: 5, title: "t" }, "SANDBOX_SKIPPED k1: machine m2 is opted in", s.chat)).toEqual([]);
  expect(await postSandboxNotice(s.deps, { key: "k2", thread: "discord:1/2", task: 6 }, "SANDBOX_MISSING k2: x", s.chat)).toEqual([]);
  expect(s.posts).toEqual([
    { place: "thread/75", body: unsandboxed(s.deps) },
    { place: "thread/76", body: refused(s.deps) },
  ]);
  expect(unsandboxed(s.deps)).not.toBe(refused(s.deps));
  expect(s.posts.some((p) => p.body.includes("SANDBOX_") || p.body.includes("[sandbox]"))).toBe(false);
  expect(s.hooked).toEqual([]);
});

test("a lane without a task but with a thread gets the notice there through hooks.threadReply", async () => {
  const s = setup({ code: 0, out: "", err: "" });
  expect(await postSandboxNotice(s.deps, { key: "k1", thread: "toodo:thread/7" }, "SANDBOX_SKIPPED k1: machine m2 is opted in", s.chat)).toEqual([]);
  expect(s.hooked).toEqual([["reply", "toodo:thread/7", unsandboxed(s.deps)]]);
  expect(s.posts).toEqual([]);
});

test("no task or thread, or failed posts there, go to the Toodo chat's default room; a failed post there is a SANDBOX_NOTICE_ERROR line, never a throw", async () => {
  const none = setup({ code: 0, out: "", err: "" });
  expect(await postSandboxNotice(none.deps, { key: "k1", thread: "none" }, "SANDBOX_MISSING k1: x", none.chat)).toEqual([]);
  expect(none.hooked).toEqual([]);
  expect(none.posts).toEqual([{ place: "channel/1", body: refused(none.deps) }]);
  const failed = setup({ code: 1, out: "", err: "thread gone" });
  expect(await postSandboxNotice(failed.deps, { key: "k1", thread: "discord:1/2" }, "x", failed.chat)).toEqual(["SANDBOX_NOTICE_FALLBACK k1 posted to the Toodo chat's default room (thread post failed: thread gone)"]);
  expect(failed.posts).toEqual([{ place: "channel/1", body: refused(failed.deps) }]);
  const down = setup(undefined, true);
  expect(await postSandboxNotice(down.deps, { key: "k1", task: 5 }, "x", down.chat))
    .toEqual(["SANDBOX_NOTICE_ERROR k1 (task #5 thread post failed: toodo-server 500; Toodo chat post failed: toodo-server 500): x"]);
});

test("postSkippedNotices posts only a launch's SANDBOX_SKIPPED notes", async () => {
  const s = setup({ code: 0, out: "", err: "" });
  expect(await postSkippedNotices(s.deps, { key: "k1", thread: "toodo:thread/7" }, ["LANE_WORKSPACE_REGISTERED w1", "SANDBOX_SKIPPED k1: relaunch of a lane recorded without a sandbox"])).toEqual([]);
  expect(s.hooked).toEqual([["reply", "toodo:thread/7", unsandboxed(s.deps)]]);
});

test("an autopilot launch (a task, no thread) on an unsandboxed machine posts SANDBOX_SKIPPED in the task's thread, not the default room", async () => {
  const replies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const rpc = await req.json() as { id: unknown; params: { name: string; arguments: Record<string, unknown> } };
      const { name, arguments: a } = rpc.params;
      const ok = (value: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
      if (name === "list_threads") return ok([{ id: 7, taskId: a.task_id, status: "open" }]);
      if (name === "reply_in_chat") {
        replies.push(a);
        return ok({ id: 88, channelId: 1, threadId: a.thread_id ?? null, author: "agent", body: a.body, attachments: [] });
      }
      return ok({ id: a.id ?? 951, status: "in_progress", refs: [] });
    },
  });
  try {
    writeFileSync(join(state.dir, "mcp-token"), "mcp-1\n");
    const world = newWorld();
    world.inspection = { git: undefined };
    world.startResult = { pane: "w:p3", tab: "w:t7", startup: { verdict: "ok", detail: "ready" } };
    const base = depsFor(world, fakeClock(T0), state.dir, { runners: { m2: { allowUnsandboxed: true } } });
    const deps = { ...base, tunables: { ...base.tunables, toodoWriter: { url: `http://127.0.0.1:${server.port}`, tokenFile: join(state.dir, "mcp-token") } } };
    // The input autopilot-executor.ts builds: the task, and no thread.
    const input = taskInput({ key: "ap-951-1", title: "t", done: "closed acme/app#3", task: 951, thread: "none", machine: "m2", cwd: "/home/u/app" });
    const placed = { target: "m2", machine: "m2", cwd: "/home/u/app", lines: [], plan: { check: { machine: "m2", verdict: { ok: true, reasons: [] }, summary: "" } } } as unknown as PlacedLaunch;
    const out = await admitLaunch(deps, input, placed, () => {});
    expect(out.kind === "launched" && out.notes).toContain("SANDBOX_SKIPPED ap-951-1: machine m2 is opted in with runners.m2.allowUnsandboxed; this lane runs WITHOUT a sandbox");
    expect(out.kind === "launched" && out.notices).toEqual([]);
    expect(replies).toEqual([{ thread_id: 7, body: unsandboxed(deps), handles: [] }]);
  } finally { server.stop(true); }
});
