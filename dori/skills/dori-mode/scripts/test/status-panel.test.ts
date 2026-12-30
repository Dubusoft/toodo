import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SupervisorDagRun, SupervisorStatusSnapshot } from "../../../../../src/lib/supervisor-status.ts";
import { quotaReportText, type UsageLookup } from "../src/claude-quota.ts";
import {
  collectPanel, RECENT_CLOSED_REINDEX_MS, recentClosedReader, STATUS_PANEL_IDLE_MS, STATUS_PANEL_WATCHED_MS, type StatusPanelDeps,
  statusPanelPass,
} from "../src/status-panel.ts";
import { Registry } from "../src/registry.ts";
import { kindStatusText } from "../src/owner-post.ts";
import { questionKey, screenQuestion } from "../src/ask-user.ts";
import { type Status, statusText } from "../src/status.ts";

const AT = Date.parse("2026-10-21T00:53:36.000Z");

const status: Status = {
  at: new Date(AT).toISOString(),
  timeZone: "Asia/Seoul",
  services: [{ name: "dori-supervisor.service", enabled: "enabled", active: "active" }],
  lead: { pane: "wL1:p4", state: "warm", idleMin: 0, tokens: 52_000, cacheTtlMin: 5, capTokens: 150_000 },
  lanes: [
    { key: "ap-1-1", model: "anthropic-subscription/claude-opus-5-5", ageMin: 27, task: 1, machine: "local", progress: "porting the panel" },
    { key: "ap-2-1", ageMin: 3, machine: "mac-mini" },
  ],
  waits: [],
  github: { repos: [], failures: [], issueAuthors: [], issueRepos: [] },
  gateway: { state: "live", text: "live" },
  events: { hours: 24, wakes: 0, sources: { owner: 0, lane: 0, noise: 0 }, measured: 0, calls: 0, kinds: [] },
};

// A cached read 40 s old, so the /quota text carries the cache line too: one account served from a stale read, one
// with an expired token backing off.
const quota: UsageLookup = async () => ({
  results: [
    {
      kind: "success", provider: "claude-sdk-oauth", account: "default", windows: [
        { label: "Five-hour", remainingPercent: 8, resetAt: new Date(AT + 2 * 3600_000).toISOString() },
        { label: "Weekly", remainingPercent: 60, resetAt: new Date(AT + 3 * 86_400_000).toISOString() },
      ],
    },
    { kind: "unavailable", provider: "claude-sdk-oauth", account: "account-2", reason: "token-expired" },
  ],
  text: "Claude default: 5h 12% · 7d 40%",
  cache: {
    fetchedAt: AT - 40_000, refreshed: false,
    backoff: [{ name: "account-2", provider: "claude-sdk-oauth", account: "account-2", until: AT + 600_000 }],
    stale: [{ name: "default", provider: "claude-sdk-oauth", account: "default", at: AT - 300_000 }],
  },
});

const tokenFile = (): string => {
  const file = join(mkdtempSync(join(tmpdir(), "status-panel-")), "mcp-token");
  writeFileSync(file, "agent\n");
  return file;
};

const deps = (over: Partial<StatusPanelDeps> = {}): StatusPanelDeps => ({
  endpoint: { url: "http://127.0.0.1:47616", tokenFile: tokenFile() },
  now: () => AT,
  timeZone: "Asia/Seoul",
  status: async () => status,
  quota,
  cachedQuota: () => undefined,
  screen: async (key) => ({ text: `screen of ${key}` }),
  log: () => {},
  ...over,
});

test("a watched snapshot holds the `dori status` text and the /quota text of the same read, and every lane's screen", async () => {
  const snapshot = await collectPanel(deps(), true);
  expect(snapshot.at).toBe(AT);
  expect(snapshot.status).toEqual([statusText(status)]);
  expect(snapshot.quota).toEqual({
    text: quotaReportText(await quota(AbortSignal.timeout(1000)), AT, "Asia/Seoul"),
    fetchedAt: AT - 40_000,
    accounts: [
      {
        provider: "Claude SDK", account: "default",
        windows: [{ window: "5h", usedPct: 92, resetAt: AT + 2 * 3600_000 }, { window: "7d", usedPct: 40, resetAt: AT + 3 * 86_400_000 }],
        unavailable: null, staleSince: AT - 300_000, backoffUntil: null,
      },
      { provider: "Claude SDK", account: "account-2", windows: [], unavailable: "token-expired", staleSince: null, backoffUntil: AT + 600_000 },
    ],
  });
  expect(snapshot.quota).toMatchObject({ text: expect.stringContaining("QUOTA | cached read from 40s ago") });
  expect(snapshot.lanes).toEqual([
    { key: "ap-1-1", status: "working", task: 1, machine: "local", model: "anthropic-subscription/claude-opus-5-5", ageMin: 27, progress: null, screen: { text: "screen of ap-1-1" } },
    { key: "ap-2-1", status: "working", task: null, machine: "mac-mini", model: null, ageMin: 3, progress: null, screen: { text: "screen of ap-2-1" } },
  ]);
  expect(snapshot.machines).toEqual([]);
});

test("every open lane comes with its status, only working lanes' screens are read, and each runner is a machine with its sample", async () => {
  const screens: string[] = [];
  const snapshot = await collectPanel(deps({
    status: async () => ({
      ...status,
      otherLanes: [{ key: "ap-3-1", ageMin: 50, task: 3, machine: "local", status: "done-claimed" }],
      runners: [
        { label: "local", state: "connected", version: "1.11.0", gen: 1, cmds: 0,
          machine: { level: "ok", os: "linux", load1: 0.42, memFreePct: 61, diskFreeGb: 120, swapFreeGb: -1, reasons: [], sampledAt: "2026-10-21T00:53:00.000Z", ageSec: 36 } },
        { label: "mac-mini", state: "offline", gen: 2, cmds: 0 },
      ],
    }),
    screen: async (key) => { screens.push(key); return { text: "" }; },
  }), true);
  expect(snapshot.lanes.map((lane) => [lane.key, lane.status, lane.screen])).toEqual([
    ["ap-1-1", "working", { text: "" }],
    ["ap-2-1", "working", { text: "" }],
    ["ap-3-1", "done-claimed", null],
  ]);
  expect(screens).toEqual(["ap-1-1", "ap-2-1"]);
  expect(snapshot.machines).toEqual([
    { label: "local", state: "connected", version: "1.11.0", sample: { level: "ok", os: "linux", load1: 0.42, memFreePct: 61, diskFreeGb: 120, ageSec: 36 } },
    { label: "mac-mini", state: "offline", version: null, sample: null },
  ]);
});

test("a lane's latest report is sent as kind, fixed status text, and epoch milliseconds, never the lane's own words; a lane without one sends none", async () => {
  const report = { id: "ap-3-1:0:1", lane: "ap-3-1", generation: 0, seq: 1, kind: "milestone" as const, text: "synthetic lane words", at: AT - 60_000 };
  const snapshot = await collectPanel(deps({
    status: async () => ({
      ...status,
      lanes: [{ ...status.lanes[0]!, report: { ...report, lane: "ap-1-1" } }, status.lanes[1]!],
      otherLanes: [{ key: "ap-3-1", ageMin: 50, machine: "local", status: "done-claimed" as const, report }],
    }),
  }), false);
  const fixed = { kind: "milestone", text: kindStatusText("milestone", undefined), at: AT - 60_000 };
  expect(snapshot.lanes.map((lane) => [lane.key, lane.report])).toEqual([
    ["ap-1-1", fixed],
    ["ap-2-1", undefined],
    ["ap-3-1", fixed],
  ]);
  expect(snapshot.lanes.every((lane) => lane.progress === null)).toBe(true);
  expect("report" in snapshot.lanes[1]!).toBe(false);
});

test("the archived lanes the status names are sent closed, with their close time and public report alone, watched or not", async () => {
  const closedAt = new Date(AT - 600_000).toISOString();
  const report = { id: "ap-5-1:0:1", lane: "ap-5-1", generation: 0, seq: 1, kind: "done" as const, text: "synthetic lane words", at: AT - 700_000 };
  const dagKeys: string[] = [];
  const source = deps({
    status: async () => ({
      ...status,
      recentClosed: [
        { key: "ap-5-1", ageMin: 80, task: 5, machine: "mac-mini", model: "m/one", progress: "own words", repo: "o/r", pr: 3, report, closedAt },
        { key: "bad-time", ageMin: 1, machine: "local", closedAt: "not a time" },
      ],
    }),
    dag: async (key) => { dagKeys.push(key); return undefined; },
    screen: async (key) => { if (key === "ap-5-1") throw new Error("an archived lane's screen was read"); return { text: "" }; },
  });
  const sent = {
    key: "ap-5-1", status: "closed" as const, task: 5, machine: "mac-mini", model: "m/one", ageMin: 80, closedAt: AT - 600_000, progress: null,
    report: { kind: "done", text: kindStatusText("done", undefined), at: AT - 700_000 }, screen: null,
  };
  expect((await collectPanel(source, true)).recentClosed).toEqual([sent]);
  expect((await collectPanel(source, false)).recentClosed).toEqual([sent]);
  expect(dagKeys).not.toContain("ap-5-1");
  expect("recentClosed" in (await collectPanel(deps(), true))).toBe(false);
});

test("the recent-closed reader returns the archive's latest closed lanes, at most 30, none open, re-reading only new keys", async () => {
  const registry = new Registry(mkdtempSync(join(tmpdir(), "status-panel-archive-")));
  const closed = (key: string, at: number) =>
    ({ key, title: "t", brief: "b", done: "d", thread: "discord:1/2", openedAt: new Date(AT - 3_600_000).toISOString(), closedAt: new Date(at).toISOString() }) as never;
  for (let i = 0; i < 32; i++) await registry.write(closed(`old-${String(i).padStart(2, "0")}`, AT - 100_000 + i));
  await registry.write(closed("tie-b", AT));
  await registry.write(closed("tie-a", AT));
  writeFileSync(join(registry.archiveDir, "corrupt.json"), "{");
  const reads: string[] = [];
  const logged: string[] = [];
  let now = AT;
  const read = recentClosedReader({ archivedKeys: () => registry.archivedKeys(), read: (key) => { reads.push(key); return registry.read(key); } },
    () => now, (line) => { logged.push(line); });

  const first = await read(new Set(["old-31"]));
  expect(first.length).toBe(30);
  expect(first.slice(0, 4).map((lane) => lane.key)).toEqual(["tie-a", "tie-b", "old-30", "old-29"]);
  expect(first.map((lane) => lane.key)).not.toContain("old-31");
  expect(logged).toEqual([expect.stringMatching(/^STATUS_PANEL_ARCHIVE_READ_FAILED corrupt: /)]);

  // Reopened, a lane leaves the archive; a newly closed one joins it and is the only key indexed anew.
  await registry.write({ ...(await registry.read("tie-a"))!, closedAt: undefined, status: "working" });
  await registry.write(closed("newest", AT + 1));
  reads.length = 0;
  const second = await read(new Set());
  expect(second.slice(0, 3).map((lane) => lane.key)).toEqual(["newest", "tie-b", "old-31"]);
  expect(second.map((lane) => lane.key)).not.toContain("tie-a");
  expect(reads.filter((key) => !second.some((lane) => lane.key === key))).toEqual([]);
  expect(logged.length).toBe(1);

  // After the reindex interval the whole archive is read again.
  now += RECENT_CLOSED_REINDEX_MS;
  reads.length = 0;
  await read(new Set());
  expect(new Set(reads).size).toBe(registry.archivedKeys().length);
});

test("recording lanes are left out of the recent-closed lanes and take no place of a lane that did work", async () => {
  const registry = new Registry(mkdtempSync(join(tmpdir(), "status-panel-recorders-")));
  const closed = (key: string, at: number, records?: string) =>
    registry.write({ key, title: "t", brief: "b", done: "d", thread: "none", openedAt: new Date(AT - 3_600_000).toISOString(), closedAt: new Date(at).toISOString(), ...(records ? { records } : {}) });
  const keys = Array.from({ length: 30 }, (_, i) => `ws-1-${String(i).padStart(2, "0")}`);
  for (const [i, key] of keys.entries()) {
    await closed(key, AT - i * 1000);
    await closed(`rec-${key}-1`, AT + 60_000 - i * 1000, key);
  }
  const lanes = await recentClosedReader(registry, () => AT)(new Set());
  expect(lanes.map((lane) => lane.key)).toEqual(keys);
});

test("a lane's public status wins over its last report row, and a report kind outside the four status kinds sends none", async () => {
  const row = (kind: string) => ({ id: "ap-2-1:0:1", lane: "ap-2-1", generation: 0, seq: 1, kind, text: "synthetic", at: AT - 60_000 }) as never;
  const publicStatus = { text: "public words", kind: "progress", at: AT - 5_000, version: 1 } as never;
  const snapshot = await collectPanel(deps({
    status: async () => ({
      ...status,
      lanes: [{ ...status.lanes[0]!, report: row("milestone"), publicStatus }, { ...status.lanes[1]!, report: row("question") }],
    }),
  }), false);
  expect(snapshot.lanes[0]!.report).toEqual({ kind: "progress", text: "public words", at: AT - 5_000 });
  expect("report" in snapshot.lanes[1]!).toBe(false);
});

test("a result public status is sent with the stage and checks of its post", async () => {
  const state = { stage: "pr-open", checks: "passed" };
  const publicStatus = { text: "public words", kind: "result", at: AT - 5_000, version: 1, claimAt: "claim-1", state };
  const snapshot = await collectPanel(deps({
    status: async () => ({ ...status, lanes: [{ ...status.lanes[0]!, publicStatus }, status.lanes[1]!] }),
  }), false);
  expect(snapshot.lanes[0]!.report).toEqual({ kind: "result", text: "public words", at: AT - 5_000, state });
});

test("a lane's omo session is sent on its row, open or closed, and left out when unknown", async () => {
  const closedAt = new Date(AT - 600_000).toISOString();
  const snapshot = await collectPanel(deps({
    status: async () => ({
      ...status, lanes: [{ ...status.lanes[0]!, omoSession: "session-1" }, status.lanes[1]!],
      recentClosed: [{ key: "ap-5-1", ageMin: 80, machine: "local", omoSession: "session-5", closedAt }],
    }),
  }), false);
  expect(snapshot.lanes.map((lane) => [lane.key, lane.omoSession])).toEqual([["ap-1-1", "session-1"], ["ap-2-1", undefined]]);
  expect("omoSession" in snapshot.lanes[1]!).toBe(false);
  expect(snapshot.recentClosed?.[0]?.omoSession).toBe("session-5");
});

test("a closed lane is sent with the tasks its work was recorded on, each once in order, and never as a lane of a task", async () => {
  const closedAt = new Date(AT - 600_000).toISOString();
  const closed = (key: string) => ({ key, ageMin: 80, machine: "local", workspace: 1, closedAt });
  const recorded: Record<string, readonly number[]> = { "ws-1-a": [22, 21, 22], "ws-1-b": [] };
  const snapshot = await collectPanel(deps({
    status: async () => ({ ...status, recentClosed: [closed("ws-1-a"), closed("ws-1-b"), closed("ws-1-c")] }),
    recordedTasks: (key) => recorded[key],
  }), false);
  expect(snapshot.recentClosed?.map((lane) => [lane.key, lane.task, lane.recordedTasks])).toEqual([
    ["ws-1-a", null, [22, 21]], ["ws-1-b", null, undefined], ["ws-1-c", null, undefined],
  ]);
});

test("a lane that waits for its owner is sent with when it closes", async () => {
  const snapshot = await collectPanel(deps({
    status: async () => ({ ...status, otherLanes: [{ key: "ap-3-1", ageMin: 50, machine: "local", status: "done-claimed", closesAt: 5_000 }] }),
  }), false);
  expect(snapshot.lanes.map((lane) => [lane.key, lane.closesAt])).toEqual([["ap-1-1", undefined], ["ap-2-1", undefined], ["ap-3-1", 5_000]]);
});

test("only a lane the owner took over is sent with takeover", async () => {
  const snapshot = await collectPanel(deps({
    status: async () => ({ ...status, lanes: [{ ...status.lanes[0]!, takeover: true as const }, status.lanes[1]!] }),
  }), false);
  expect(snapshot.lanes.map((lane) => [lane.key, lane.takeover])).toEqual([["ap-1-1", true], ["ap-2-1", undefined]]);
  expect("takeover" in snapshot.lanes[1]!).toBe(false);
});

test("a successful screen read overrides the runner's asking state in either direction", async () => {
  const question = "working\n? Question pending (1 unanswered) · 30m\n Deploy - which target should I use?\n [ staging ]  [ production ]";
  const source = deps({
    status: async () => ({ ...status, lanes: status.lanes.map((lane) =>
      lane.key === "ap-2-1" ? { ...lane, asking: true as const } : lane) }),
    screen: async (key) => ({ text: key === "ap-1-1" ? question : "❯ " }),
  });
  const snapshot = await collectPanel(source, true);
  expect(snapshot.lanes.map((lane) => [lane.key, lane.asking])).toEqual([["ap-1-1", true], ["ap-2-1", undefined]]);
  expect("asking" in snapshot.lanes[1]!).toBe(false);
  const skipped = await collectPanel(source, false);
  expect(skipped.lanes.map((lane) => [lane.screen, lane.asking])).toEqual([[null, undefined], [null, true]]);
  const failed = await collectPanel({ ...source, screen: async () => { throw new Error("offline"); } }, true);
  expect(failed.lanes.map((lane) => lane.asking)).toEqual([undefined, true]);
  // Without a runner observation or a screen read, asking is absent.
  const unwatched = await collectPanel(deps({ screen: async () => ({ text: question }) }), false);
  expect(unwatched.lanes.some((lane) => "asking" in lane)).toBe(false);
});

test("an asking lane carries its prompt, keyed as the runner checks an answer and with its secrets redacted", async () => {
  const secret = `sk-${"a".repeat(24)}`;
  const prompt = `? Question pending (1 unanswered) · 30m\n Deploy - use ${secret} to deploy?\n [ staging ]  [ production ]  [ own answer… ]`;
  const snapshot = await collectPanel(deps({ screen: async (key) => ({ text: key === "ap-1-1" ? prompt : "❯ " }) }), true);
  const q = screenQuestion(prompt);
  expect(snapshot.lanes[0]!.question).toEqual({
    key: q ? questionKey(q) : "", header: "Deploy", text: expect.not.stringContaining(secret), options: ["staging", "production"], ownAnswer: true, pending: 1,
  });
  expect(snapshot.lanes[0]!.question?.text).toStartWith("use ");
  expect("question" in snapshot.lanes[1]!).toBe(false);
});

test("a question dialog of a lane whose tool question has an open form is not sent as a question", async () => {
  const dialog = "? Question pending (1 unanswered) · 30m\n Deploy - which target should I use?\n [ staging ]  [ production ]";
  const permission = readFileSync(join(import.meta.dir, "fixtures", "omo-permission-prompt.txt"), "utf8");
  const source = (text: string, formQuestions?: readonly string[]) => deps({
    screen: async (key) => ({ text: key === "ap-1-1" ? text : "❯ " }),
    ...(formQuestions ? { formQuestions: () => formQuestions } : {}),
  });
  const inForm = (await collectPanel(source(dialog, ["ap-1-1"]), true)).lanes[0]!;
  expect(inForm.asking).toBe(true);
  expect(inForm.questionInForm).toBe(true);
  expect("question" in inForm).toBe(false);
  // A selection list has no form card, so its prompt is sent as before.
  const selection = (await collectPanel(source(permission, ["ap-1-1"]), true)).lanes[0]!;
  expect(selection.asking).toBe(true);
  expect(selection.question?.options).toContain("Allow once");
  expect("questionInForm" in selection).toBe(false);
  // While the runner reports the lane asking, a read that misses the dialog keeps the lane in its form; once the runner
  // stops reporting it, the lane is no longer asking.
  const asking = (text: string, laneAsking: boolean) => deps({
    status: async () => ({ ...status, lanes: status.lanes.map((lane) =>
      lane.key === "ap-1-1" && laneAsking ? { ...lane, asking: true as const } : lane) }),
    screen: async (key) => ({ text: key === "ap-1-1" ? text : "❯ " }), formQuestions: () => ["ap-1-1"],
  });
  const missed = (await collectPanel(asking("❯ redrawing", true), true)).lanes[0]!;
  expect([missed.asking, missed.questionInForm, "question" in missed]).toEqual([true, true, false]);
  const unreadable = (await collectPanel({ ...asking("", true), screen: async () => { throw new Error("offline"); } }, true)).lanes[0]!;
  expect([unreadable.asking, unreadable.questionInForm]).toEqual([true, true]);
  const settled = (await collectPanel(asking("❯ ", false), true)).lanes[0]!;
  expect(["asking" in settled, "questionInForm" in settled]).toEqual([false, false]);
  const listed = (await collectPanel(asking(permission, true), true)).lanes[0]!;
  expect(["questionInForm" in listed, listed.question?.options]).toEqual([false, expect.arrayContaining(["Allow once"])]);
  // A lane without such a decision, or a panel without the dep, is unchanged.
  for (const lanes of [["ap-2-1"], undefined]) {
    const plain = (await collectPanel(source(dialog, lanes), true)).lanes[0]!;
    expect(plain.question?.options).toEqual(["staging", "production"]);
    expect("questionInForm" in plain).toBe(false);
  }
});

test("a question dialog the runner marks as its tool call's is left to the form before the form opens", async () => {
  const dialog = "? Question pending (1 unanswered) · 30m\n Deploy - which target should I use?\n [ staging ]  [ production ]";
  const permission = readFileSync(join(import.meta.dir, "fixtures", "omo-permission-prompt.txt"), "utf8");
  const marked = (text: string) => deps({
    screen: async (key) => (key === "ap-1-1" ? { text, toolQuestion: true as const } : { text: "❯ " }),
  });
  const pending = (await collectPanel(marked(dialog), true)).lanes[0]!;
  expect([pending.asking, pending.questionInForm, "question" in pending]).toEqual([true, true, false]);
  expect(pending.screen).toEqual({ text: dialog });
  // A selection list has no form card, so its prompt is still sent.
  const selection = (await collectPanel(marked(permission), true)).lanes[0]!;
  expect(["questionInForm" in selection, selection.question?.options]).toEqual([false, expect.arrayContaining(["Allow once"])]);
});

test("only a lane with an owner/name repo links its pull request", async () => {
  const snapshot = await collectPanel(deps({
    status: async () => ({
      ...status,
      lanes: [
        { key: "ap-1-1", ageMin: 1, machine: "local", repo: "o/r", pr: 7 },
        { key: "ap-2-1", ageMin: 1, machine: "local", repo: "some-worktree", pr: 8 },
      ],
    }),
  }), false);
  expect(snapshot.lanes.map((lane) => [lane.key, lane.prUrl])).toEqual([
    ["ap-1-1", "https://github.com/o/r/pull/7"],
    ["ap-2-1", undefined],
  ]);
});

test("an unwatched snapshot carries the cached quota without a live read, reads no screen, and has no quota with nothing cached", async () => {
  let reads = 0;
  const cachedRead = await quota(AbortSignal.timeout(1000));
  const watched = await collectPanel(deps(), true);
  const unwatched = (cachedQuota: StatusPanelDeps["cachedQuota"]) => collectPanel(deps({
    quota: async (signal) => { reads += 1; return quota(signal); },
    cachedQuota,
    screen: async () => { reads += 1; return { text: "" }; },
  }), false);
  const snapshot = await unwatched(() => cachedRead);
  expect(reads).toBe(0);
  expect(snapshot.quota).toEqual(watched.quota);
  expect(snapshot.lanes.map((lane) => lane.screen)).toEqual([null, null]);
  expect(snapshot.status).toEqual([statusText(status)]);
  expect((await unwatched(() => undefined)).quota).toBeNull();
  expect(reads).toBe(0);
});

test("a failed quota read or screen is shown as its error, not dropped", async () => {
  const snapshot = await collectPanel(deps({
    quota: async () => { throw new Error("usage endpoint down"); },
    screen: async (key) => { if (key === "ap-2-1") throw new Error("RUNNER_UNAVAILABLE runner=mac-mini"); return { text: "ok" }; },
  }), true);
  expect(snapshot.quota).toEqual({ error: "usage endpoint down" });
  expect(snapshot.lanes.map((lane) => lane.screen)).toEqual([{ text: "ok" }, { error: "RUNNER_UNAVAILABLE runner=mac-mini" }]);
});

const run = (state: string): SupervisorDagRun => ({
  runId: "dag_1", name: "probe", status: "running", createdAt: "2026-10-21T00:50:00.000Z", updatedAt: "2026-10-21T00:53:00.000Z",
  counts: { total: 1, [state]: 1 }, nodes: [{ id: "a", state, dependsOn: [], attempt: 1 }], waves: [["a"]],
});

test("a watched snapshot carries each listed lane's dag, a done-claimed one included (none as null, a failed read as its error); an unwatched one reads none", async () => {
  const reads: string[] = [];
  const dag: StatusPanelDeps["dag"] = async (key) => {
    reads.push(key);
    if (key === "ap-2-1") throw new Error("RUNNER_UNAVAILABLE runner=mac-mini");
    if (key === "ap-3-1") return { at: AT, runs: [run("completed")] };
    return key === "ap-1-1" ? { at: AT, runs: [run("running")] } : undefined;
  };
  const withOther = async (): Promise<Status> => ({
    ...status,
    lanes: [...status.lanes, { key: "ap-4-1", ageMin: 1, machine: "local" }],
    otherLanes: [{ key: "ap-3-1", ageMin: 50, machine: "local", status: "done-claimed" }],
  });
  const watched = await collectPanel(deps({ status: withOther, dag }), true);
  expect(watched.lanes.map((lane) => [lane.key, lane.dag])).toEqual([
    ["ap-1-1", { at: AT, runs: [run("running")] }],
    ["ap-2-1", { error: "RUNNER_UNAVAILABLE runner=mac-mini" }],
    ["ap-4-1", null],
    ["ap-3-1", { at: AT, runs: [run("completed")] }],
  ]);
  expect(watched.lanes.map((lane) => lane.screen === null)).toEqual([false, false, false, true]);
  expect(reads).toEqual(["ap-1-1", "ap-2-1", "ap-4-1", "ap-3-1"]);
  const unwatched = await collectPanel(deps({ status: withOther, dag }), false);
  expect(unwatched.lanes.map((lane) => lane.dag)).toEqual([null, null, null, null]);
  expect(reads).toHaveLength(4);
  expect((await collectPanel(deps(), true)).lanes.some((lane) => "dag" in lane)).toBe(false);
});

test("while a panel watches, a done-claimed lane's changed runs are pushed on the next pass too", async () => {
  let now = AT;
  let dag = { at: AT, runs: [run("running")] };
  const server = core(() => 1);
  const withOther = async (): Promise<Status> => ({ ...status, otherLanes: [{ key: "ap-3-1", ageMin: 50, machine: "local", status: "done-claimed" }] });
  const pass = statusPanelPass(deps({ now: () => now, fetch: server.fetch, status: withOther, dag: async (key) => (key === "ap-3-1" ? dag : undefined) }));

  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "PUT"]);
  expect(server.calls[1]?.body?.lanes.find((lane) => lane.key === "ap-3-1")?.dag).toEqual(dag);

  dag = { at: AT + 4_000, runs: [run("running")] };
  now += 1_000;
  await pass();
  expect(server.calls).toHaveLength(2);

  dag = { at: AT + 6_000, runs: [run("completed")] };
  now += 1_000;
  await pass();
  expect(server.calls).toHaveLength(3);
  expect(server.calls[2]?.body?.lanes.find((lane) => lane.key === "ap-3-1")?.dag).toEqual(dag);
});

type Call = { readonly method: string; readonly url: string; readonly auth: string | null; readonly body?: SupervisorStatusSnapshot };

/** A core that answers every call with `watchers()` panels open. */
const core = (watchers: () => number) => {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    calls.push({
      method: init.method ?? "GET", url, auth: headers.get("authorization"),
      ...(typeof init.body === "string" ? { body: JSON.parse(init.body) as SupervisorStatusSnapshot } : {}),
    });
    return Response.json({ watchers: watchers() });
  };
  return { calls, fetch };
};

test("the pass pushes every 30 s while no panel is open, asks between pushes, and pushes full snapshots every 10 s once one is", async () => {
  let now = AT;
  let watchers = 0;
  const server = core(() => watchers);
  const pass = statusPanelPass(deps({ now: () => now, fetch: server.fetch }));

  await pass();
  expect(server.calls).toEqual([expect.objectContaining({ method: "PUT", url: "http://127.0.0.1:47616/mcp/supervisor-status", auth: "Bearer agent" })]);
  expect(server.calls[0]?.body?.quota).toBeNull();

  now += 5_000;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET"]);

  // A panel opens: the next pass hears of it and pushes a full snapshot, since the last push is over 10 s old.
  watchers = 1;
  now += 5_000;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET", "GET", "PUT"]);
  expect(server.calls[3]?.body?.quota).not.toBeNull();
  expect(server.calls[3]?.body?.lanes[0]?.screen).toEqual({ text: "screen of ap-1-1" });

  now += STATUS_PANEL_WATCHED_MS - 1;
  await pass();
  expect(server.calls).toHaveLength(4);
  now += 1;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET", "GET", "PUT", "PUT"]);

  // The panel closed: pushes fall back to every 30 s, with a question in between.
  watchers = 0;
  now += STATUS_PANEL_WATCHED_MS;
  await pass();
  now += STATUS_PANEL_IDLE_MS - 1;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET", "GET", "PUT", "PUT", "PUT", "GET"]);
});

test("a panel that opens gets a full snapshot on the pass that hears of it, from a question or a push's answer", async () => {
  let now = AT;
  let watchers = 0;
  const server = core(() => watchers);
  const pass = statusPanelPass(deps({ now: () => now, fetch: server.fetch }));

  await pass();
  watchers = 1;
  now += 5_000;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET", "PUT"]);
  expect(server.calls[2]?.body?.lanes[0]?.screen).toEqual({ text: "screen of ap-1-1" });

  // The panel closes and another opens while the next unwatched push is under way: its answer brings a full push.
  watchers = 0;
  now += STATUS_PANEL_WATCHED_MS;
  await pass();
  const unwatchedPush = server.calls.length;
  watchers = 1;
  now += STATUS_PANEL_IDLE_MS;
  await pass();
  expect(server.calls.slice(unwatchedPush).map((call) => [call.method, call.body?.lanes[0]?.screen ?? null])).toEqual([
    ["PUT", null],
    ["PUT", { text: "screen of ap-1-1" }],
  ]);
});

test("while a panel watches, a lane's changed runs are pushed on the next pass, ahead of the schedule; a rewrite of the same runs is not", async () => {
  let now = AT;
  let dag = { at: AT, runs: [run("running")] };
  const server = core(() => 1);
  const pass = statusPanelPass(deps({ now: () => now, fetch: server.fetch, dag: async (key) => (key === "ap-1-1" ? dag : undefined) }));

  // The first push hears of the panel and pushes the full snapshot at once.
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "PUT"]);

  dag = { at: AT + 4_000, runs: [run("running")] };
  now += 5_000;
  await pass();
  expect(server.calls).toHaveLength(2);

  dag = { at: AT + 6_000, runs: [run("completed")] };
  now += 1_000;
  await pass();
  expect(server.calls).toHaveLength(3);
  expect(server.calls[2]?.body?.lanes[0]?.dag).toEqual({ at: AT + 6_000, runs: [run("completed")] });

  // A change of the lane's subagents alone is pushed too.
  const tasks = [{ id: "st_1", state: "running" }];
  dag = { at: AT + 7_000, runs: [run("completed")], tasks } as typeof dag;
  now += 1_000;
  await pass();
  expect(server.calls).toHaveLength(4);
  expect(server.calls[3]?.body?.lanes[0]?.dag).toEqual({ at: AT + 7_000, runs: [run("completed")], tasks });

  now += 5_000;
  await pass();
  expect(server.calls).toHaveLength(4);
  now += STATUS_PANEL_WATCHED_MS - 5_000;
  await pass();
  expect(server.calls).toHaveLength(5);
});

test("unwatched passes push changes to the asking set immediately, but not changes in order", async () => {
  let asking: string[] = [];
  const server = core(() => 0);
  const pass = statusPanelPass(deps({
    fetch: server.fetch, asking: async () => asking,
    status: async () => ({ ...status, lanes: status.lanes.map((lane) =>
      asking.includes(lane.key) ? { ...lane, asking: true as const } : lane) }),
  }));
  for (const keys of [[], ["ap-1-1"], ["ap-2-1"], ["ap-1-1", "ap-2-1"], ["ap-2-1", "ap-1-1"], []]) {
    asking = keys;
    await pass();
  }
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "PUT", "PUT", "PUT", "GET", "PUT"]);
  expect(server.calls.map((call) => call.body?.lanes.filter((lane) => lane.asking).map((lane) => lane.key)))
    .toEqual([[], ["ap-1-1"], ["ap-2-1"], ["ap-1-1", "ap-2-1"], undefined, []]);
});

test("a paused lane that works on past its pause, and then stops, is pushed on the next pass", async () => {
  let stillWorking: string[] = [];
  const server = core(() => 0);
  const pass = statusPanelPass(deps({
    fetch: server.fetch, stillWorking: async () => stillWorking,
    status: async () => ({ ...status, otherLanes: [
      { key: "ap-3-1", ageMin: 1, status: "paused", ...(stillWorking.length ? { stillWorking: true as const } : {}) },
    ] }),
  }));
  for (const keys of [[], ["ap-3-1"], ["ap-3-1"], []]) {
    stillWorking = keys;
    await pass();
  }
  expect(server.calls.map((call) => call.body?.lanes.find((lane) => lane.key === "ap-3-1")?.stillWorking))
    .toEqual([undefined, true, undefined, undefined]);
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "PUT", "GET", "PUT"]);
});

test("a runner that joins or leaves is pushed on the next pass, ahead of the schedule", async () => {
  let now = AT;
  let machines = ["local"];
  const server = core(() => 0);
  const pass = statusPanelPass(deps({ now: () => now, fetch: server.fetch, machines: () => machines }));

  await pass();
  now += 5_000;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET"]);

  machines = ["local", "studio"];
  now += 5_000;
  await pass();
  machines = ["local"];
  now += 5_000;
  await pass();
  now += 5_000;
  await pass();
  expect(server.calls.map((call) => call.method)).toEqual(["PUT", "GET", "PUT", "PUT", "GET"]);
});

test("a core that refuses the push is logged once, retried on schedule, and its recovery logged", async () => {
  let now = AT;
  let answer = 404;
  const lines: string[] = [];
  let calls = 0;
  const pass = statusPanelPass(deps({
    now: () => now,
    log: (line) => { lines.push(line); },
    fetch: async () => { calls += 1; return answer === 200 ? Response.json({ watchers: 0 }) : new Response("not here", { status: answer }); },
  }));
  await pass();
  now += STATUS_PANEL_IDLE_MS;
  await pass();
  expect(lines).toEqual(["STATUS_PANEL_PUSH_FAILED http://127.0.0.1:47616/mcp/supervisor-status: HTTP 404: not here"]);
  answer = 200;
  now += STATUS_PANEL_IDLE_MS;
  await pass();
  expect(lines.at(-1)).toBe("STATUS_PANEL_RECOVERED http://127.0.0.1:47616/mcp/supervisor-status");
  expect(calls).toBe(3);
});

test("a missing token file is a logged failure, and nothing is sent", async () => {
  const lines: string[] = [];
  let calls = 0;
  const pass = statusPanelPass(deps({
    endpoint: { url: "http://127.0.0.1:47616", tokenFile: join(tmpdir(), "status-panel-no-such-dir", "mcp-token") },
    log: (line) => { lines.push(line); },
    fetch: async () => { calls += 1; return Response.json({ watchers: 0 }); },
  }));
  await pass();
  expect(calls).toBe(0);
  expect(lines).toEqual([expect.stringContaining("cannot read the token file")]);
});
