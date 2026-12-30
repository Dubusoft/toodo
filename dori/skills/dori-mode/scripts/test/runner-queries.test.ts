import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { LANE_DAG_MAX_BYTES, laneDagFile } from "../src/lane-dag.ts";
import { laneSessionsFile } from "../src/lane-sessions.ts";

import { run as realRun, type Ran, type Runner } from "../src/run.ts";
import { laneOps, webTerminalGone } from "../src/lane-ops.ts";
import { QueryFailed, type RunnerCall } from "../src/runner/call.ts";
import { defaultRunnerDir } from "../src/runner/fs-safety.ts";
import type { RunnerControlBodies } from "../src/runner/protocol.ts";
import { LaneFileError, treeDigest } from "../src/lane-file-contract.ts";
import {
  laneInspect, observeMachine, queryDispatcher, type QueryDeps, queryLaneConversation, queryLaneDag, queryLaneDir, queryProcess, queryScreen, queryStat, SCREEN_MAX_LINES,
  answerQuery,
} from "../src/runner/queries.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { fakeClock, fakeRunner, newWorld } from "./fakes.ts";
import { hcAnswer, newHcWorld } from "./runner-hc-world.ts";

const T0 = 1_800_000_000_000;

test("q.lane.files uses the injected synchronous capture for managed and legacy lanes; unknown or absent readers refuse", async () => {
  const tree = { directories: [], files: [] }, files = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, revision: 1, tree, sha256: treeDigest(tree) };
  const calls: string[] = [];
  const deps = depsOf(fakeRunner(newWorld()), { files: (key) => {
    calls.push(key);
    if (key === "unknown") throw new Error("RUNNER_LANE_UNKNOWN unknown");
    return key === "managed" ? files : undefined;
  } });
  const query = (key: string) => frame("q.lane.files", { qid: "q1", key }) as Parameters<typeof answerQuery>[1];
  expect(await answerQuery(deps, query("managed"))).toEqual({ files });
  expect(await answerQuery(deps, query("legacy"))).toEqual({});
  await expect(answerQuery(deps, query("unknown"))).rejects.toThrow("RUNNER_LANE_UNKNOWN");
  await expect(answerQuery({ ...deps, files: undefined }, query("managed"))).rejects.toThrow("RUNNER_QUERY_UNSUPPORTED");
  expect(calls).toEqual(["managed", "legacy", "unknown"]);
});

test("q.lane.files preserves complete typed errors and sizes the complete successful q.result", async () => {
  const detail = "unsafe " + "x".repeat(500);
  let reply: (body: RunnerControlBodies["q.result"]) => void = () => {};
  const ask = (files: NonNullable<QueryDeps["files"]>, qid = "q") => new Promise<RunnerControlBodies["q.result"]>((resolve) => {
    reply = resolve;
    queryDispatcher({ ...depsOf(fakeRunner(newWorld())), files, policy: { jobs: "allow" }, log: () => {}, reply: (body) => reply(body) })(frame("q.lane.files", { qid, key: "lane-a" }));
  });
  expect(await ask(() => { throw new LaneFileError("LANE_REPORT_UNSAFE", "lane-a", detail); })).toEqual({
    qid: "q", ok: false, detail: `LANE_REPORT_UNSAFE lane-a: ${detail}`,
  });
  const tree = { directories: [], files: [] }, files = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, revision: 1, tree, sha256: treeDigest(tree) };
  expect((await ask(() => files, "x".repeat(786432))).detail).toStartWith("LANE_FILES_FRAME_TOO_LARGE lane-a:");
});

test("q.lane.dag reads the lane's DAG file; a missing, malformed or oversized file is no dag, and a bad key is refused", async () => {
  const home = mkdtempSync(`${tmpdir()}/lane-dag-`);
  const put = (key: string, text: string) => {
    mkdirSync(dirname(laneDagFile(key, home)), { recursive: true });
    writeFileSync(laneDagFile(key, home), text);
  };
  const run = {
    runId: "dag_1", name: "probe", status: "completed", createdAt: "2026-12-08T01:06:13.112Z", updatedAt: "2026-12-08T01:06:43.464Z",
    completedAt: "2026-12-08T01:06:43.464Z", counts: { total: 1, completed: 1 },
    nodes: [{ id: "a", state: "completed", dependsOn: [], attempt: 1 }], waves: [["a"]],
  };
  put("lane-a", JSON.stringify({ v: 1, session: "s1", at: T0, runs: [run] }));
  put("lane-b", "{not json");
  put("lane-c", JSON.stringify({ v: 2, session: "s1", at: T0, runs: [] }));
  put("lane-d", JSON.stringify({ v: 1, session: "s1", at: T0, runs: [], pad: "x".repeat(LANE_DAG_MAX_BYTES) }));
  expect(await queryLaneDag({ home }, { key: "lane-a" })).toEqual({ dag: { at: T0, runs: [run] } });
  for (const key of ["lane-missing", "lane-b", "lane-c", "lane-d"]) expect(await queryLaneDag({ home }, { key })).toEqual({});
  await expect(queryLaneDag({ home }, { key: "../lane-a" })).rejects.toThrow("RUNNER_LANE_KEY_INVALID");
  expect(await answerQuery(depsOf(fakeRunner(newWorld()), { home }), frame("q.lane.dag", { qid: "q1", key: "lane-a" }) as Parameters<typeof answerQuery>[1]))
    .toEqual({ dag: { at: T0, runs: [run] } });
});

test("q.lane.dir lists one folder of the lane's working folder without hidden, git-ignored or outside entries", async () => {
  mkdirSync("/tmp/ap-2790-1", { recursive: true });
  const cwd = mkdtempSync("/tmp/ap-2790-1/lane-dir-");
  expect((await realRun(["git", "init", "-q", cwd])).code).toBe(0);
  for (const [path, text] of [[".gitignore", "dist/\n*.log\n"], ["src/a.ts", ""], ["README.md", ""], [".hidden", ""], ["dist/x.js", ""], ["b.log", ""]]) {
    mkdirSync(dirname(`${cwd}/${path}`), { recursive: true });
    writeFileSync(`${cwd}/${path}`, text!);
  }
  symlinkSync("/tmp", `${cwd}/outside`);
  symlinkSync(`${cwd}/src`, `${cwd}/lib`);
  const deps = { run: realRun, lane: (key: string) => (key === "lane-a" ? { cwd } : key === "lane-b" ? {} : undefined) };
  expect(await queryLaneDir(deps, { key: "lane-a", path: "" }))
    .toEqual({ entries: [{ name: "lib", dir: true }, { name: "src", dir: true }, { name: "README.md" }], more: false });
  expect(await queryLaneDir(deps, { key: "lane-a", path: "src" })).toEqual({ entries: [{ name: "a.ts" }], more: false });
  expect(await queryLaneDir(deps, { key: "lane-a", path: "lib" })).toEqual({ entries: [{ name: "a.ts" }], more: false });
  await expect(queryLaneDir(deps, { key: "lane-a", path: "../x" })).rejects.toThrow(/^RUNNER_LANE_DIR_INVALID /);
  for (const path of ["missing", "README.md", "outside"]) {
    await expect(queryLaneDir(deps, { key: "lane-a", path })).rejects.toThrow(/^RUNNER_LANE_DIR_NOT_FOUND /);
  }
  await expect(queryLaneDir(deps, { key: "lane-b", path: "" })).rejects.toThrow("RUNNER_LANE_DIR lane-b has no working folder");
  await expect(queryLaneDir(deps, { key: "lane-c", path: "" })).rejects.toThrow("RUNNER_LANE_DIR lane-c is not a lane this runner holds");
  await expect(queryLaneDir(deps, { key: "../lane-a", path: "" })).rejects.toThrow("RUNNER_LANE_KEY_INVALID");
});

test("q.lane.dir keeps every visible entry where git cannot say what it ignores", async () => {
  mkdirSync("/tmp/ap-2790-1", { recursive: true });
  const cwd = mkdtempSync("/tmp/ap-2790-1/lane-dir-plain-");
  writeFileSync(`${cwd}/.gitignore`, "*.log\n");
  writeFileSync(`${cwd}/b.log`, "");
  mkdirSync(`${cwd}/dist`);
  const deps = { run: (async () => ({ code: 128, out: "", err: "fatal: not a git repository" })) as Runner, lane: () => ({ cwd }) };
  expect(await queryLaneDir(deps, { key: "lane-a", path: "" })).toEqual({ entries: [{ name: "dist", dir: true }, { name: "b.log" }], more: false });
});

const inspectWorld = () => {
  const w = newWorld();
  w.panes = [{ pane_id: "hc:t1", workspace_id: "", agent: "omo", agent_status: "working", cwd: "/repo" }];
  w.dirty = " M src/a.ts\n";
  w.aheadCount = "3";
  return w;
};

const depsOf = (run: Runner, over: Partial<QueryDeps> = {}): QueryDeps => ({
  run, home: "/home/test", clock: fakeClock(T0), lane: (key) => (key === "demo-lane" ? { pane: "hc:t1", cwd: "/repo" } : undefined), exists: () => true, ...over,
});

test("laneInspect uses the lane identity guard before reading processes or resolving sessions", async () => {
  const w = inspectWorld();
  const got = await laneInspect(depsOf(fakeRunner(w), { currentPane: async () => undefined }), { key: "demo-lane", session: true });
  expect(got.status).toBe("missing");
  expect(got.pane).toBeUndefined();
  expect(got.process).toBeUndefined();
  expect(got.session).toEqual({ id: "", via: "none" });
  expect(w.calls.some((a) => a[0] === "ps")).toBe(false);
});

test("laneInspect({git:true, done}) returns the worktrees with dirty/ahead and the Done checks", async () => {
  const w = inspectWorld();
  const home = mkdtempSync(join(realpathSync(tmpdir()), "lane-inspect-"));
  try {
    mkdirSync(defaultRunnerDir(home), { recursive: true });
    const repo = join(home, "repo");
    const wt = join(home, "demo-lane");
    const git = async (...args: string[]) => {
      const r = await realRun(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
      expect(r.code, r.err).toBe(0);
      return r.out.trim();
    };
    await git("init", "-q", "-b", "main", repo);
    await git("-C", repo, "commit", "-qm", "one", "--allow-empty");
    await git("-C", repo, "worktree", "add", "-q", "-b", "demo-lane", wt);
    for (const n of ["two", "three"]) await git("-C", wt, "commit", "-qm", n, "--allow-empty");
    const head = await git("-C", wt, "rev-parse", "HEAD");
    writeFileSync(join(wt, "a.ts"), "work");
    const run: Runner = (argv, opts) => {
      if (argv[0] !== "git") return fakeRunner(w)(argv, opts);
      w.calls.push([...argv]);
      return realRun(argv, opts);
    };
    const deps = depsOf(run, { home, lane: () => ({ pane: "hc:t1", cwd: repo }) });
    const got = await laneInspect(deps, { key: "demo-lane", git: true, roots: [repo], done: "merged o/r#1; closed o/r#2" });
    expect(got.status).toBe("working");
    expect(got.pane?.pane_id).toBe("hc:t1");
    expect(got.cwd).toBe(repo);
    expect(got.cwdExists).toBe(true);
    expect(got.git?.worktrees).toEqual([{ path: wt, branch: "demo-lane", head, exists: true, dirty: true, ahead: 3 }]);
    expect(got.done).toEqual({
      cwd: repo, fallback: false,
      checks: ["merged o/r#1", "closed o/r#2"].map((signal) => ({ signal, ok: false,
        detail: "GitHub signals are checked by the supervisor, not the runner",
        error: "GitHub signals are checked by the supervisor, not the runner" })),
    });
    expect(w.calls.some((c) => c.includes("status") && c.includes("--untracked-files=normal"))).toBe(true);
    expect(w.calls.some((c) => c[0] === "gh")).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30_000);

test("laneInspect runs Done checks in doneCwd when the lane cwd is gone (fallback), and with no record reads missing", async () => {
  const w = inspectWorld();
  const cwds: (string | undefined)[] = [];
  const run: Runner = async (argv, opts) => { cwds.push(opts?.cwd); return fakeRunner(w)(argv, opts); };
  const got = await laneInspect(depsOf(run, { exists: (p) => p !== "/repo" }), { key: "demo-lane", done: 'command ["true"]', doneCwd: "/lead" });
  expect(got.cwdExists).toBe(false);
  expect(got.done?.cwd).toBe("/lead");
  expect(got.done?.fallback).toBe(true);
  expect(cwds).toContain("/lead");
  const none = await laneInspect(depsOf(fakeRunner(w)), { key: "unknown", cwd: "/repo", done: "closed o/r#2", doneCwd: "/lead" });
  expect(none.status).toBe("missing");
  expect(none.pane).toBeUndefined();
  expect(none.done?.cwd).toBe("/repo");
  expect(none.done?.fallback).toBe(false);
  expect(none.git).toBeUndefined();
});

test("laneInspect session: resolveSession on this host from the pane's shell", async () => {
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", shellPid: 10 }];
  const run: Runner = async (argv): Promise<Ran> => {
    if (argv.join(" ") === "ps -A -o pid=,ppid=,command=") return { code: 0, out: "10 1 bash\n11 10 node senpi/dist/bundle/cli.js --session 11111111-2222-3333-4444-555555555555\n", err: "" };
    return hcAnswer(world, argv) ?? { code: 1, out: "", err: `unexpected ${argv.join(" ")}` };
  };
  const got = await laneInspect(depsOf(run), { key: "demo-lane", session: true, sessionsDir: "/s" });
  expect(got.status).toBe("idle");
  expect(got.process).toEqual({ shell_pid: 10, foreground_processes: [] });
  expect(got.session).toEqual({ id: "11111111-2222-3333-4444-555555555555", via: "argv" });
});

test("laneInspect session on Windows, where no ps lists the pane's tree, is the lane's session file written since launch", async () => {
  const session = "11111111-2222-3333-4444-555555555555";
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", shellPid: 10 }];
  const run: Runner = async (argv): Promise<Ran> => {
    if (argv[0] === "ps") return { code: 127, out: "", err: 'Executable not found in $PATH: "ps"' };
    return hcAnswer(world, argv) ?? { code: 1, out: "", err: `unexpected ${argv.join(" ")}` };
  };
  for (const [os, writtenAt, want] of [
    ["win32", T0 + 1_000, { id: session, via: "session-file" }], ["win32", T0 - 1_000, { id: "", via: "none" }],
    ["linux", T0 + 1_000, { id: "", via: "none" }],
  ] as const) {
    const sessionsDir = mkdtempSync(join(tmpdir(), "lane-inspect-sessions-"));
    const dir = sessionDirFor(sessionsDir, "/repo");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `2027-01-15T08-00-00-000Z_${session}.jsonl`);
    writeFileSync(file, "{}\n");
    utimesSync(file, writtenAt / 1000, writtenAt / 1000);
    const deps = depsOf(run, { os, lane: (key) => (key === "demo-lane" ? { pane: "hc:t1", cwd: "/repo", startedAt: T0 } : undefined) });
    expect((await laneInspect(deps, { key: "demo-lane", session: true, sessionsDir })).session).toEqual(want);
  }
});

test("q.lane.conversation on Windows resolves a live lane's session from Win32_Process and runs no ps", async () => {
  const session = "11111111-2222-3333-4444-555555555555";
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", shellPid: 10 }];
  const calls: string[][] = [];
  const run: Runner = async (argv): Promise<Ran> => {
    calls.push([...argv]);
    if (argv[0] === "ps") return { code: 127, out: "", err: 'Executable not found in $PATH: "ps"' };
    if (argv[0] === "powershell.exe" && argv.at(-1)?.startsWith("Get-CimInstance Win32_Process")) {
      return { code: 0, out: `10 1 pwsh.exe\r\n11 10 omo.exe --session-id ${session} --model m1\r\n`, err: "" };
    }
    if (argv[0] === "omo") return { code: 0, out: JSON.stringify({ kind: "ok", thread: session, items: [], truncated: false, state: "idle" }), err: "" };
    return hcAnswer(world, argv) ?? { code: 1, out: "", err: `unexpected ${argv.join(" ")}` };
  };
  const sessionsDir = mkdtempSync(join(tmpdir(), "lane-conversation-sessions-"));
  const lane = (key: string) => (key === "demo-lane" ? { pane: "hc:t1", cwd: "/repo", startedAt: T0 } : undefined);
  const got = await queryLaneConversation({ run, lane, sessionsDir, os: "win32" }, { key: "demo-lane" });
  expect(got.entries).toEqual([]);
  // A closed lane reads its session file alone and never runs omo; this one was found live and read through omo.
  const omo = calls.find((c) => c[0] === "omo");
  expect(omo?.join(" ")).toContain(session);
  expect(calls.some((c) => c[0] === "powershell.exe")).toBe(true);
  expect(calls.some((c) => c[0] === "ps")).toBe(false);
});

test("a live lane's conversation and inspection are of the session its terminal switched to, wherever its file lies", async () => {
  const [launched, resumed] = ["11111111-2222-3333-4444-555555555555", "11111111-2222-3333-4444-666666666666"];
  const home = mkdtempSync(join(tmpdir(), "lane-switched-"));
  try {
    const sessionsDir = join(home, "sessions");
    const dir = sessionDirFor(sessionsDir, "/elsewhere");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `2027-01-15T08-00-00-000Z_${resumed}.jsonl`), "{}\n");
    const world = newHcWorld();
    world.panes = [{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", shellPid: 10 }];
    const run: Runner = async (argv): Promise<Ran> => {
      if (argv.join(" ") === "ps -A -o pid=,ppid=,command=") return { code: 0, out: `10 1 bash\n11 10 omo --session ${launched}\n`, err: "" };
      if (argv[0] === "omo") return { code: 0, out: JSON.stringify({ kind: "ok", thread: resumed, items: [], truncated: false, state: "idle" }), err: "" };
      return hcAnswer(world, argv) ?? { code: 1, out: "", err: `unexpected ${argv.join(" ")}` };
    };
    const files: string[] = [];
    const sessionFiles: NonNullable<QueryDeps["sessionFiles"]> = { read: async (from, id) => { files.push(join(from, id)); return undefined; } };
    const lane = () => ({ pane: "hc:t1", cwd: "/repo", startedAt: T0 });
    const deps = depsOf(run, { home, sessionsDir, lane, sessionFiles });
    const ask = { key: "demo-lane", sessionId: true };
    expect((await queryLaneConversation(deps, ask)).session).toBe(launched);
    const list = laneSessionsFile("demo-lane", home);
    mkdirSync(dirname(list), { recursive: true });
    writeFileSync(list, `${JSON.stringify({ session: launched, at: T0 })}\n${JSON.stringify({ session: resumed, at: T0 + 1 })}\n`);
    expect((await queryLaneConversation(deps, ask)).session).toBe(resumed);
    expect(await queryLaneConversation(deps, { key: "demo-lane" })).not.toHaveProperty("session");
    expect(files.at(-1)).toBe(join(dir, resumed));
    expect((await laneInspect(deps, { key: "demo-lane", session: true })).session).toEqual({ id: resumed, via: "lane-list" });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("q.screen caps lines and picks the source; q.process and q.stat", async () => {
  const world = newHcWorld();
  world.screen = "hello";
  const calls: string[][] = [];
  const run: Runner = async (argv) => { calls.push([...argv]); return hcAnswer(world, argv) ?? { code: 1, out: "", err: "unexpected" }; };
  expect(await queryScreen({ run }, { pane: "hc:t1", lines: 5000, source: "recent" })).toEqual({ text: "hello" });
  expect(calls.at(-1)).toEqual(["hc", "--json", "read", "t1", "--lines", String(SCREEN_MAX_LINES)]);
  await queryScreen({ run }, { pane: "hc:t1", lines: 10, source: "visible" });
  expect(calls.at(-1)).toEqual(["hc", "--json", "read", "t1"]);
  const failing: Runner = async () => ({ code: 1, out: "", err: "no such pane" });
  expect(await queryProcess({ run: failing }, { pane: "hc:t1" })).toEqual({ error: "no such pane" });
  expect(queryStat({ exists: (p) => p === "/a" }, { paths: ["/a", "/b"] })).toEqual({ exists: [true, false] });
});

test("q.screen marks a pane whose lane waits on a question tool call, and only that pane", async () => {
  const world = newHcWorld();
  world.screen = "dialog";
  const run: Runner = async (argv) => hcAnswer(world, argv) ?? { code: 1, out: "", err: "unexpected" };
  const deps = { run, toolQuestion: (pane: string) => pane === "hc:t1" };
  expect(await queryScreen(deps, { pane: "hc:t1", lines: 10, source: "recent" })).toEqual({ text: "dialog", toolQuestion: true });
  expect(await queryScreen(deps, { pane: "hc:t2", lines: 10, source: "recent" })).toEqual({ text: "dialog" });
});

test("observeMachine fills the pane count from the pane list, -1 when it is unreadable", async () => {
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1" }, { pane_id: "hc:t2" }];
  const run: Runner = async (argv) => (argv[0] === "df" ? { code: 0, out: "Filesystem 1K-blocks Used Available\n/dev/x 100 50 10485760", err: "" } : hcAnswer(world, argv) ?? { code: 1, out: "", err: "unexpected" });
  const mem = async () => "MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n";
  const got = await observeMachine(depsOf(run, { os: "linux", readMemInfo: mem }));
  expect(got.os).toBe("linux");
  expect(got.sampledAt).toBe(T0);
  expect(got.panes.map((p) => p.pane_id)).toEqual(["hc:t1", "hc:t2"]);
  expect(got.sample.panes).toBe(2);
  expect(got.sample.diskFreeGb).toBe(10);
  if (process.platform === "linux") expect(got.sample.memFreePct).toBe(25);
  const down: Runner = async (argv, opts) => (argv[0] === "hc" ? { code: 1, out: "", err: "hc down" } : run(argv, opts));
  const blind = await observeMachine(depsOf(down, { os: "linux", readMemInfo: mem }));
  expect(blind.panes).toEqual([]);
  expect(blind.sample.panes).toBe(-1);
  expect("guard" in got).toBe(false);
});

test("observeMachine reports hc's and omo's versions only when the query asks for tools, null for a missing tool", async () => {
  const world = newHcWorld();
  const versions = (omo: Ran): Runner => async (argv) => {
    if (argv[0] === "df") return { code: 0, out: "Filesystem 1K-blocks Used Available\n/dev/x 100 50 10485760", err: "" };
    if (argv[0] === "hc" && argv[1] === "--version") return { code: 0, out: "hc 0.1.22\n", err: "" };
    if (argv[0] === "omo") return omo;
    return hcAnswer(world, argv) ?? { code: 1, out: "", err: "unexpected" };
  };
  const mem = async () => "MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n";
  const installed = versions({ code: 0, out: "omo 5.1.84 (engine: senpi 2026.11.23; scheme nodef)\n", err: "" });
  expect((await observeMachine(depsOf(installed, { os: "linux", readMemInfo: mem }), { tools: true })).tools).toEqual({ hc: "0.1.22", omo: "5.1.84" });
  expect("tools" in (await observeMachine(depsOf(installed, { os: "linux", readMemInfo: mem })))).toBe(false);
  const missing = versions({ code: 127, out: "", err: "omo: not found" });
  expect((await observeMachine(depsOf(missing, { os: "linux", readMemInfo: mem }), { tools: true })).tools).toEqual({ hc: "0.1.22", omo: null });
  const jobs = { read: () => { throw new Error("no job"); } };
  const withJobs = await observeMachine(depsOf(installed, { os: "win32", readMemInfo: mem, toolJobs: jobs }), { tools: true });
  expect(withJobs).toMatchObject({ toolJobs: true, windowsToolJobs: true });
  const asked = await observeMachine(depsOf(installed, { os: "win32", readMemInfo: mem, toolJobs: jobs }));
  expect("toolJobs" in asked || "windowsToolJobs" in asked).toBe(false);
});

test("q.machine.observe reports the guard thresholds runner-config.json sets (policy.guard), none when it sets none, and the agent profiles", async () => {
  const w = newWorld();
  const run: Runner = async (argv, opts) => (argv[0] === "df" ? { code: 0, out: "Filesystem 1K-blocks Used Available\n/dev/x 100 50 10485760", err: "" } : fakeRunner(w)(argv, opts));
  const mem = async () => "MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n";
  const ask = async (guard?: { readonly panesMax: number }, agents?: Record<string, readonly string[]>) => {
    const replies: RunnerControlBodies["q.result"][] = [];
    let settle: () => void = () => {};
    const answered = new Promise<void>((r) => { settle = r; });
    queryDispatcher({
      ...depsOf(run, { os: "linux", readMemInfo: mem }), policy: { jobs: "allow", ...(guard ? { guard } : {}), ...(agents ? { agents } : {}) },
      reply: (body) => { replies.push(body); settle(); }, log: () => {},
    })(frame("q.machine.observe", { qid: "m1" }));
    await answered;
    return replies[0]?.result as { guard?: object; profiles?: string[] };
  };
  expect((await ask({ panesMax: 6 })).guard).toEqual({ panesMax: 6 });
  expect("guard" in (await ask())).toBe(false);
  // The policy's agent profile names, which review placement reads; absent without a policy `agents`.
  expect((await ask(undefined, { default: ["pi"], sandboxed: ["lane-sandbox", "pi"] })).profiles).toEqual(["default", "sandboxed"]);
  expect("profiles" in (await ask())).toBe(false);
});

// ---------------------------------------------------------------------------------------------------------------

const frame = (type: string, body: object) => ({ v: 1, runner: "local", gen: 1, epoch: 1, type, body });

const dispatch = (run: Runner, jobs: "allow" | "deny" = "allow") => {
  const replies: RunnerControlBodies["q.result"][] = [];
  const logs: string[] = [];
  let settle: () => void = () => {};
  let next = new Promise<void>((r) => { settle = r; });
  const d = queryDispatcher({
    ...depsOf(run), policy: { jobs },
    reply: (body) => { replies.push(body); settle(); next = new Promise<void>((r) => { settle = r; }); },
    log: (line) => { logs.push(line); },
  });
  return { d, replies, logs, answered: () => next };
};

test("queryDispatcher answers each query with one q.result carrying its qid", async () => {
  const w = inspectWorld();
  const t = dispatch(fakeRunner(w));
  const answered = t.answered();
  t.d(frame("q.panes", { qid: "q1" }));
  await answered;
  expect(t.replies).toHaveLength(1);
  expect(t.replies[0]?.qid).toBe("q1");
  expect(t.replies[0]?.ok).toBe(true);
  expect((t.replies[0]?.result as { panes: { pane_id: string }[] }).panes[0]?.pane_id).toBe("hc:t1");
});

test("only a terminal the runner proved gone reads as an ended agent; a pane list it could not read does not", async () => {
  let listing: Ran = { code: 0, out: JSON.stringify({ terminals: [] }), err: "" };
  const query: RunnerCall["query"] = (label, type, body) => new Promise((resolve, reject) => {
    queryDispatcher({
      ...depsOf(async () => listing), policy: { jobs: "allow" }, log: () => {},
      lane: () => ({ pane: "hc:t1", gen: 1, webManual: true }), currentPane: async () => undefined,
      reply: (r) => { if (r.ok) resolve(r.result as never); else reject(new QueryFailed(label, r.detail)); },
    })(frame(type, { qid: "q1", ...body }));
  });
  const ops = laneOps({ call: async () => { throw new Error("unused"); }, query, connected: () => true }, { now: () => T0 });
  const failure = () => ops.webTerminal({ key: "wm-1" }, "hc:t1").then(() => undefined, (e: unknown) => e);
  const gone = await failure();
  expect(webTerminalGone(gone, "wm-1")).toBe(true);
  expect(webTerminalGone(gone, "wm-10")).toBe(false);
  listing = { code: 1, out: "", err: "hc down" };
  expect(webTerminalGone(await failure(), "wm-1")).toBe(false);
});

test("queryDispatcher: a failed read is ok:false with its error; jobs deny refuses an inspect with done; no qid is dropped", async () => {
  const down: Runner = async () => ({ code: 1, out: "", err: "hc down" });
  const t = dispatch(down, "deny");
  const failed = t.answered();
  t.d(frame("q.panes", { qid: "q2" }));
  await failed;
  expect(t.replies[0]).toEqual({ qid: "q2", ok: false, detail: "RUNNER_QUERY_FAILED q.panes hc ls failed: hc down" });
  t.d(frame("q.lane.inspect", { qid: "q3", key: "demo-lane", done: "closed o/r#1" }));
  expect(t.replies[1]).toEqual({ qid: "q3", ok: false, detail: "RUNNER_CMD_REJECTED jobs-denied" });
  t.d(frame("q.screen", { qid: "q4", pane: "p1", lines: 5, source: "sideways" }));
  expect(t.replies[2]).toEqual({ qid: "q4", ok: false, detail: "RUNNER_CMD_REJECTED field-type" });
  t.d(frame("q.panes", {}));
  t.d(frame("hello.ok", { proto: 3, epoch: 1, eventAck: 0 }));
  expect(t.replies).toHaveLength(3);
  expect(t.logs.some((l) => l.startsWith("RUNNER_QUERY_DROPPED type=q.panes"))).toBe(true);
});
