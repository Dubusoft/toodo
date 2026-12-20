import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AutopilotConfig, DEFAULT_AUTOPILOT, type HostSummary, ledgerRows, type QuotaSummary, taskFingerprint, type ToodoTask } from "../src/autopilot.ts";
import {
  type AutopilotDeps, autopilotMain, EXECUTE_ACTION, holdAutopilot, type HostTask, type JudgeDeps, judgeCandidates, liveJudgeDeps, quotaSummary,
  releaseAutopilotHold, type TaskHosts,
} from "../src/autopilot-cli.ts";
import { defaultConfig } from "../src/config.ts";
import type { HostSample } from "../src/host-guard.ts";
import type { LaneOps } from "../src/lane-ops.ts";
import type { MachineObservation } from "../src/runner/protocol.ts";
import { quotaProvidersFor, type QuotaResult, readUsage } from "../src/claude-quota.ts";
import { SqliteOperations, plan } from "../src/operations.ts";
import { acquireStateLock, StateLockError } from "../src/state-lock.ts";
import { ToodoClient, type ToodoFetch, ToodoUnreadable } from "../src/toodo-client.ts";
import { storePath } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const WS = 7;

let dir: string;
let store: SqliteOperations;
let tokenFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dori-autopilot-cli-"));
  store = new SqliteOperations(storePath(dir));
  tokenFile = join(dir, "web-token");
  writeFileSync(tokenFile, "tok-1\n");
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const task = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: WS, title: `task ${id}`, description: `do ${id}`, status: "planned", resolution: null, dependsOn: [],
  refs: ["owner:discord:c/m"], criteria: [{ text: "tests pass", kind: "manual" }], wait: null, autopilot: true, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});

/** toodo-server's JSON for a task: extra fields, criteria with a null target. */
const wire = (t: ToodoTask) => ({
  ...t, taskType: "feature", labels: [], notes: [], timeline: [], autopilotAt: t.autopilot ? 1_700_000_000 : null,
  criteria: t.criteria.map((c, i) => ({ id: i + 1, text: c.text, kind: c.kind, target: c.target ?? null, state: "unchecked" })),
});

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// toodo client

test("list_tasks posts the ids with the bearer token and returns the predicate's task fields", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: ToodoFetch = async (url, init) => { calls.push({ url, init }); return json(200, [wire(task(12, { dependsOn: [3], dueDate: "2026-02-01" }))]); };
  const client = new ToodoClient({ url: "http://toodo.test/", tokenFile }, { fetch });
  expect(await client.tasksByIds([12, 12, 3])).toEqual([task(12, { dependsOn: [3], dueDate: "2026-02-01" })]);
  expect(calls.map((c) => [c.url, c.init.method, (c.init.headers as Record<string, string>).authorization, c.init.body])).toEqual([
    ["http://toodo.test/api/rpc/list_tasks", "POST", "Bearer tok-1", JSON.stringify({ filter: { ids: [12, 3] } })],
  ]);
});

/** toodo-server's chat over a fake fetch: `messages` by id, `threads` as pages newest first; counts each command's args. */
const chatFetch = (messages: Record<number, { channelId: number; threadId: number | null; author: string }>, threads: Record<number, { author: string; id: number }[][]>, tasks: readonly ToodoTask[] = []) => {
  const calls: string[] = [];
  const notFound = (code: string) => json(404, { kind: "notFound", code, message: "not found" });
  const fetch: ToodoFetch = async (url, init) => {
    const command = url.split("/").pop()!;
    const args = JSON.parse(init.body as string) as { id?: number; place?: { thread: number }; before?: number };
    calls.push(`${command} ${JSON.stringify(args)}`);
    if (command === "list_tasks") return json(200, tasks.map(wire));
    if (command === "get_chat_message") {
      const m = messages[args.id!];
      return m ? json(200, { id: args.id, ...m, body: "go", at: 1 }) : notFound("chatMessageNotFound");
    }
    if (command === "list_chat") {
      const pages = threads[args.place!.thread];
      if (!pages) return notFound("chatThreadNotFound");
      const index = args.before === undefined ? 0 : pages.findIndex((p) => p.some((m) => m.id < args.before!));
      const page = pages[index]!;
      return json(200, { messages: page.map((m) => ({ ...m, channelId: 1, threadId: args.place!.thread })), hasEarlier: index < pages.length - 1 });
    }
    return notFound("unknownCommand");
  };
  return { fetch, calls };
};

test("ownerRefFailures checks each checkable owner ref once per message or thread and says why each failing one fails", async () => {
  const chat = chatFetch(
    { 42: { channelId: 1, threadId: null, author: "user" }, 7: { channelId: 1, threadId: 5, author: "agent" } },
    { 5: [[{ id: 30, author: "agent" }], [{ id: 20, author: "user" }]], 6: [[{ id: 31, author: "agent" }]] },
  );
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: chat.fetch });
  const refs = [
    "owner:toodo:channel/1/42", "owner:toodo/42", "owner:toodo:channel/2/42", "owner:toodo:thread/5/7", "owner:toodo:99",
    "owner:toodo:thread/5", "owner:toodo:thread/6", "owner:toodo:thread/8", "owner:toodo", "owner:discord:1/2", "repo:a/b",
  ];
  expect(Object.fromEntries(await client.ownerRefFailures(refs))).toEqual({
    "owner:toodo:channel/2/42": "message 42 is not in channel 2",
    "owner:toodo:thread/5/7": "message 7 is from the agent, not the owner",
    "owner:toodo:99": "message 99 does not exist",
    "owner:toodo:thread/6": "thread 6 has no owner message",
    "owner:toodo:thread/8": "thread 8 does not exist",
    "owner:toodo": "not a Toodo chat message ref",
  });
  expect(chat.calls.sort()).toEqual([
    'get_chat_message {"id":42}', 'get_chat_message {"id":7}', 'get_chat_message {"id":99}',
    'list_chat {"place":{"thread":5},"before":30}', 'list_chat {"place":{"thread":5}}', 'list_chat {"place":{"thread":6}}', 'list_chat {"place":{"thread":8}}',
  ].sort());
  chat.calls.length = 0;
  expect((await client.ownerRefFailures(["owner:discord:1/2", "repo:a/b"])).size).toBe(0);
  expect(chat.calls).toEqual([]);
  const old = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(404, { kind: "notFound", code: "unknownCommand", message: "unknown command" }) });
  await expect(old.ownerRefFailures(["owner:toodo/42"])).rejects.toThrow("toodo-server does not know get_chat_message; update it with `toodo update`");
});

test("judgeCandidates refuses a marked task whose owner refs name no owner message and reports each ref's why", async () => {
  const tasks = [task(12, { refs: ["owner:toodo:channel/1/99"] }), task(13, { refs: ["owner:toodo:channel/1/99", "owner:toodo:channel/1/42"] }), task(14)];
  const chat = chatFetch({ 42: { channelId: 1, threadId: null, author: "user" } }, {}, tasks);
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: chat.fetch });
  const report = await judgeCandidates({
    config: DEFAULT_AUTOPILOT, store, pauseFile: join(dir, "autopilot-pause.json"), now: () => T0, toodo: () => client,
    openLanes: async () => new Set(), laneTasks: async () => new Map(), blockingDecisionTasks: () => new Set<number>(),
    quota: async () => ({ readable: true, accounts: [{ name: "default", maxUsedPct: 10 }] }),
    hosts: async () => ({ defaultMachine: "local", machines: new Map([["local", { ok: true }]]), targets: new Map() }),
  });
  expect(report.verdicts.map((v) => [v.taskId, v.verdict, v.reasons])).toEqual([[12, "REFUSE", ["owner-ref-unverified"]], [13, "LAUNCH", []], [14, "LAUNCH", []]]);
  expect(report.contracts).toEqual([{ taskId: 12, findings: ["owner-ref-unverified: owner:toodo:channel/1/99 (message 99 does not exist)"] }]);
  expect(chat.calls.filter((c) => c.startsWith("get_chat_message")).sort()).toEqual(['get_chat_message {"id":42}', 'get_chat_message {"id":99}']);
});

test("a task's latest pause comes from its milestones and its latest wait from the wait notes toodo records", async () => {
  const body = {
    ...wire(task(12)), milestones: { startedAt: 100, pausedAt: 300, pauseCount: 1 },
    notes: [
      { kind: "progress", body: "Waiting until 2026-11-26T00:00:00Z: stage 1 first", at: 50 },
      { kind: "progress", body: "Wait changed: waiting until 2026-11-27T00:00:00Z", at: 400 },
      { kind: "decision", body: "Waiting until the owner answers", at: 500 },
      { kind: "progress", body: "Wait ended early: owner said go", at: 600 },
    ],
  };
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, [body]) });
  expect(await client.tasksByIds([12])).toEqual([task(12, { pausedAt: 300, waitSetAt: 400, notes: body.notes.map(({ kind, body: text }) => ({ kind, body: text })) })]);
  const bad = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, [{ ...body, milestones: { pausedAt: "soon" } }]) });
  await expect(bad.tasksByIds([12])).rejects.toThrow("unreadable milestones.pausedAt (#12)");
});

test("flaggedTasks reads every planned task of every workspace and keeps the marked ones; an old server reads unmarked", async () => {
  const bodies: unknown[] = [];
  const old = { ...wire(task(14)) } as Record<string, unknown>;
  delete old.autopilot;
  delete old.dueDate;
  const fetch: ToodoFetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body as string));
    return json(200, [wire(task(12)), wire(task(13, { autopilot: false, workspaceId: 9 })), old, wire(task(15, { workspaceId: 9 }))]);
  };
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch });
  expect((await client.flaggedTasks()).map((t) => [t.id, t.workspaceId])).toEqual([[12, WS], [15, 9]]);
  expect(bodies).toEqual([{ filter: { statuses: ["planned"] } }]);
});

test("a non-boolean autopilot or a non-string dueDate is ToodoUnreadable", async () => {
  for (const bad of [{ autopilot: "yes" }, { dueDate: 20260201 }]) {
    const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, [{ ...wire(task(12)), ...bad }]) });
    expect(await client.flaggedTasks().catch((e: unknown) => e)).toBeInstanceOf(ToodoUnreadable);
  }
});

test("a task list skips and logs an unmarked task it cannot read; a marked or unmarkable one still fails closed", async () => {
  const broken = [
    { ...wire(task(13, { autopilot: false, workspaceId: 9 })), status: "archived" },
    { ...wire(task(14)), id: "x", autopilot: undefined, criteria: "none" },
  ];
  const lines: string[] = [];
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, [wire(task(12)), ...broken, wire(task(15))]), log: (l) => lines.push(l) });
  expect((await client.flaggedTasks()).map((t) => t.id)).toEqual([12, 15]);
  expect((await client.tasksByIds([12, 13, 15])).map((t) => t.id)).toEqual([12, 15]);
  expect(lines.slice(0, 2)).toEqual([
    'TOODO_TASK_SKIPPED #13 not marked for autopilot: toodo-server returned a task with status "archived" (#13)',
    "TOODO_TASK_SKIPPED (no id) not marked for autopilot: toodo-server returned a task with no id",
  ]);
  for (const bad of [{ ...wire(task(16)), status: "archived" }, "not a task"]) {
    const strict = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, [wire(task(12)), bad]), log: (l) => lines.push(l) });
    expect(await strict.flaggedTasks().catch((e: unknown) => e)).toBeInstanceOf(ToodoUnreadable);
  }
  expect(lines).toHaveLength(4);
});

test("get_task returns undefined on 404", async () => {
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(404, { error: "not found" }) });
  expect(await client.task(99)).toBeUndefined();
});

test("401, a network error and a missing token file are all ToodoUnreadable", async () => {
  const refused = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(401, { error: "unauthorized" }) });
  const e401 = await refused.tasksByIds([1]).catch((e: unknown) => e);
  expect(e401).toBeInstanceOf(ToodoUnreadable);
  expect((e401 as ToodoUnreadable).status).toBe(401);
  const down = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => { throw new TypeError("connect ECONNREFUSED"); }, sleep: async () => {} });
  expect(await down.tasksByIds([1]).catch((e: unknown) => e)).toBeInstanceOf(ToodoUnreadable);
  const noToken = new ToodoClient({ url: "http://toodo.test", tokenFile: join(dir, "absent") }, { fetch: async () => json(200, []) });
  expect(await noToken.tasksByIds([1]).catch((e: unknown) => e)).toBeInstanceOf(ToodoUnreadable);
});

test("one 5xx, 429 or timeout is read again after a pause; a second one or any 4xx is ToodoUnreadable", async () => {
  const timeout = async (): Promise<Response> => { throw new DOMException("The operation timed out.", "TimeoutError"); };
  const client = (replies: (() => Promise<Response>)[]) => {
    const sent: number[] = [];
    const sleeps: number[] = [];
    const fetch: ToodoFetch = async () => { sent.push(sent.length + 1); return replies[sent.length - 1]!(); };
    return { sent, sleeps, client: new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch, sleep: async (ms) => { sleeps.push(ms); } }) };
  };
  const ok = async () => json(200, [wire(task(12))]);
  for (const first of [async () => json(503, {}), async () => json(429, {}), timeout]) {
    const c = client([first, ok]);
    expect(await c.client.tasksByIds([12])).toEqual([task(12)]);
    expect([c.sent.length, c.sleeps]).toEqual([2, [500]]);
  }
  const twice = client([async () => json(502, {}), timeout]);
  const e = await twice.client.tasksByIds([12]).catch((err: unknown) => err);
  expect(e).toBeInstanceOf(ToodoUnreadable);
  expect((e as Error).message).toContain("tried 2 times");
  expect(twice.sent.length).toBe(2);
  for (const status of [400, 401, 403]) {
    const c = client([async () => json(status, {}), ok]);
    expect(((await c.client.tasksByIds([12]).catch((err: unknown) => err)) as ToodoUnreadable).status).toBe(status);
    expect(c.sent.length).toBe(1);
  }
  const missing = client([async () => json(404, {}), ok]);
  expect(await missing.client.task(12)).toBeUndefined();
  expect(missing.sent.length).toBe(1);
});

// candidates end to end

type Run = { code: number; out: string[]; err: string[] };

/** `tasks` is toodo's whole task set; flaggedTasks returns its marked planned ones, as the real client does. */
const harness = (
  tasks: readonly ToodoTask[] | "unreadable", host: HostSummary = { ok: true }, now = T0 + 60_000, openLanes: ReadonlySet<string> = new Set(),
  quota: QuotaSummary = { readable: true, accounts: [{ name: "default", maxUsedPct: 10 }] },
  machines?: (tasks: readonly HostTask[]) => TaskHosts, config: AutopilotConfig = DEFAULT_AUTOPILOT,
  lock: () => Promise<() => void> = () => acquireStateLock(join(dir, "autopilot-launch.lock.sqlite")),
) => {
  const reads: (number[] | "flagged")[] = [];
  const probes = { quota: 0, host: 0 };
  const unreadable = () => { throw new ToodoUnreadable("toodo-server list_tasks answered HTTP 401"); };
  const deps = (out: string[], err: string[]): AutopilotDeps => ({
    config, store, pauseFile: join(dir, "autopilot-pause.json"),
    toodo: () => ({
      flaggedTasks: async () => {
        reads.push("flagged");
        return tasks === "unreadable" ? unreadable() : tasks.filter((t) => t.autopilot && t.status === "planned");
      },
      tasksByIds: async (ids) => {
        reads.push([...ids]);
        return tasks === "unreadable" ? unreadable() : tasks.filter((t) => ids.includes(t.id));
      },
      ownerRefFailures: async () => new Map(),
    }),
    openLanes: async () => openLanes,
    laneTasks: async () => new Map(),
    blockingDecisionTasks: () => new Set<number>(),
    quota: async () => { probes.quota++; return quota; },
    hosts: async (asked) => { probes.host++; return machines ? machines(asked) : { defaultMachine: "local", machines: new Map([["local", host]]), targets: new Map() }; },
    lock,
    now: () => now, out: (l) => { out.push(l); }, err: (l) => { err.push(l); },
  });
  const run = async (...args: string[]): Promise<Run> => {
    const out: string[] = [];
    const err: string[] = [];
    return { code: await autopilotMain(args, deps(out, err)), out, err };
  };
  return { run, reads, probes };
};

test("no marked task prints AUTOPILOT_NO_CANDIDATES and probes neither quota nor host", async () => {
  const h = harness([task(12, { autopilot: false })]);
  expect(await h.run("candidates")).toEqual({ code: 0, out: ["AUTOPILOT_NO_CANDIDATES"], err: [] });
  expect(h.reads).toEqual(["flagged"]);
  expect(h.probes).toEqual({ quota: 0, host: 0 });
});

test("an expired Claude account is skipped and named; the readable one decides, and none readable still holds", async () => {
  const expired: QuotaResult = { kind: "unavailable", provider: "claude-sdk-oauth", account: "default", reason: "token-expired" };
  const readable: QuotaResult = { kind: "success", provider: "claude-sdk-oauth", account: "account-2", windows: [{ label: "Weekly", remainingPercent: 45 }] };
  const failed: QuotaResult = { kind: "failure", provider: "claude-sdk-oauth", account: "account-2", reason: { type: "http-error", status: 429 } };
  const summaryOf = async (...results: QuotaResult[]) => {
    const read = await readUsage(async () => ({ results, text: "" }), T0, AbortSignal.timeout(5_000));
    return quotaSummary(read.usage, read.skipped);
  };

  const one = await summaryOf({ kind: "unavailable", provider: "anthropic", reason: "oauth-not-configured" }, expired, readable);
  expect(one).toEqual({ readable: true, accounts: [{ name: "account-2", maxUsedPct: 55 }], skipped: ["default (token-expired)"] });
  const launch = await harness([task(12)], { ok: true }, T0 + 60_000, new Set(), one).run("candidates");
  expect(launch.out).toEqual(["AUTOPILOT slots=unlimited candidates=1 quota-skipped: default (token-expired)", "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch"]);

  const none = await summaryOf(expired, failed);
  expect(none).toEqual({ readable: false, skipped: ["default (token-expired)", "account-2 (http-error 429)"] });
  const hold = await harness([task(12)], { ok: true }, T0 + 60_000, new Set(), none).run("candidates", "--json");
  expect(JSON.parse(hold.out.join("\n"))).toEqual({
    paused: false, slots: null, candidates: [{ taskId: 12, verdict: "HOLD", reasons: ["quota-unreadable"] }],
    quotaSkipped: ["default (token-expired)", "account-2 (http-error 429)"],
  });
});

test("a spent account does not hold while another of the default model's provider has room; the header names both", async () => {
  const claude = (account: string, fiveHour: number | undefined, weekly: number): QuotaResult => ({
    kind: "success", provider: "claude-sdk-oauth", account,
    windows: [...(fiveHour === undefined ? [] : [{ label: "Five-hour", remainingPercent: 100 - fiveHour }]), { label: "Weekly", remainingPercent: 100 - weekly }],
  });
  const codex: QuotaResult = { kind: "success", provider: "openai-codex", account: "codex", windows: [{ label: "5h", remainingPercent: 90 }] };
  const summaryOf = async (...results: QuotaResult[]) => {
    const read = await readUsage(async () => ({ results, text: "" }), T0, AbortSignal.timeout(5_000), quotaProvidersFor("anthropic-subscription/claude-opus-5-5"));
    return quotaSummary(read.usage, read.skipped);
  };

  // The weekly-only account-2 has room; another provider's account never counts.
  const room = await summaryOf(claude("default", 20, 100), claude("account-2", undefined, 40), codex);
  expect(room).toEqual({ readable: true, accounts: [{ name: "default", maxUsedPct: 100 }, { name: "account-2", maxUsedPct: 40 }] });
  const launch = await harness([task(12)], { ok: true }, T0 + 60_000, new Set(), room).run("candidates");
  expect(launch.out).toEqual([
    "AUTOPILOT slots=unlimited candidates=1 quota-over: default (100%) quota-room: account-2 (40%)", "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch",
  ]);

  // A spent 5h window spends the account even with weekly room.
  const spent = await summaryOf(claude("default", 30, 100), claude("account-2", 100, 40), codex);
  const hold = await harness([task(12)], { ok: true }, T0 + 60_000, new Set(), spent).run("candidates", "--json");
  expect(JSON.parse(hold.out.join("\n"))).toEqual({
    paused: false, slots: null, candidates: [{ taskId: 12, verdict: "HOLD", reasons: ["quota-over-threshold"] }],
    quotaOver: ["default (100%)", "account-2 (100%)"], quotaRoom: [],
  });

  expect(await summaryOf(codex)).toEqual({ readable: false });
});

test("toodo unreadable prints AUTOPILOT_TOODO_UNREADABLE and exits 1", async () => {
  const r = await harness("unreadable").run("candidates");
  expect([r.code, r.out]).toEqual([1, []]);
  expect(r.err[0]).toStartWith("AUTOPILOT_TOODO_UNREADABLE ");
});

test("marked tasks of every workspace are judged; their prerequisites are read in one more call", async () => {
  const dep = task(3, { status: "done", resolution: "merged", autopilot: false });
  const h = harness([task(12, { dependsOn: [3] }), task(20, { workspaceId: 99, criteria: [] }), dep, task(30, { autopilot: false })]);
  const r = await h.run("candidates");
  expect(r.out).toEqual([
    "AUTOPILOT slots=unlimited candidates=2",
    "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch",
    "AUTOPILOT_CANDIDATE #20 REFUSE criteria-missing",
  ]);
  expect(h.reads).toEqual(["flagged", [3]]);
  const j = await h.run("candidates", "--json");
  expect(JSON.parse(j.out.join("\n"))).toEqual({
    paused: false, slots: null,
    candidates: [{ taskId: 12, verdict: "LAUNCH", reasons: [] }, { taskId: 20, verdict: "REFUSE", reasons: ["criteria-missing"] }],
  });
});

test("--tasks adds unmarked or missing tasks, which refuse with their reasons", async () => {
  const r = await harness([task(12), task(30, { autopilot: false, refs: [] })]).run("candidates", "--tasks", "30,31");
  expect(r.out.slice(1)).toEqual([
    "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch",
    "AUTOPILOT_CANDIDATE #30 REFUSE not-flagged, owner-ref-missing",
    "AUTOPILOT_CANDIDATE #31 REFUSE task-missing",
  ]);
});

test("the host's free slots cap LAUNCH; a held host gives slots=0 and holds every task", async () => {
  const tasks = [task(12), task(13), task(14, { dueDate: "2026-01-10" })];
  const one = await harness(tasks, { ok: true, slots: 1 }).run("candidates");
  expect(one.out).toEqual([
    "AUTOPILOT slots=1 candidates=3",
    "AUTOPILOT_CANDIDATE #12 HOLD no-slot",
    "AUTOPILOT_CANDIDATE #13 HOLD no-slot",
    "AUTOPILOT_CANDIDATE #14 LAUNCH would-launch",
  ]);
  const held = await harness(tasks, { ok: false, reason: "panes 20 >= 20", slots: 0 }).run("candidates");
  expect(held.out[0]).toBe("AUTOPILOT slots=0 candidates=3");
  expect(held.out.slice(1).every((l) => l.endsWith("HOLD host-hold"))).toBe(true);
});

test("candidates subtract another task's pending reservation from host slots", async () => {
  store.put({
    id: "toodo:99/autopilot-launch/1", lane: "toodo:99", action: "autopilot-launch", target: "1", state: "planned",
    detail: "planned", data: JSON.stringify({ laneKey: "ap-99-1" }), attempts: 1, at: T0, updatedAt: T0,
  });
  const r = await harness([task(12), task(13)], { ok: true, slots: 2 }).run("candidates");
  expect(r.out[0]).toBe("AUTOPILOT slots=1 candidates=2");
  expect(r.out.slice(1).filter((line) => line.includes(" LAUNCH "))).toHaveLength(1);
});

// launch

const rows = () => ledgerRows(store).map((op) => [op.id, op.state, op.data, op.detail]);

test("launch reserves attempt 1 as a planned row with a deterministic lane key and the task's fingerprint; a second reserve holds lane-live", async () => {
  const h = harness([task(12)]);
  expect(await h.run("launch", "12")).toEqual({ code: 0, out: ["AUTOPILOT_RESERVED #12 lane=ap-12-1 attempt=1"], err: [] });
  expect(rows()).toEqual([["toodo:12/autopilot-launch/1", "planned", JSON.stringify({ laneKey: "ap-12-1", fingerprint: taskFingerprint(task(12)) }), "planned"]]);
  expect(await h.run("launch", "12")).toEqual({ code: 1, out: [], err: ["AUTOPILOT_LAUNCH_REFUSED #12 HOLD lane-live"] });
  expect(rows().length).toBe(1);
});

test("two reserves at once under the lock: exactly one reserves", async () => {
  const h = harness([task(12)]);
  const both = await Promise.all([h.run("launch", "12"), h.run("launch", "12")]);
  expect(both.map((r) => r.code).sort()).toEqual([0, 1]);
  expect(rows().map((r) => r[0])).toEqual(["toodo:12/autopilot-launch/1"]);
});

test("--launched verifies the reservation; the running lane holds, the closed one refuses already-attempted", async () => {
  await harness([task(12)]).run("launch", "12");
  const mismatch = await harness([task(12)]).run("launch", "12", "--launched", "ap-12-2");
  expect([mismatch.code, mismatch.err]).toEqual([1, ["AUTOPILOT_LANE_MISMATCH #12 reserved=ap-12-1 given=ap-12-2"]]);
  expect(rows()[0]![1]).toBe("planned");
  const done = await harness([task(12)]).run("launch", "12", "--launched", "ap-12-1");
  expect(done).toEqual({ code: 0, out: ["AUTOPILOT_SETTLED #12 attempt=1 verified lane=ap-12-1"], err: [] });
  expect(rows()[0]!.slice(1)).toEqual(["verified", JSON.stringify({ laneKey: "ap-12-1", fingerprint: taskFingerprint(task(12)) }), "launched ap-12-1"]);
  expect((await harness([task(12)], { ok: true }, T0, new Set(["ap-12-1"])).run("launch", "12")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 HOLD lane-live"]);
  expect((await harness([task(12)]).run("launch", "12")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 REFUSE already-attempted"]);
});

test("--failed and --ambiguous settle with the note and are never retried by itself", async () => {
  await harness([task(12), task(13)]).run("launch", "12");
  await harness([task(12), task(13)]).run("launch", "13");
  expect((await harness([task(12), task(13)]).run("launch", "12", "--failed", "--note", "pane did not start")).out)
    .toEqual(["AUTOPILOT_SETTLED #12 attempt=1 failed lane=ap-12-1"]);
  expect((await harness([task(12), task(13)]).run("launch", "13", "--ambiguous")).code).toBe(0);
  expect(rows().map((r) => [r[0], r[1], r[3]])).toEqual([
    ["toodo:12/autopilot-launch/1", "failed", "launch failed: pane did not start"],
    ["toodo:13/autopilot-launch/1", "ambiguous", "launch outcome unknown"],
  ]);
  const h = harness([task(12), task(13)]);
  expect((await h.run("launch", "12")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 REFUSE already-attempted"]);
  expect((await h.run("launch", "13")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #13 REFUSE already-attempted, ledger-ambiguous"]);
  expect(await h.run("launch", "12", "--failed")).toEqual({ code: 1, out: [], err: ["AUTOPILOT_NO_RESERVATION #12"] });
});

test("a failed attempt is reserved again as attempt n+1 once the task's contract changed, with no re-arm row", async () => {
  await harness([task(12)]).run("launch", "12");
  await harness([task(12)]).run("launch", "12", "--failed");
  // Only a lane: ref added (start_task's): the contract is the same.
  expect((await harness([task(12, { refs: ["owner:discord:c/m", "lane:ap-12-1"] })]).run("launch", "12")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 REFUSE already-attempted"]);
  const fixed = task(12, { refs: ["owner:discord:c/m", "machine:mac-mini"] });
  expect((await harness([fixed]).run("candidates")).out).toEqual(["AUTOPILOT slots=unlimited candidates=1", "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch"]);
  expect(await harness([fixed]).run("launch", "12")).toEqual({ code: 0, out: ["AUTOPILOT_RESERVED #12 lane=ap-12-2 attempt=2"], err: [] });
  expect(rows().map((r) => [r[0], r[1], JSON.parse(r[2]!).fingerprint])).toEqual([
    ["toodo:12/autopilot-launch/1", "failed", taskFingerprint(task(12))],
    ["toodo:12/autopilot-launch/2", "planned", taskFingerprint(fixed)],
  ]);
});

test("rearm on the owner's word lets a settled task reserve attempt n+1; refused while live, nothing to re-arm without an attempt", async () => {
  await harness([task(12), task(13)]).run("launch", "12");
  const h = harness([task(12), task(13)]);
  expect(await h.run("rearm", "12")).toEqual({ code: 1, out: [], err: ["AUTOPILOT_REARM_REFUSED #12 lane-live: an attempt is still running"] });
  await h.run("launch", "12", "--failed");
  expect((await h.run("launch", "12")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 REFUSE already-attempted"]);
  expect(await h.run("rearm", "12", "--note", "owner: run it again")).toEqual({ code: 0, out: ["AUTOPILOT_REARMED #12 through=1 next=ap-12-2", "AUTOPILOT_REARM_CANDIDATE #12 LAUNCH: attempt 2 launches on the next autopilot pass"], err: [] });
  expect(await h.run("rearm", "12")).toEqual({ code: 0, out: ["AUTOPILOT_REARMED #12 through=1 next=ap-12-2 (already)", "AUTOPILOT_REARM_CANDIDATE #12 LAUNCH: attempt 2 launches on the next autopilot pass"], err: [] });
  expect(await h.run("rearm", "13")).toEqual({ code: 1, out: [], err: ["AUTOPILOT_REARM_NOTHING #13: no launch attempt to re-arm"] });
  expect(await h.run("launch", "12")).toEqual({ code: 0, out: ["AUTOPILOT_RESERVED #12 lane=ap-12-2 attempt=2"], err: [] });
  expect(rows().map((r) => [r[0], r[1], r[3]])).toEqual([
    ["toodo:12/autopilot-launch/1", "failed", "launch failed"],
    ["toodo:12/autopilot-launch/2", "planned", "planned"],
    ["toodo:12/autopilot-rearm/1", "verified", "re-armed: owner: run it again"],
  ]);
  expect(await h.run("rearm", "12", "--tasks", "1")).toMatchObject({ code: 2 });
});

test("rearm judges the task after re-arming: LAUNCH and HOLD print to out, REFUSE to err with the fix, unreadable is UNCHECKED", async () => {
  const ids = [12, 13, 14, 15, 16, 17];
  const setup = harness(ids.map((id) => task(id)));
  for (const id of ids) { await setup.run("launch", String(id)); await setup.run("launch", String(id), "--failed"); }
  const rearmed = (id: number) => `AUTOPILOT_REARMED #${id} through=1 next=ap-${id}-2`;
  const notPlanned = "Toodo does not show the task planned, so it will not launch; pause it in Toodo (pause_task) to let attempt 2 run";
  const wait = { until: T0 + 3_600_000, status: "in_progress" };
  const h = harness([task(12, { status: "in_progress" }), task(13, { status: "in_progress", wait }), task(15), task(16, { criteria: [] }), task(17, { dependsOn: [18] }), task(18)]);
  expect(await h.run("rearm", "12")).toEqual({ code: 0, out: [rearmed(12)], err: [`AUTOPILOT_REARM_NOT_CANDIDATE #12 REFUSE not-planned: ${notPlanned}, then run dori autopilot rearm 12 again to see the verdict`] });
  expect(await h.run("rearm", "13")).toEqual({ code: 0, out: [rearmed(13), "AUTOPILOT_REARM_HELD #13 HOLD waiting: the task's wait has not ended (end_wait in Toodo, or it ends at its time); attempt 2 launches on its own once the hold clears"], err: [] });
  expect(await h.run("rearm", "14")).toEqual({ code: 0, out: [rearmed(14)], err: ["AUTOPILOT_REARM_NOT_CANDIDATE #14 REFUSE task-missing: Toodo has no task with this id; check the id, then run dori autopilot rearm 14 again to see the verdict"] });
  expect(await h.run("rearm", "15")).toEqual({ code: 0, out: [rearmed(15), "AUTOPILOT_REARM_CANDIDATE #15 LAUNCH: attempt 2 launches on the next autopilot pass"], err: [] });
  const refused = await h.run("rearm", "16");
  expect(refused.out).toEqual([rearmed(16)]);
  expect(refused.err).toHaveLength(1);
  expect(refused.err[0]).toStartWith("AUTOPILOT_REARM_NOT_CANDIDATE #16 REFUSE criteria-missing: ");
  expect(refused.err[0]).toEndWith(", then run dori autopilot rearm 16 again to see the verdict");
  const open = await h.run("rearm", "17");
  expect(open.err).toEqual(["AUTOPILOT_REARM_NOT_CANDIDATE #17 REFUSE prerequisite-open: complete the prerequisites first (or remove_dependency), then run dori autopilot rearm 17 again to see the verdict"]);
  expect(await harness("unreadable").run("rearm", "12")).toEqual({ code: 0, out: [`AUTOPILOT_REARMED #12 through=1 next=ap-12-2 (already)`], err: ["AUTOPILOT_REARM_UNCHECKED #12 toodo-server list_tasks answered HTTP 401"] });
});

test("rearm releases the launch lock before it judges the task", async () => {
  const setup = harness([task(12)]);
  await setup.run("launch", "12");
  await setup.run("launch", "12", "--failed");
  let held = 0;
  const locked = harness([task(12)], { ok: true }, T0 + 60_000, new Set(), undefined, undefined, undefined, async () => {
    const release = await acquireStateLock(join(dir, "autopilot-launch.lock.sqlite"));
    held++;
    return () => { held--; release(); };
  });
  const result = await locked.run("rearm", "12");
  expect(result.out.at(-1)).toStartWith("AUTOPILOT_REARM_CANDIDATE #12 LAUNCH");
  expect(held).toBe(0);
  expect(locked.probes.quota).toBe(1);
});

test("another task's pending reservation takes a host slot; launch order and a held host refuse too", async () => {
  const tasks = [task(12), task(13), task(14, { autopilot: false })];
  // 12 comes first in launch order, so with one slot 13 waits.
  expect((await harness(tasks, { ok: true, slots: 1 }).run("launch", "13")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #13 HOLD no-slot"]);
  expect((await harness(tasks, { ok: true, slots: 2 }).run("launch", "12")).code).toBe(0);
  // 12 is reserved but has no pane yet: the host still reports 1 free slot, and 12's reservation takes it.
  expect((await harness(tasks, { ok: true, slots: 1 }).run("launch", "13")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #13 HOLD no-slot"]);
  // Once 12's lane runs, its pane is counted by the host instead, so the free slot goes to 13.
  expect((await harness(tasks, { ok: true, slots: 1 }, T0 + 60_000, new Set(["ap-12-1"])).run("launch", "13")).out)
    .toEqual(["AUTOPILOT_RESERVED #13 lane=ap-13-1 attempt=1"]);
  expect((await harness(tasks, { ok: true, slots: 5 }).run("launch", "14")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #14 REFUSE not-flagged"]);
  expect((await harness([task(15)], { ok: false, reason: "panes 20 >= 20", slots: 0 }).run("launch", "15")).err)
    .toEqual(["AUTOPILOT_LAUNCH_REFUSED #15 HOLD host-hold"]);
  const unreadable = await harness("unreadable").run("launch", "15");
  expect([unreadable.code, unreadable.err[0]?.split(" ")[0]]).toEqual([1, "AUTOPILOT_TOODO_UNREADABLE"]);
  expect(rows().map((r) => r[0])).toEqual(["toodo:12/autopilot-launch/1", "toodo:13/autopilot-launch/1"]);
});

test("launch usage errors exit 2 and write nothing", async () => {
  const h = harness([task(12)]);
  for (const args of [["launch"], ["launch", "12", "13"], ["launch", "x"], ["launch", "12", "--failed", "--ambiguous"],
    ["launch", "12", "--launched", "ap-12-1", "--failed"], ["launch", "12", "--note", "why"], ["launch", "12", "--json"]]) {
    const r = await h.run(...args);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("dori autopilot launch <taskId>");
  }
  expect([h.reads, rows()]).toEqual([[], []]);
});

test("with autopilot.executor on, launch refuses to reserve before reading anything and writes no row", async () => {
  const h = harness([task(12)], { ok: true }, T0 + 60_000, new Set(), undefined, undefined, { ...DEFAULT_AUTOPILOT, executor: true });
  expect(await h.run("launch", "12")).toEqual({ code: 1, out: [], err: [
    "AUTOPILOT_LAUNCH_REFUSED #12 executor-on: the supervisor's executor reserves and launches marked tasks (autopilot.executor)",
  ] });
  expect([h.reads, h.probes, rows()]).toEqual([[], { quota: 0, host: 0 }, []]);
});

test("with autopilot.executor on, an executor-owned reservation refuses a settle; the lead's own earlier reservation still settles", async () => {
  const on = { ...DEFAULT_AUTOPILOT, executor: true };
  const tasks = [task(12), task(13)];
  // 12: the lead reserved it before the switch. 13: the executor opened its sequence, then reserved under the same lock.
  await harness(tasks).run("launch", "12");
  plan(store, T0, { lane: "toodo:13", action: EXECUTE_ACTION, target: "1", data: "{}" });
  await harness(tasks).run("launch", "13");
  const owned = await harness(tasks, { ok: true }, T0 + 60_000, new Set(), undefined, undefined, on).run("launch", "13", "--failed");
  expect(owned).toEqual({ code: 1, out: [], err: ["AUTOPILOT_LAUNCH_REFUSED #13 executor-owned: the supervisor's executor settles this reservation"] });
  expect((await harness(tasks, { ok: true }, T0 + 60_000, new Set(), undefined, undefined, on).run("launch", "12", "--launched", "ap-12-1")).out)
    .toEqual(["AUTOPILOT_SETTLED #12 attempt=1 verified lane=ap-12-1"]);
  expect(rows().map((r) => [r[0], r[1]])).toEqual([["toodo:12/autopilot-launch/1", "verified"], ["toodo:13/autopilot-launch/1", "planned"]]);
  // Switched off again, the stopped executor resumes nothing, so the lead settles what it left open.
  expect((await harness(tasks).run("launch", "13", "--failed")).out).toEqual(["AUTOPILOT_SETTLED #13 attempt=1 failed lane=ap-13-1"]);
});

// pause

test("pause stops reserves and shows in candidates until resume; pausing twice keeps the first", async () => {
  const h = harness([task(12)]);
  expect(await h.run("pause", "--reason", "deploy freeze")).toEqual({ code: 0, out: ["AUTOPILOT_PAUSED since 2026-01-01T12:01:00.000Z: deploy freeze"], err: [] });
  expect((await harness([task(12)], { ok: true }, T0 + 120_000).run("pause")).out)
    .toEqual(["AUTOPILOT_PAUSED since 2026-01-01T12:01:00.000Z: deploy freeze (already paused)"]);
  expect(await h.run("launch", "12")).toEqual({
    code: 1, out: [], err: ["AUTOPILOT_LAUNCH_REFUSED #12 paused since 2026-01-01T12:01:00.000Z: deploy freeze (dori autopilot resume lifts it)"],
  });
  expect((await h.run("candidates")).out[0]).toBe("AUTOPILOT paused: nothing launches slots=unlimited candidates=1");
  expect(JSON.parse((await h.run("candidates", "--json")).out.join("\n")).paused).toBe(true);
  expect(rows()).toEqual([]);
  expect(await h.run("resume")).toEqual({ code: 0, out: ["AUTOPILOT_RESUMED"], err: [] });
  expect(await h.run("resume")).toEqual({ code: 0, out: ["AUTOPILOT_NOT_PAUSED"], err: [] });
  expect((await h.run("candidates")).out[0]).toBe("AUTOPILOT slots=unlimited candidates=1");
  expect((await h.run("launch", "12")).out).toEqual(["AUTOPILOT_RESERVED #12 lane=ap-12-1 attempt=1"]);
});

test("a pause that lands while a reserve reads toodo and the host refuses that reserve and writes no row", async () => {
  const local = { defaultMachine: "local", machines: new Map([["local", { ok: true }]]), targets: new Map() };
  const h = harness([task(12)], { ok: true }, T0 + 60_000, new Set(), undefined, () => {
    writeFileSync(join(dir, "autopilot-pause.json"), JSON.stringify({ since: "2026-01-01T12:00:30.000Z", reason: "freeze" }));
    return local;
  });
  expect(await h.run("launch", "12")).toEqual({
    code: 1, out: [], err: ["AUTOPILOT_LAUNCH_REFUSED #12 paused since 2026-01-01T12:00:30.000Z: freeze (dori autopilot resume lifts it)"],
  });
  expect(rows()).toEqual([]);
});

test("pause is in force at once and returns only once the reserve or launch holding the launch lock let go", async () => {
  const order: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const lock = async () => { order.push("lock asked"); await held; order.push("lock taken"); return () => { order.push("lock released"); }; };
  const h = harness([task(12)], { ok: true }, T0 + 60_000, new Set(), undefined, undefined, DEFAULT_AUTOPILOT, lock);
  const paused = h.run("pause").then((r) => { order.push("pause returned"); return r; });
  expect(existsSync(join(dir, "autopilot-pause.json"))).toBe(true);
  order.push("in-flight launch done");
  release();
  expect(await paused).toEqual({ code: 0, out: ["AUTOPILOT_PAUSED since 2026-01-01T12:01:00.000Z"], err: [] });
  expect(order).toEqual(["lock asked", "in-flight launch done", "lock taken", "lock released", "pause returned"]);
  // Pausing again also waits for the launch in flight before it answers.
  order.length = 0;
  expect((await h.run("pause")).out).toEqual(["AUTOPILOT_PAUSED since 2026-01-01T12:01:00.000Z (already paused)"]);
  expect(order).toEqual(["lock asked", "lock taken", "lock released"]);
});

test("a pause whose launch lock stays busy is in force but exits 1, since a launch under way may still start", async () => {
  const lock = async (): Promise<() => void> => { throw new StateLockError("state lock timed out: autopilot-launch.lock.sqlite"); };
  const h = harness([task(12)], { ok: true }, T0 + 60_000, new Set(), undefined, undefined, DEFAULT_AUTOPILOT, lock);
  expect(await h.run("pause")).toEqual({
    code: 1, out: ["AUTOPILOT_PAUSED since 2026-01-01T12:01:00.000Z"],
    err: ["AUTOPILOT_PAUSE_UNSETTLED a launch under way still holds the launch lock and may start its lane; run pause again to confirm it finished"],
  });
  expect((await harness([task(12)]).run("launch", "12")).code).toBe(1);
});

test("an unparsable pause file still pauses", async () => {
  writeFileSync(join(dir, "autopilot-pause.json"), "{not json");
  expect((await harness([task(12)]).run("launch", "12")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 paused since ? (dori autopilot resume lifts it)"]);
});

// update hold

test("a hold refuses a reserve and shows in candidates until it is released", async () => {
  holdAutopilot(dir, "runner upgrade", T0 + 120_000, T0);
  const h = harness([task(12)]);
  expect(await h.run("launch", "12")).toEqual({
    code: 1, out: [], err: ["AUTOPILOT_LAUNCH_REFUSED #12 held by a runner upgrade until 2026-01-01T12:02:00.000Z: runner upgrade"],
  });
  expect((await h.run("candidates")).out[0]).toBe("AUTOPILOT paused: nothing launches slots=unlimited candidates=1");
  expect(rows()).toEqual([]);
  releaseAutopilotHold(dir);
  expect((await h.run("launch", "12")).out).toEqual(["AUTOPILOT_RESERVED #12 lane=ap-12-1 attempt=1"]);
});

test("a hold whose until has passed no longer refuses a reserve", async () => {
  holdAutopilot(dir, "runner upgrade", T0 + 120_000, T0);
  expect((await harness([task(12)], { ok: true }, T0 + 180_000).run("launch", "12")).out)
    .toEqual(["AUTOPILOT_RESERVED #12 lane=ap-12-1 attempt=1"]);
});

test("a pause wins over a hold", async () => {
  holdAutopilot(dir, "runner upgrade", T0 + 120_000, T0);
  const h = harness([task(12)]);
  await h.run("pause", "--reason", "freeze");
  expect((await h.run("launch", "12")).err)
    .toEqual(["AUTOPILOT_LAUNCH_REFUSED #12 paused since 2026-01-01T12:01:00.000Z: freeze (dori autopilot resume lifts it)"]);
});

test("an unparsable hold file does not block a reserve", async () => {
  writeFileSync(join(dir, "autopilot-hold.json"), "{not json");
  expect((await harness([task(12)]).run("launch", "12")).out).toEqual(["AUTOPILOT_RESERVED #12 lane=ap-12-1 attempt=1"]);
});

// other subcommands

test("usage errors exit 2 with the usage; the removed bundle and schedule subcommands are unknown", async () => {
  const h = harness([]);
  for (const args of [[], ["nope"], ["approve", "b1"], ["revoke", "b1"], ["bundles"], ["candidates", "--tasks", "x"], ["candidates", "extra"], ["schedule"], ["candidates", "--bogus"], ["candidates", "--record"],
    ["pause", "now"], ["pause", "--json"], ["resume", "--reason", "x"]]) {
    const r = await h.run(...args);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("usage: dori autopilot candidates");
  }
  expect(h.reads).toEqual([]);
});

// slots per target machine

/** local and mac-mini with these summaries; every task targets `targets` (local first, then the fallback mac-mini). */
const twoMachines = (local: HostSummary, mini: HostSummary, targets: readonly string[] = ["local", "mac-mini"]) => (tasks: readonly HostTask[]): TaskHosts => ({
  defaultMachine: "local", machines: new Map([["local", local], ["mac-mini", mini]]), targets: new Map(tasks.map((t) => [t.taskId, targets])),
});

test("candidates place each task with its machine: pin and workspace, as the executor launches it", async () => {
  const asked: HostTask[][] = [];
  const machines = (tasks: readonly HostTask[]) => { asked.push([...tasks]); return twoMachines({ ok: true }, { ok: true })(tasks); };
  const h = harness([task(12, { refs: [...task(12).refs, "machine:mac-mini"] }), task(13), task(14, { refs: [...task(14).refs, "machine:bad label"] })], { ok: true }, T0 + 60_000, new Set(), undefined, machines);
  await h.run("candidates");
  expect(asked).toEqual([[{ taskId: 12, machine: "mac-mini", workspaceId: WS }, { taskId: 13, workspaceId: WS }, { taskId: 14, workspaceId: WS }]]);
});

test("a full local machine does not hold a task whose fallback mac-mini has room; the reservation names mac-mini and takes its slot", async () => {
  const machines = twoMachines({ ok: false, reason: "panes 4 >= 4", slots: 0 }, { ok: true, slots: 1 });
  const h = harness([task(12), task(13)], { ok: true }, T0 + 60_000, new Set(), undefined, machines);
  expect((await h.run("candidates")).out).toEqual([
    "AUTOPILOT slots=1 machines=local:hold,mac-mini:1 candidates=2",
    "AUTOPILOT_CANDIDATE #12 LAUNCH would-launch machine=mac-mini",
    "AUTOPILOT_CANDIDATE #13 HOLD no-slot",
  ]);
  expect(JSON.parse((await h.run("candidates", "--json")).out.join("\n")).candidates[0]).toEqual({ taskId: 12, verdict: "LAUNCH", reasons: [], machine: "mac-mini" });
  expect(await h.run("launch", "12")).toEqual({ code: 0, out: ["AUTOPILOT_RESERVED #12 lane=ap-12-1 attempt=1 machine=mac-mini"], err: [] });
  expect(rows()).toEqual([["toodo:12/autopilot-launch/1", "planned", JSON.stringify({ laneKey: "ap-12-1", machine: "mac-mini", fingerprint: taskFingerprint(task(12)) }), "planned"]]);
  // 12's reservation has no pane yet: it takes mac-mini's one slot, and local is still full.
  expect((await h.run("launch", "13")).err).toEqual(["AUTOPILOT_LAUNCH_REFUSED #13 HOLD no-slot"]);
  // Every target held: host-hold.
  const held = twoMachines({ ok: false, reason: "panes 4 >= 4", slots: 0 }, { ok: false, reason: "memory free 5% < 20%" });
  expect((await harness([task(14)], { ok: true }, T0, new Set(), undefined, held).run("candidates")).out)
    .toEqual(["AUTOPILOT slots=0 machines=local:hold,mac-mini:hold candidates=1", "AUTOPILOT_CANDIDATE #14 HOLD host-hold"]);
});

test("a reservation waiting on mac-mini takes no local slot; one that names no machine counts on the default machine", async () => {
  const pending = (id: number, data: Record<string, string>) => store.put({
    id: `toodo:${id}/autopilot-launch/1`, lane: `toodo:${id}`, action: "autopilot-launch", target: "1", state: "planned",
    detail: "planned", data: JSON.stringify(data), attempts: 1, at: T0, updatedAt: T0,
  });
  const machines = twoMachines({ ok: true, slots: 1 }, { ok: true, slots: 1 }, ["local"]);
  pending(98, { laneKey: "ap-98-1", machine: "mac-mini" });
  const h = harness([task(13)], { ok: true }, T0 + 60_000, new Set(), undefined, machines);
  expect((await h.run("candidates")).out).toEqual(["AUTOPILOT slots=1 machines=local:1,mac-mini:0 candidates=1", "AUTOPILOT_CANDIDATE #13 LAUNCH would-launch machine=local"]);
  pending(99, { laneKey: "ap-99-1" });
  expect((await h.run("candidates")).out).toEqual(["AUTOPILOT slots=0 machines=local:0,mac-mini:0 candidates=1", "AUTOPILOT_CANDIDATE #13 HOLD no-slot"]);
});

test("the live judge deps the CLI and the supervisor's tick share check every machine a task may be placed on", async () => {
  const sample = (panes: number): HostSample => ({ load1: 1, memFreePct: 60, diskFreeGb: 200, swapFreeGb: 4, swapTotalGb: 8, panes });
  const base = defaultConfig("/home/test");
  const max = base.guard.panesMax;
  const asked: (string | undefined)[] = [];
  const ops = { observeMachine: async (machine?: string): Promise<MachineObservation> => {
    asked.push(machine);
    const panes = machine === undefined ? max : 1;
    return { os: "linux", sampledAt: 0, sample: sample(panes), panes: Array.from({ length: panes }, (_, i) => ({ pane_id: `p${i}`, workspace_id: "w" })) };
  } } as unknown as LaneOps;
  const config = { ...base, stateDir: dir, placement: { defaultMachine: "local", fallback: ["mac-mini"] } };
  const flow = { ops, config, registry: { open: async () => [] }, tunables: { toodoEvents: { url: "http://toodo.test", tokenFile } }, clock: { now: () => T0 } };
  const live = liveJudgeDeps(flow as unknown as Parameters<typeof liveJudgeDeps>[0], store);
  const pinned = await live.hosts([{ taskId: 12, machine: "mac-mini" }]);
  expect(pinned.targets.get(12)).toEqual(["mac-mini"]);
  asked.length = 0;
  const found = await live.hosts([{ taskId: 12 }]);
  expect(asked.sort()).toEqual(["mac-mini", undefined]);
  expect([found.defaultMachine, found.targets.get(12), found.machines.get("local")?.ok, found.machines.get("mac-mini")]).toEqual(["local", ["local", "mac-mini"], false, { ok: true, slots: max - 1 }]);
  const toodo = { flaggedTasks: async () => [task(12)], tasksByIds: async () => [], ownerRefFailures: async () => new Map() };
  const report = await judgeCandidates({ ...live, pauseFile: join(dir, "autopilot-pause.json"), toodo: () => toodo, quota: async () => ({ readable: true, accounts: [{ name: "default", maxUsedPct: 10 }] }) });
  expect(report.verdicts).toEqual([{ taskId: 12, verdict: "LAUNCH", reasons: [], machine: "mac-mini" }]);
});

test("a live quota read that fails is unreadable and names why, so the quota hold carries a reason", async () => {
  const blocker = join(dir, "not-a-directory");
  writeFileSync(blocker, "");
  const config = { ...defaultConfig("/home/test"), stateDir: join(blocker, "state") };
  const flow = { ops: {}, config, registry: { open: async () => [] }, tunables: { toodoEvents: { url: "http://toodo.test", tokenFile } }, clock: { now: () => T0 } };
  const live = liveJudgeDeps(flow as unknown as Parameters<typeof liveJudgeDeps>[0], store);
  const summary = await live.quota();
  expect(summary.readable).toBe(false);
  expect(summary.skipped).toHaveLength(1);
  expect(summary.skipped?.[0]).toStartWith("quota read (");
});

test("with contracts, marked planned tasks whose launch would refuse a contract ref or a missing lead file are reported on the first judgment", async () => {
  const research = join(dir, "research");
  mkdirSync(research, { recursive: true });
  writeFileSync(join(research, "here.md"), "notes\n");
  const tasks = [
    task(12, { refs: ["owner:discord:c/m", "repo:not a repo"], dependsOn: [3] }),
    task(13, { refs: ["owner:discord:c/m", "branch:fix-a", "branch:fix-b"] }),
    task(14, { description: `read ${join(research, "gone.md")} and ${join(research, "here.md")}` }),
    task(15),
    task(3, { autopilot: false, status: "in_progress" }),
  ];
  const workspaces: number[] = [];
  const deps: JudgeDeps = {
    config: DEFAULT_AUTOPILOT, store, pauseFile: join(dir, "autopilot-pause.json"), now: () => T0,
    toodo: () => ({
      flaggedTasks: async () => tasks.filter((t) => t.autopilot && t.status === "planned"),
      tasksByIds: async (ids) => tasks.filter((t) => ids.includes(t.id)),
      ownerRefFailures: async () => new Map(),
    }),
    openLanes: async () => new Set(), laneTasks: async () => new Map(), blockingDecisionTasks: () => new Set<number>(),
    quota: async () => ({ readable: true, accounts: [{ name: "default", maxUsedPct: 10 }] }),
    hosts: async () => ({ defaultMachine: "local", machines: new Map([["local", { ok: true, slots: 0 }]]), targets: new Map() }),
    contracts: {
      stateDir: join(dir, "state"),
      toodo: () => ({ guidelines: async (id) => { workspaces.push(id); return []; }, workspaceRepository: async () => "acme/app" }),
    },
  };
  const report = await judgeCandidates(deps);
  expect(report.verdicts.map((v) => [v.taskId, v.verdict, v.reasons])).toEqual([
    [12, "REFUSE", ["prerequisite-open"]], [13, "HOLD", ["no-slot"]], [14, "HOLD", ["no-slot"]], [15, "HOLD", ["no-slot"]],
  ]);
  expect(report.contracts).toEqual([
    { taskId: 12, findings: ["ref-invalid"] },
    { taskId: 13, findings: ["ref-conflict"] },
    { taskId: 14, findings: [`files-missing: ${join(research, "gone.md")}`] },
  ]);
  expect(workspaces).toEqual([WS]);
  writeFileSync(deps.pauseFile, "{}");
  workspaces.length = 0;
  expect((await judgeCandidates(deps)).contracts).toBeUndefined();
  expect(workspaces).toEqual([]);
});
