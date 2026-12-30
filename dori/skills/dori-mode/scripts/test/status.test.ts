import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { defaultConfig } from "../src/config.ts";
import { writeGatewayStatus } from "../src/gateway-status.ts";
import { pendingLeadRestart } from "../src/lead-restart.ts";
import { Registry } from "../src/registry.ts";
import type { Ran } from "../src/run.ts";
import { resolveEventPolicy } from "../src/event-policy.ts";
import { SqliteLaneReports } from "../src/lane-report-store.ts";
import { convertJsonStore } from "../src/store-import.ts";
import { importDecisions, type OwnerDecision } from "../src/decision-store.ts";
import { openStateDb } from "../src/store.ts";
import { importWaits } from "../src/waits.ts";
import { HUB_FILE, RunnerHub } from "../src/runner/hub.ts";
import { healthPath } from "../src/runner/health.ts";
import { collectStatus, runnerViews, statusJson, statusText, waitFireMs, type Status, type StatusDeps } from "../src/status.ts";
import { unsandboxedReason } from "../src/runner-sandbox.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { fakeClock, storePath, withState, writeJournal, writeWakes } from "./fakes.ts";
import { builtInTunables } from "../src/tunables.ts";

const OPENED = "2026-10-19T00:00:00.000Z";
const NOW = Date.parse(OPENED) + 90 * 60_000;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
type FakePane = { readonly pane_id: string; readonly agent?: string; readonly agent_status?: string; readonly cwd?: string };
/** A pane as hc answers `ls`/`get` for it. */
const terminal = (p: FakePane) => ({ address: p.pane_id.slice("hc:".length), state: "live", ...(p.cwd ? { cwd: p.cwd } : {}), status: p.agent ? { app: p.agent, state: p.agent_status } : null });
let toodoActive = false;
const fixture = async (panes: FakePane[] = [{ pane_id: "hc:t1" }]) => {
  const state = withState();
  cleanups.push(state.done);
  const calls: string[] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => {
    const line = argv.join(" ");
    calls.push(line);
    if (line === "hc --json ls") return ok(JSON.stringify({ terminals: panes.map(terminal) }));
    if (argv[0] === "hc" && argv[2] === "get") {
      const p = panes.find((x) => x.pane_id === `hc:${argv[3]}`);
      return p ? ok(JSON.stringify(terminal(p))) : { code: 1, out: "", err: "no such terminal" };
    }
    if (line.startsWith("systemctl --user is-enabled")) return ok("enabled");
    if (line === "systemctl --user is-active dori-presence.service") return { code: 3, out: "inactive", err: "" };
    if (line === "systemctl --user is-active toodo.service") return toodoActive ? ok("active") : { code: 3, out: "inactive", err: "" };
    if (line.startsWith("systemctl --user is-active")) return ok("active");
    return { code: 127, out: "", err: line };
  };
  const registry = new Registry(state.dir);
  const deps: StatusDeps = { run, clock: fakeClock(NOW), registry, config: { ...defaultConfig("/home/test"), stateDir: state.dir, leadPane: "hc:t1", displayTimeZone: "Asia/Seoul" }, tunables: builtInTunables("/home/test") };
  return { deps, registry, calls, dir: state.dir };
};
const lane = (key: string, extra: Record<string, unknown> = {}) => ({ key, title: key, thread: "none", brief: "/b", done: "d", openedAt: OPENED, ...extra });

test("a lane's Toodo task shows in status --json and on its status line; a lane without one shows none", async () => {
  const f = await fixture();
  await f.registry.write(lane("linked", { task: 949 }));
  await f.registry.write(lane("plain"));
  const s = await collectStatus(f.deps);
  expect(s.lanes.find((l) => l.key === "linked")?.task).toBe(949);
  expect(s.lanes.find((l) => l.key === "plain")).not.toHaveProperty("task");
  const text = statusText(s);
  expect(text).toContain("\n  linked working task=#949 machine=local age=90m");
  expect(text).toContain("\n  plain working machine=local age=90m");
});

test("status says nothing of autopilot while it is on, and shows it paused with its reason while dori autopilot pause is in force", async () => {
  const f = await fixture();
  const on = await collectStatus(f.deps);
  expect(on.autopilot).toEqual({ paused: false });
  expect(statusText(on)).not.toContain("autopilot");
  await Bun.write(join(f.dir, "autopilot-pause.json"), JSON.stringify({ since: "2026-10-21T00:00:00.000Z", reason: "deploy freeze" }));
  const paused = await collectStatus(f.deps);
  expect(paused.autopilot).toEqual({ paused: true, since: "2026-10-21T00:00:00.000Z", reason: "deploy freeze" });
  expect(statusText(paused)).toContain('\nautopilot: paused since=10-21 09:00 KST reason="deploy freeze"\n');
});

test("status lists every lane that is not closed with its status, task and machine", async () => {
  const f = await fixture();
  await f.registry.write(lane("alpha", { model: "m/one", lastProgressPost: "Write the tests" }));
  await f.registry.write(lane("beta", { status: "paused", task: 12, machine: "macbook" }));
  await f.registry.write(lane("delta", { status: "done-claimed", task: 13 }));
  await f.registry.write(lane("echo", { status: "done-claimed", task: 14, claim: { at: new Date(f.deps.clock.now() - 10 * 60_000).toISOString(), evidence: "e", settled: true } }));
  await f.registry.write(lane("foxtrot", { status: "paused", stillWorking: true }));
  await f.registry.write(lane("gamma", { closedAt: OPENED }));
  const s = await collectStatus(f.deps);
  expect(s.lanes).toEqual([{ key: "alpha", model: "m/one", ageMin: 90, progress: "Write the tests", machine: "local" }]);
  const text = statusText(s);
  expect(text).toContain("\nlanes:\n  alpha working machine=local age=90m\n");
  expect(text).toContain("\n  beta paused task=#12 machine=macbook age=90m\n");
  expect(text).toContain("\n  delta done-claimed task=#13 machine=local age=90m\n");
  expect(text).toMatch(/\n {2}echo waiting-for-owner task=#14 machine=local age=90m closes=.* \(in 20m\)\n/);
  expect(text).toContain("\n  foxtrot paused machine=local age=90m still-working\n");
  expect(text).not.toContain("gamma");
});

test("status carries the archived lanes its reader returns, given the open keys, only when one is passed", async () => {
  const f = await fixture();
  await f.registry.write(lane("alpha"));
  await f.registry.write(lane("gamma", { closedAt: OPENED, task: 12 }));
  expect("recentClosed" in (await collectStatus(f.deps))).toBe(false);
  let asked: string[] = [];
  const s = await collectStatus({ ...f.deps, recentClosed: async (open) => { asked = [...open]; return f.registry.archived(); } });
  expect(asked).toEqual(["alpha"]);
  expect(s.recentClosed).toEqual([{ key: "gamma", task: 12, ageMin: 90, machine: "local", closedAt: OPENED }]);
  expect(s.lanes.map((l) => l.key)).toEqual(["alpha"]);
});

test("status lists toodo.service in place of the supervisor unit while it runs the supervisor", async () => {
  toodoActive = true;
  try {
    const s = await collectStatus((await fixture()).deps);
    expect(s.services.map((u) => u.name)).toEqual(["hc-core.service", "toodo.service", "dori-presence.service"]);
  } finally {
    toodoActive = false;
  }
});

test("status lists hc-core and the supervisor, and never reads a herdr unit", async () => {
  const f = await fixture();
  const s = await collectStatus(f.deps);
  expect(s.services.map((u) => u.name)).toEqual(["hc-core.service", "dori-supervisor.service", "dori-presence.service"]);
  expect(f.calls.some((c) => c.includes("herdr"))).toBe(false);
});

test("status shows services, pending waits, watched repos with poll time and failures, and the supervisor heartbeat", async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, "github-repos.json"), JSON.stringify(["o/r"]));
  writeFileSync(join(f.dir, "github-events.json"), JSON.stringify({ repos: { "o/r": { cache: {}, pulls: {}, issues: {} } }, failures: { "o/r": NOW - 20 * 60_000 }, polledAt: NOW - 2 * 60_000 }));
  convertJsonStore(f.dir, NOW, () => () => {});
  const db = openStateDb(f.dir);
  try { importWaits(db, [{ id: "w1", key: "ci-pr-7", until: "merged o/r#7", note: "n", cwd: f.dir, everyMs: 60_000, nextAt: NOW, deadline: NOW + 1 }]); } finally { db.close(); }
  writeGatewayStatus(f.dir, { pid: 1, at: NOW - 4_000 });
  const s = await collectStatus(f.deps);
  const text = statusText(s);
  expect(text).toStartWith("status: problem - github-poll failed: o/r; issue-authors none\nat: 10-19 10:30 KST\nproblems:\n  github-poll o/r failed: 20m ago\n");
  expect(text).toContain('\nwaits:\n  ci-pr-7 until="merged o/r#7" deadline=10-19 10:30 KST (in 0m) note="n"\n');
  expect(text).not.toContain("service");
  expect(s.gateway.state).toBe("live");
  expect(s.waits[0]).toMatchObject({ note: "n" });
  const trusted = statusText(await collectStatus({ ...f.deps, config: { ...f.deps.config, githubIssueAuthors: ["octo-owner", "octo-alt"] } }));
  expect(trusted).toStartWith("status: problem - github-poll failed: o/r\n");
});

test("a stale or missing heartbeat is a problem: the supervisor stopped", async () => {
  const f = await fixture();
  writeGatewayStatus(f.dir, { pid: 1, at: NOW - 5 * 60_000 });
  const s = await collectStatus(f.deps);
  expect(s.gateway.state).toBe("stale");
  expect(statusText(s)).toContain("\n  supervisor-heartbeat stale: stale: last heartbeat 300s ago\n");
});

test("status lists open and answered owner decisions and counts only the ones waiting on the owner as a problem", async () => {
  const f = await fixture();
  const db = openStateDb(f.dir);
  try {
    importDecisions(db, { nextSeq: 3, decisions: [
      { id: "d1", state: "open", blocking: true, task: 889, openedAt: NOW - 2 * 86_400_000 },
      { id: "d2", state: "answered", blocking: false, lane: "alpha", openedAt: NOW - 60_000 },
    ] as unknown as OwnerDecision[] });
  } finally { db.close(); }
  const s = await collectStatus(f.deps);
  expect(s.decisions).toEqual([
    { id: "d1", state: "open", blocking: true, task: 889, since: new Date(NOW - 2 * 86_400_000).toISOString() },
    { id: "d2", state: "answered", blocking: false, lane: "alpha", since: new Date(NOW - 60_000).toISOString() },
  ]);
  const text = statusText(s);
  expect(text.split("\n")[0]).toEndWith("; decision open: d1");
  expect(text).toContain("\ndecisions:\n  d1 open task=#889 age=2d blocking\n  d2 answered lane=alpha age=1m\n");
});

test("lead state reads the session file from the lead's --session-dir, and from the pane cwd without one", async () => {
  const paneCwd = "/home/admin/work/dori";
  const f = await fixture([{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", cwd: paneCwd }]);
  const session = "11111111-1111-4111-8111-111111111111";
  const sessionsDir = join(f.dir, "sessions");
  const launched = join(sessionsDir, "--home-admin-.toodo-dori--");
  const write = (dir: string, tokens: number) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `2026-10-19T01-00-00-000Z_${session}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ message: { usage: { totalTokens: tokens } } })}\n`);
    utimesSync(file, NOW / 1000, NOW / 1000);
  };
  write(launched, 1234);
  write(sessionDirFor(sessionsDir, paneCwd), 7);
  const lead = async (flags: string) => (await collectStatus({
    ...f.deps,
    tunables: { ...f.deps.tunables, sessionsDir },
    run: async (argv) => {
      if (argv[0] === "hc" && argv[2] === "get") return ok(JSON.stringify({ ...terminal({ pane_id: "hc:t1", agent: "omo", agent_status: "idle", cwd: paneCwd }), pid: 10 }));
      if (argv[0] === "ps" && argv[1] === "-A") return ok(`101 10 /usr/bin/omo --session-id ${session}${flags}`);
      return f.deps.run(argv);
    },
  })).lead;
  expect(await lead(` --session-dir ${launched}`)).toMatchObject({ state: "warm", tokens: 1234 });
  expect(await lead("")).toMatchObject({ state: "warm", tokens: 7 });
});

test("lead state on Windows, where no ps lists the pane's tree, reads the newest session file in the pane cwd's directory", async () => {
  const paneCwd = "C:\\Users\\admin\\work\\dori";
  const f = await fixture([{ pane_id: "hc:t1", agent: "omo", agent_status: "idle", cwd: paneCwd }]);
  const sessionsDir = join(f.dir, "sessions");
  const dir = sessionDirFor(sessionsDir, paneCwd);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "2026-10-19T01-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl");
  writeFileSync(file, `${JSON.stringify({ message: { usage: { totalTokens: 42 } } })}\n`);
  utimesSync(file, NOW / 1000, NOW / 1000);
  // The fixture answers ps with exit 127, as a Windows host without ps does.
  const lead = async (platform: string) => (await collectStatus({ ...f.deps, platform, tunables: { ...f.deps.tunables, sessionsDir } })).lead;
  expect(await lead("win32")).toMatchObject({ state: "warm", tokens: 42 });
  expect(await lead("linux")).toMatchObject({ state: "unknown", note: "cannot resolve the lead session" });
});

test("lead state: missing pane, and a pane with no agent is cold; cap and ttl come from config", async () => {
  const missing = await fixture([]);
  expect((await collectStatus(missing.deps)).lead).toMatchObject({ pane: "hc:t1", state: "missing", cacheTtlMin: 5, capTokens: 250_000 });
  const bare = await fixture();
  const s = await collectStatus(bare.deps);
  expect(s.lead.state).toBe("cold");
  expect(statusText(s)).toContain("\nlead: cold agent=none\n");
});

test("status --json shape round-trips and an empty state dir needs no files and creates none", async () => {
  const f = await fixture();
  const s = await collectStatus(f.deps);
  expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  expect(s).toMatchObject({ lanes: [], waits: [], github: { repos: [], failures: [] }, gateway: { state: "missing" } });
  expect(s.lead).not.toHaveProperty("pendingRestart");
  expect(await Bun.file(join(f.dir, "lanes")).exists()).toBe(false);
  expect(f.calls.every((c) => c.startsWith("hc --json ") || c.startsWith("systemctl --user is-"))).toBe(true);
});

test("status exposes a pending lead restart when requested and leaves it queued; a request without explicit reads as explicit", async () => {
  const f = await fixture();
  const request = { id: "restart-status-177", at: NOW, models: [{ model: "qa/lead", thinking: "high" }, { model: "qa/fallback" }] };
  writeFileSync(join(f.dir, "lead-restart.json"), JSON.stringify(request));
  const s = await collectStatus(f.deps);
  expect(s.lead.pendingRestart).toEqual({ ...request, explicit: true });
  expect(JSON.parse(JSON.stringify(s)).lead.pendingRestart).toEqual({ ...request, explicit: true });
  for (const value of [request.id, "qa/lead", "high", "qa/fallback"]) expect(statusText(s)).toContain(value);
  expect(pendingLeadRestart(f.dir)).toEqual({ ...request, explicit: true });
  expect(f.calls.every((c) => c.startsWith("hc --json ") || c.startsWith("systemctl --user is-"))).toBe(true);
});

test("status shows the lead model a lead-restart pinned, and nothing once it is cleared", async () => {
  const f = await fixture();
  writeJournal(f.dir, { events: [], models: [{ model: "qa/pinned", thinking: "high" }] });
  const s = await collectStatus(f.deps);
  expect(s.lead.modelOverride).toEqual([{ model: "qa/pinned", thinking: "high" }]);
  expect(statusText(s)).toContain(" model-override=qa/pinned(high)");
  writeJournal(f.dir, { events: [] });
  const cleared = await collectStatus(f.deps);
  expect(cleared.lead).not.toHaveProperty("modelOverride");
  expect(statusText(cleared)).not.toContain("model-override");
});

test("status --json carries each lane's latest report row", async () => {
  const f = await fixture();
  await f.registry.write(lane("alpha"));
  await f.registry.write(lane("beta"));
  const reports = new SqliteLaneReports(storePath(f.dir));
  reports.append({ lane: "alpha", generation: 0, kind: "progress", text: "step 1", at: NOW - 3_000 });
  reports.append({ lane: "gone", generation: 0, kind: "done", text: "closed lane", at: NOW - 2_500 });
  const latest = reports.append({ lane: "alpha", generation: 0, kind: "question", text: "which base?", evidence: "PR #4", at: NOW - 2_000 });
  reports.consume("alpha:0:1", NOW - 1_000, "thread");
  reports.close();
  const on = await collectStatus(f.deps);
  expect(on.lanes.find((l) => l.key === "alpha")?.report).toEqual(latest);
  expect(on.lanes.find((l) => l.key === "beta")).not.toHaveProperty("report");
  expect(JSON.parse(JSON.stringify(on))).toEqual(on);
});

test("status with no reports yet shows none and writes no row or file", async () => {
  const f = await fixture();
  await f.registry.write(lane("alpha"));
  const s = await collectStatus({ ...f.deps, config: { ...f.deps.config } });
  expect(s.lanes[0]).not.toHaveProperty("report");
  expect(await Bun.file(join(f.dir, "lane-reports.json")).exists()).toBe(false);
  const db = new Database(storePath(f.dir), { readonly: true });
  try { expect(db.query("SELECT count(*) AS n FROM lane_reports").get()).toEqual({ n: 0 }); } finally { db.close(); }
});

test("status shows per-kind event counts over 24h, the wakes each kind triggered and calls per wake", async () => {
  const f = await fixture();
  const at = NOW - 60 * 60_000;
  writeJournal(f.dir, { events: [
    { id: "old", line: "INBOUND 1 0 yesterday", at: NOW - 25 * 60 * 60_000 },
    { id: "a", line: "INBOUND 1 1 hi", at }, { id: "b", line: "INBOUND 1 2 again", at },
    { id: "c", line: "GH_PR o/r#7 merged sha=1 u", at }, { id: "d", line: "NUDGED lane", at }, { id: "e", line: "NUDGED lane", at },
    { id: "f", line: "NUDGED lane", at },
  ] });
  writeWakes(f.dir, [
    { at: NOW - 26 * 60 * 60_000, session: "s0", trigger: ["INBOUND"], kinds: {} },
    { at, session: "s1", trigger: ["INBOUND", "GH_PR * merged"], kinds: { INBOUND: 1, "GH_PR * merged": 1 }, closed: true, calls: 9 },
    { at: at + 1, session: "s1", trigger: ["INBOUND"], kinds: { INBOUND: 1 }, closed: true, calls: 4 },
    { at: at + 2, session: "s2", trigger: ["(restart)"], kinds: {} },
  ]);
  const s = await collectStatus(f.deps);
  expect(s.events).toMatchObject({ hours: 24, wakes: 3, sources: { owner: 3, lane: 0, noise: 0 }, measured: 2, calls: 13 });
  expect(s.events.kinds).toEqual([
    { kind: "INBOUND", cls: "lead-urgent", events: 2, wakes: 2, measured: 2, calls: 13 },
    // The class is the current policy's: a merged PR is engine-only now, though it woke the lead when this wake was recorded.
    { kind: "GH_PR * merged", cls: "engine-only", events: 1, wakes: 1, measured: 1, calls: 9 },
    { kind: "(restart)", events: 0, wakes: 1, measured: 0, calls: 0 },
    { kind: "NUDGED", cls: "engine-only", events: 3, wakes: 0, measured: 0, calls: 0 },
  ]);
  // A kind moved by config is counted and classed under the config's table, with no code change.
  const moved = await collectStatus({ ...f.deps, tunables: { ...f.deps.tunables, eventPolicy: resolveEventPolicy({ kinds: { "NUDGED lane": "engine-only" } }) } });
  expect(moved.events.kinds.find((k) => k.kind === "NUDGED lane")).toEqual({ kind: "NUDGED lane", cls: "engine-only", events: 3, wakes: 0, measured: 0, calls: 0 });
});

test("status splits wakes into owner, lane and noise by their triggers; a wake an owner message triggered is the owner's", async () => {
  const f = await fixture();
  const at = NOW - 60 * 60_000;
  writeJournal(f.dir, { events: [{ id: "a", line: "HOST_GUARD OFFLINE mac", at }] });
  writeWakes(f.dir, [
    ["INBOUND", "HOST_GUARD OFFLINE"], ["INBOUND"], ["LANE_REPORT", "HOST_GUARD OFFLINE"], ["GH_PR * closed"], ["UNRESOLVED"],
    ["HOST_GUARD OFFLINE"], ["HOST_GUARD OFFLINE"], ["RUNNER_FORGED_EVENT"],
  ].map((trigger, i) => ({ at: at + i, session: "s", trigger, kinds: {} })));
  const s = await collectStatus(f.deps);
  expect(s.events).toMatchObject({ wakes: 8, sources: { owner: 2, lane: 3, noise: 3 } });
  expect(s.events.kinds[0]).toMatchObject({ kind: "HOST_GUARD OFFLINE", wakes: 4 });
});

const base: Status = {
  at: "2026-10-21T00:53:36.000Z",
  timeZone: "Asia/Seoul",
  services: [
    { name: "hc-core.service", enabled: "enabled", active: "active" },
    { name: "dori-supervisor.service", enabled: "enabled", active: "active" },
    { name: "dori-presence.service", enabled: "disabled", active: "inactive" },
  ],
  lead: { pane: "wL1:p4", state: "warm", idleMin: 0, tokens: 52_000, cacheTtlMin: 5, capTokens: 150_000 },
  lanes: [],
  waits: [],
  github: { repos: ["a/b", "c/d", "e/f"], lastPollAt: "2026-10-21T00:52:36.000Z", failures: [], issueAuthors: ["octo-owner"], issueRepos: ["a/b"] },
  gateway: { state: "live", text: "supervisor heartbeat 1s ago" },
  events: { hours: 24, wakes: 0, sources: { owner: 0, lane: 0, noise: 0 }, measured: 0, calls: 0, kinds: [] },
};

test("a healthy, idle status is the verdict, the time and the lead", () => {
  expect(statusText(base)).toBe("status: ok - no problems\nat: 10-21 09:53 KST\nlead: warm idle=0m context=52k/150k");
  // The default config, or a status written before the key, has no time zone.
  const { timeZone: _, ...older } = base;
  expect(statusText(older)).toContain("\nat: 10-21 00:53 UTC\n");
});

test("the first line names every problem, and status --json carries the same ones beside the whole status", () => {
  const s: Status = {
    ...base,
    services: [base.services[0]!, { name: "dori-supervisor.service", enabled: "disabled", active: "failed" }, { name: "dori-presence.service", enabled: "enabled", active: "active" }],
    lead: { ...base.lead, state: "missing", note: "pane not found in hc" },
    lanes: [{ key: "a", ageMin: 5, modelStop: "limit", machine: "mini" }, { key: "b", ageMin: 5, modelStop: "limit" }],
    runners: [{ label: "local", state: "connected", gen: 1, cmds: 0 }, { label: "mini", state: "offline", gen: 1, cmds: 0 }, { label: "spare", state: "offline", gen: 1, cmds: 0 }],
    sources: { sources: [], error: "bad json" },
  };
  expect(statusText(s).split("\n")[0]).toBe("status: problem - service failed: dori-supervisor; service active: dori-presence; lead missing; lane model-stop-limit: a, b; machine offline: mini; sources-file unreadable");
  expect(statusJson(s)).toEqual({
    ...s, verdict: "problem", problems: [
      { kind: "service", subject: "dori-supervisor", state: "failed", detail: "enabled=disabled" },
      { kind: "service", subject: "dori-presence", state: "active", detail: "legacy unit, turn it off" },
      { kind: "lead", state: "missing", detail: "pane not found in hc" },
      { kind: "lane", subject: "a", state: "model-stop-limit" },
      { kind: "lane", subject: "b", state: "model-stop-limit" },
      { kind: "machine", subject: "mini", state: "offline", detail: "working lanes there: 1" },
      { kind: "sources-file", state: "unreadable", detail: "bad json" },
    ],
  });
  expect(statusJson(base)).toEqual({ ...base, verdict: "ok", problems: [] });
});

test("wait time: a date-epoch signal is the fire time; the deadline field is only a labelled timeout; else the clipped signal", () => {
  const w = (extra: object) => ({ key: "k", until: "command [\"x\"]", ...extra });
  const epoch = Date.parse("2026-10-21T22:00:00.000Z") / 1000;
  const signal = `command ["bash","-c","[ $(date +%s) -ge ${epoch} ]"]`;
  const timeout = "2026-10-22T05:00:00.000Z";
  expect(waitFireMs(w({ until: signal, deadline: timeout }))).toBe(epoch * 1000);
  expect(waitFireMs(w({ deadline: timeout }))).toBeNull();
  const text = statusText({ ...base, waits: [
    w({ until: signal, deadline: timeout, note: "token refresh" }),
    w({ key: "t", until: "merged o/r#8", deadline: timeout, machine: "mini" }),
    w({ key: "m", until: `merged ${"word ".repeat(30)}` }),
  ] });
  expect(text).toContain('\nwaits:\n  k fires=10-22 07:00 KST (in 21h) note="token refresh"\n  t machine=mini until="merged o/r#8" deadline=10-22 14:00 KST (in 28h)\n  m until="merged word ');
  expect(text).toEndWith('word..."');
});

test("a (#N) in the lane title is never shown as a PR", async () => {
  const f = await fixture();
  await f.registry.write(lane("task-lane", { title: "polish dori /status (#55)", done: 'command ["gh","pr","list","-R","dev-bokdong/dori-mode","--head","b","--json","number"] stdout~"number"' }));
  const s = await collectStatus(f.deps);
  const l = s.lanes.find((x) => x.key === "task-lane");
  expect(l).toMatchObject({ repo: "dev-bokdong/dori-mode" });
  expect(l?.pr).toBeUndefined();
});

test("collectStatus derives a lane's repo and PR from its Done signal, with no network", async () => {
  const f = await fixture();
  await f.registry.write(lane("pr-lane", { done: 'command ["gh","pr","list","-R","dev-bokdong/dori-mode","--head","b","--json","number"] see https://github.com/dev-bokdong/dori-mode/pull/55' }));
  await f.registry.write(lane("wt-lane", { worktrees: ["/data/repos/worktrees/some-repo/branch-1"] }));
  const s = await collectStatus(f.deps);
  expect(s.lanes.find((l) => l.key === "pr-lane")).toMatchObject({ repo: "dev-bokdong/dori-mode", pr: 55 });
  expect(s.lanes.find((l) => l.key === "wt-lane")).toMatchObject({ repo: "some-repo" });
});

test("a lane's PR is the first one its done claim recorded, ahead of any Done-signal guess", async () => {
  const f = await fixture();
  await f.registry.write(lane("claimed", { status: "done-claimed", done: "see https://github.com/o/guess/pull/1", claim: { at: OPENED, evidence: "e", pulls: [{ repo: "o/r", number: 7, sha: "abc" }] } }));
  const s = await collectStatus(f.deps);
  expect(s.otherLanes?.find((l) => l.key === "claimed")).toMatchObject({ repo: "o/r", pr: 7 });
});

test("item 6: lanes pending or exhausted on recovery are a status problem and marked in the lane list", async () => {
  const f = await fixture();
  await f.registry.write(lane("dead", { recoveryPending: true, recoveryAttempts: 3, recoveryExhausted: true }));
  await f.registry.write(lane("held", { recoveryPending: true }));
  await f.registry.write(lane("fine"));
  const s = await collectStatus(f.deps);
  expect(s.lanes.map((l) => [l.key, l.recovery])).toEqual(expect.arrayContaining([["dead", "exhausted"], ["held", "pending"], ["fine", undefined]]));
  const text = statusText(s);
  expect(text.split("\n")[0]).toContain("; lane recovery-exhausted: dead; lane recovery-pending: held");
  expect(text).toContain("\n  dead working machine=local age=90m recovery=exhausted\n");
  expect(text).toContain("\n  held working machine=local age=90m recovery=pending\n");
});

test("a lane's omo session from its runner is carried in the status, and absent on a lane without one", async () => {
  const f = await fixture();
  await f.registry.write(lane("seen", { omoSession: "session-1" }));
  await f.registry.write(lane("unseen"));
  const s = await collectStatus(f.deps);
  expect(s.lanes.map((l) => [l.key, l.omoSession])).toEqual(expect.arrayContaining([["seen", "session-1"], ["unseen", undefined]]));
  expect("omoSession" in s.lanes.find((l) => l.key === "unseen")!).toBe(false);
});

test("a lane the owner took over in the web terminal is marked takeover in the status and its lane line", async () => {
  const f = await fixture();
  await f.registry.write(lane("owned", { ownerTakeover: { since: "2026-01-01T00:00:00.000Z", lease: "lease-1" } }));
  await f.registry.write(lane("auto"));
  const s = await collectStatus(f.deps);
  expect(s.lanes.map((l) => [l.key, l.takeover])).toEqual(expect.arrayContaining([["owned", true], ["auto", undefined]]));
  expect("takeover" in s.lanes.find((l) => l.key === "auto")!).toBe(false);
  const text = statusText(s);
  expect(text).toContain("\n  owned working machine=local age=90m owner-takeover\n");
  expect(text).toContain("\n  auto working machine=local age=90m\n");
});

test("RUNNER lanes= follows the registry's open lanes on each runner's machine, not the count of the last hello", async () => {
  const f = await fixture();
  new RunnerHub({ stateDir: f.dir, commit: () => true, now: () => NOW, monotonic: () => 0, epoch: 1 }).close();
  const db = new Database(join(f.dir, HUB_FILE));
  // Stale hello inventories: 7 and 3 lanes.
  db.run("INSERT INTO runners (label, maxGen, lastHeartbeatAt, lanes) VALUES ('local', 1, ?, 7), ('macbook', 1, ?, 3)", [NOW, NOW]);
  db.close();
  await f.registry.write(lane("alpha"));
  await f.registry.write(lane("beta", { machine: "macbook", runner: "macbook" }));
  await f.registry.write(lane("delta", { machine: "macbook" }));
  await f.registry.write(lane("gamma", { machine: "macbook", runner: "macbook", closedAt: OPENED }));
  const counts = async () => Object.fromEntries((await collectStatus(f.deps)).runners?.map((r) => [r.label, r.lanes]) ?? []);
  expect(await counts()).toEqual({ local: 1, macbook: 2 });
  await f.registry.update("beta", (l) => (l ? { ...l, closedAt: OPENED } : undefined));
  expect(await counts()).toEqual({ local: 1, macbook: 1 });
});

test("lanes are grouped by runner: a runner with no lanes still shows", async () => {
  const f = await fixture();
  new RunnerHub({ stateDir: f.dir, commit: () => true, now: () => NOW, monotonic: () => 0, epoch: 1 }).close();
  const db = new Database(join(f.dir, HUB_FILE));
  db.run("INSERT INTO runners (label, maxGen, lastHeartbeatAt) VALUES ('local', 1, ?), ('macbook', 1, ?), ('mac-mini', 1, NULL)", [NOW, NOW]);
  db.close();
  await f.registry.write(lane("alpha"));
  await f.registry.write(lane("beta", { machine: "macbook", runner: "macbook" }));
  await f.registry.write(lane("delta", { machine: "macbook" }));
  const s = await collectStatus(f.deps);
  expect(Object.fromEntries(s.lanes.map((l) => [l.key, l.machine]))).toEqual({ alpha: "local", beta: "macbook", delta: "macbook" });
  // Within a group the lanes keep Status.lanes order (the registry's).
  const mac = s.lanes.filter((l) => l.machine === "macbook").map((l) => l.key);
  expect(s.laneGroups).toEqual([
    { machine: "local", state: "connected", online: true, lanes: ["alpha"] },
    { machine: "mac-mini", state: "offline", online: false, lanes: [] },
    { machine: "macbook", state: "connected", online: true, lanes: mac },
  ]);
  expect(statusText(s)).toEndWith("\nmachines:\n  local connected readings=none\n  mac-mini offline\n  macbook connected readings=none");
});

test("the local runner row is always shown, with its child's state from the health file, even before the hub ever opened", async () => {
  const f = await fixture();
  // No runners.sqlite and no runners section: still RUNNER local, offline, no child state without a runner dir.
  expect((await collectStatus(f.deps)).runners).toEqual([{ label: "local", state: "offline", gen: 0, cmds: 0, restarts1h: 0, lanes: 0 }]);
  expect(statusText(await collectStatus(f.deps))).toContain("\nmachines:\n  local offline");
  const runnerDir = join(f.dir, "runner");
  expect((await collectStatus({ ...f.deps, runnerDir })).runners?.[0]?.child).toEqual({ verdict: "dead" });
  mkdirSync(runnerDir, { recursive: true });
  writeFileSync(healthPath(runnerDir), `${JSON.stringify({ pid: process.pid, gen: 3, monotonicMs: 1, wallAt: NOW })}\n`);
  utimesSync(healthPath(runnerDir), new Date(NOW - 5_000), new Date(NOW - 5_000));
  const text = statusText(await collectStatus({ ...f.deps, runnerDir }));
  expect(text).toMatch(/^ {2}local offline$/m);
  // A local runner child that is not healthy is named on its line.
  const dead = statusText(await collectStatus({ ...f.deps, runnerDir: join(f.dir, "no-runner") }));
  expect(dead).toMatch(/^ {2}local offline process=dead$/m);
});

test("a claude-quota.json left by the removed quota gate is ignored", async () => {
  const f = await fixture();
  writeFileSync(join(f.dir, "claude-quota.json"), JSON.stringify({ mode: "brief", holdsLanes: true, usage: { at: NOW, accounts: [{ name: "a", fiveHour: { usedPct: 95 } }] } }));
  const text = statusText(await collectStatus(f.deps));
  expect(text).not.toContain("claude");
  expect(text).not.toContain("brief");
});

test("each runner's machine carries its last guard sample; an alert is a problem and shows its readings, a healthy machine's stay in the JSON", async () => {
  const f = await fixture();
  new RunnerHub({ stateDir: f.dir, commit: () => true, now: () => NOW, monotonic: () => 0, epoch: 1 }).close();
  const db = new Database(join(f.dir, HUB_FILE));
  const sample = (extra: object) => JSON.stringify({ at: NOW - 40_000, level: "ok", reasons: [], os: "linux", load1: 1.23, memFreePct: 35, diskFreeGb: 120.4, swapFreeGb: 2, swapTotalGb: 4, panes: 5, lanesRssKb: 3 * 1_048_576, ...extra });
  db.run("INSERT INTO runners (label, maxGen, lastHeartbeatAt, machine) VALUES ('local', 1, ?, ?), ('macbook', 1, ?, ?), ('pi', 1, ?, ?)", [
    NOW, sample({}), NOW, sample({ os: "darwin", level: "alert", reasons: ["memory free 8% < 10%"], memFreePct: 8, diskFreeGb: 7.25, swapTotalGb: 0, swapFreeGb: 0 }),
    // A machine column that does not read as a sample is ignored: the runner reads as having none.
    NOW, "{not json",
  ]);
  db.close();
  const s = await collectStatus(f.deps);
  expect(s.runners?.[0]?.machine).toEqual({ sampledAt: new Date(NOW - 40_000).toISOString(), ageSec: 40, level: "ok", reasons: [], os: "linux", load1: 1.23, memFreePct: 35, diskFreeGb: 120.4, swapFreeGb: 2, swapTotalGb: 4, panes: 5, lanesRssKb: 3 * 1_048_576 });
  expect(s.runners?.find((r) => r.label === "pi")).not.toHaveProperty("machine");
  expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  const text = statusText(s);
  expect(text).toEndWith("\nmachines:\n  local connected\n  macbook connected level=alert load=1.2 mem-free=8% disk-free=7.3GB\n  pi connected readings=none");
  expect(text.split("\n")[0]).toEndWith("; machine alert: macbook");
  expect(text).toContain("\n  machine macbook alert: memory free 8% < 10%\n");
});

test("dori status marks a runner whose lanes run without a sandbox: a Windows machine, or one opted in with allowUnsandboxed", () => {
  const config = { ...defaultConfig(), runners: { mini: { allowUnsandboxed: true } } };
  const row = (label: string, os: string) => ({ label, eventAck: 0, maxGen: 1, cmdSeq: 0, cmdAck: 0, machine: { at: 0, level: "ok" as const, reasons: [], os } });
  const views = runnerViews([row("win", "win32"), row("mini", "linux"), row("box", "linux")], 0, { unsandboxed: (label, os) => unsandboxedReason(config, label, os) });
  expect(views.map((v) => [v.label, v.unsandboxed])).toEqual([
    ["local", undefined], ["win", "is a Windows runner (Windows has no lane sandbox)"], ["mini", "is opted in with runners.mini.allowUnsandboxed"], ["box", undefined],
  ]);
  expect(statusText({ ...base, runners: views })).toEndWith("\n  win offline unsandboxed\n  mini offline unsandboxed\n  box offline");
});

