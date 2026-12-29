import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { LaneConversation, LaneConversationEntry } from "../../../../../src/lib/lane-conversation.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { endLane } from "../src/lane-end.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import { type LaneOps, LaneOpsError, type StartInput } from "../src/lane-ops.ts";
import { type Lane, statusOf } from "../src/registry.ts";
import { launchQueue } from "../src/routing.ts";
import { RECORD_LANE_MAX_MS, RECORD_RETRY_MS, retrySessionRecord, runSessionRecord, sweepSessionRecords } from "../src/session-record.ts";
import { parseRecord } from "../src/session-record-result.ts";
import { readSessionRecord } from "../src/session-record-store.ts";
import { readTranscript, renderTranscript, TRANSCRIPT_MAX_BYTES } from "../src/session-transcript.ts";
import { recentClosedReader } from "../src/status-panel.ts";
import type { LaneDecision } from "../src/toodo-client.ts";
import { depsFor, fakeClock, newWorld, storePath, withState } from "./fakes.ts";
import { enrollRunners } from "./runner-guard-world.ts";

// The record of a lane its owner opened: from the lane's end to the tasks and notes in Toodo.

const T0 = Date.parse("2026-12-03T09:00:00Z");
const KEY = "ws-1-0123456789";
const PULL = "https://github.com/acme/app/pull/7";
const SECRET = `ghp_${"a1B2".repeat(9)}`;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

type Task = { id: number; title: string; status: string; resolution: string | null; refs: string[]; notes: { kind: string; body: string; decidedBy?: string; key?: string }[]; documents?: Record<string, unknown>[]; completion?: string; attachments: Attached[] };
type Attached = { id: number; name: string; contentType: string; size: number };

/** toodo-server as the record uses it: the workspace's tasks over `/api/rpc` and `/mcp`; `down` answers 503.
 * With `newer` it takes task documents and who took a decision. */
const fakeToodo = (dir: string) => {
  const world = { tasks: [] as Task[], down: false, newer: false, uploads: [] as Attached[] };
  const add = (title: string, refs: string[] = []): Task => {
    const task: Task = { id: world.tasks.length + 10, title, status: "planned", resolution: null, refs, notes: [], attachments: [] };
    world.tasks.push(task);
    return task;
  };
  const call = (name: string, a: Record<string, unknown>): unknown => {
    if (name === "create_task") return add(String(a.title), [...a.refs as string[]]);
    if (name === "current_task") {
      const found = world.tasks.filter((t) => t.refs.includes(String(a.ref)));
      if (found.length !== 1) throw new Error(`ref "${String(a.ref)}" matches ${found.length} tasks ()`);
      return found[0];
    }
    const task = world.tasks.find((t) => t.id === Number(a.id ?? a.task_id))!;
    for (const ref of a.refs as string[] | undefined ?? []) if (!task.refs.includes(ref)) task.refs.push(ref);
    if (name === "start_task") task.status = "in_progress";
    if (name === "add_progress_note" && !task.notes.some((n) => n.key !== undefined && n.key === a.effect_key)) {
      task.notes.push({ kind: String(a.kind), body: String(a.note), ...(a.effect_key === undefined ? {} : { decidedBy: String(a.decided_by), key: String(a.effect_key) }) });
    }
    if (name === "put_task_document") (task.documents ??= []).push({ name: a.name, source: a.source, body: a.body });
    if (name === "attach_to_task") task.attachments.push(...(a.attachments as number[]).map((id) => world.uploads[id - 1]!));
    if (name === "pause_task") task.status = "planned";
    if (name === "complete_task") Object.assign(task, { status: "done", resolution: "completed", completion: a.note });
    return task;
  };
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      if (world.down) return new Response("down", { status: 503 });
      const { pathname: path, searchParams } = new URL(req.url);
      if (path === "/mcp/attachments") {
        const file = { id: world.uploads.length + 1, name: searchParams.get("name")!, contentType: req.headers.get("content-type")!, size: (await req.bytes()).length };
        world.uploads.push(file);
        return Response.json(file, { status: 201 });
      }
      const body = await req.json() as Record<string, unknown>;
      const shown = (t: Task) => ({ ...t, workspaceId: 1, description: "", dependsOn: [], criteria: [] });
      if (path === "/api/rpc/list_tasks") return Response.json(world.tasks.map(shown));
      if (path === "/api/rpc/get_task") return Response.json(shown(world.tasks.find((t) => t.id === body.id)!));
      if (body.method === "tools/list") {
        const tools = world.newer ? [{ name: "put_task_document" }, { name: "add_progress_note", inputSchema: { properties: { decided_by: {}, effect_key: {} } } }] : [];
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } });
      }
      const { name, arguments: args } = body.params as { name: string; arguments: Record<string, unknown> };
      const reply = (text: string, isError = false) => Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }], isError } });
      try { return reply(JSON.stringify(call(name, args))); } catch (e) { return reply(`Rejected: ${(e as Error).message}`, true); }
    },
  });
  cleanups.push(() => { void server.stop(true); });
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, "token\n");
  return { world, add, config: { url: `http://127.0.0.1:${server.port}`, tokenFile } };
};

const entry = (n: number, kind: "user" | "assistant", text: string): LaneConversationEntry => ({ kind, id: String(n).repeat(16).slice(0, 16), text, at: T0 + n * 60_000 });
const ran = (n: number, title: string, output = ""): LaneConversationEntry => ({ kind: "tool", id: String(n).repeat(16).slice(0, 16), name: "bash", title, output, at: T0 + n * 60_000 });
const worked: LaneConversationEntry[] = [
  entry(1, "user", `Fix the login form. The token is ${SECRET}`), entry(2, "assistant", "Keep the session in a cookie?"), entry(3, "user", "Yes, a cookie."),
  ran(4, "Open the pull request", `noise\n${PULL}\n`), entry(5, "assistant", "I also renamed login.ts to keep the names alike."),
];
const topic = {
  title: "Fix the login form", type: "fix", task: null, finished: true, purpose: "The form lost its session.",
  done: [{ text: "The form keeps its session.", sources: ["T4"] }],
  decisions: [
    { what: "Keep the session in a cookie", why: null, by: "approved", sources: ["A2", "U3"] },
    { what: "Rename login.ts", why: "The names are alike", by: "agent", sources: ["A5"] },
  ],
  pulls: [PULL], commits: [], files: ["login.ts"], remaining: [] as string[],
};

/** An open web-manual lane whose session holds `entries`, its supervisor, and Toodo. */
const setup = async (entries: LaneConversationEntry[] = worked, patch: Partial<Lane> = {}) => {
  const state = withState();
  cleanups.push(state.done);
  storePath(state.dir);
  enrollRunners(state.dir, "local");
  const toodo = fakeToodo(state.dir);
  const world = newWorld(), clock = fakeClock(T0);
  const base = depsFor(world, clock, state.dir, {
    toodoEvents: { ...toodo.config, enabled: true }, toodoWriter: toodo.config, placement: { defaultMachine: "local", fallback: [], maxLanes: { local: 20 } },
  });
  const conversation = async (): Promise<LaneConversation> => ({ entries, more: false, state: null, fork: { session: "ses-1" } });
  const ops: LaneOps = { ...base.ops, connected: async () => true, conversation };
  const deps: FlowDeps = { ...base, ops };
  const lane: Lane = {
    key: KEY, title: "App", thread: "none", pane: "p1", brief: join(state.dir, "brief.md"), done: "", openedAt: new Date(T0).toISOString(),
    status: "working", reportVia: "cli", webManual: true, workspace: 1, runner: "local", omoSession: "ses-1", ...patch,
  };
  await deps.registry.write(lane);
  world.panes = [{ pane_id: "p1", workspace_id: "w", agent: "omo", agent_status: "idle" }];
  const record = () => readSessionRecord(state.dir, KEY)!;
  const recorder = async () => (await deps.registry.read(record().recorder ?? "none"))!;
  /** The recording lane claims done with `topics` in its record.json. */
  const claim = (...topics: unknown[]) => claimRecord({ topics });
  const claimRecord = async (value: unknown) => {
    const { key } = await recorder();
    mkdirSync(laneOutputDir(state.dir, key), { recursive: true });
    writeFileSync(join(laneOutputDir(state.dir, key), "record.json"), JSON.stringify(value));
    await deps.registry.patch(key, { status: "done-claimed", claim: { at: new Date(clock.now()).toISOString(), evidence: "record.json" } });
    await step();
  };
  const step = () => runSessionRecord(deps, KEY);
  const starts = () => world.ops.filter((o) => o.op === "start").map((o) => o.args as StartInput);
  const lines = async () => { const out: string[] = []; await sweepSessionRecords(deps, async (line) => { out.push(line); }, () => {}); return out; };
  /** Fills the lane's output folder; a file is its text, or its listing alone. `folder.away` cuts its runner off. */
  const folder = { away: false, read: [] as string[] };
  const outputs = (files: Record<string, string | { bytes: number; unsafe?: true }>) => {
    const gone = () => { if (folder.away) throw new LaneOpsError("RUNNER_UNAVAILABLE", "local", "disconnected"); };
    Object.assign(ops, {
      outputs: async () => ({ more: false, files: Object.entries(files).map(([path, file]) => ({ path, ...(typeof file === "string" ? { bytes: Buffer.byteLength(file) } : file) })) }),
      output: async (_lane: unknown, path: string) => {
        gone();
        folder.read.push(path);
        const data = Buffer.from(files[path] as string);
        return { path, bytes: data.length, sha256: "", base64: data.toString("base64") };
      },
    } satisfies Pick<LaneOps, "outputs" | "output">);
    return folder;
  };
  return { state, world, clock, deps, toodo, record, recorder, claim, claimRecord, step, starts, lines, outputs };
};

test("a lane its owner ends is recorded once: a finished task with its decisions, results and conversation", async () => {
  const h = await setup();
  h.toodo.add("Another form");
  await endLane(h.deps, KEY, "owner");
  expect(h.record().state).toBe("waiting");
  await h.step();
  const [start] = h.starts();
  expect(start).toMatchObject({ key: `rec-${KEY}-1`, keywords: "Set goal and work" });
  const files = start!.files!.tree.files.map((f) => Buffer.from(f.base64, "base64").toString());
  expect(files.join()).toContain(PULL);
  expect(files.join()).toContain("- 10: Another form");
  expect(files.join() + start!.briefText).not.toContain(SECRET);
  await h.claim(topic);
  await h.step();
  const task = h.toodo.world.tasks[1]!;
  expect(task).toMatchObject({ title: "Fix the login form", status: "done", resolution: "completed", refs: ["session:ses-1#1", `pr:${PULL}`, `lane:${KEY}`] });
  expect(task.completion).toContain("The form keeps its session.");
  expect(task.completion).toContain("2026-12-03 09:01 - 2026-12-03 09:05 UTC");
  expect(task.notes).toEqual([
    { kind: "decision", body: "**Proposed by the agent, approved by the owner**: Keep the session in a cookie\n\nWhy: the conversation does not say" },
    { kind: "decision", body: "**Decided by the agent**: Rename login.ts\n\nWhy: The names are alike" },
  ]);
  expect(statusOf((await h.deps.registry.read(`rec-${KEY}-1`))!)).toBe("closed");
  expect((await recentClosedReader(h.deps.registry, h.clock.now)(new Set())).map((lane) => lane.key)).toEqual([KEY]);
  expect(existsSync(join(h.state.dir, "briefs", "record-inputs", KEY))).toBe(false);
  expect(await h.lines()).toEqual([`LANE_RECORDED ${KEY} #11`]);
  await h.step();
  expect(h.toodo.world.tasks).toHaveLength(2);
  expect(h.starts()).toHaveLength(1);
  expect(retrySessionRecord(h.deps, (await h.deps.registry.read(KEY))!).ok).toBe(false);
});

test("a recording lane writes only the conclusion on completion and keeps the details in progress", async () => {
  const h = await setup();
  const listed = h.toodo.add("Login");
  const conclusion = "Login now keeps the session.";
  await endLane(h.deps, KEY, "owner");
  await h.step();
  expect(h.starts()[0]?.briefText).toContain("conclusion");
  await h.claim({ ...topic, conclusion }, { ...topic, conclusion, task: listed.id });
  await h.step();
  await h.step();
  const saved = h.toodo.world.tasks[1]!;
  expect(saved.completion).toBe(conclusion);
  expect(listed.status).toBe("planned");
  expect(listed.completion).toBeUndefined();
  for (const task of [saved, listed]) {
    expect(task.notes.map((n) => n.kind)).toEqual(["decision", "decision", "progress"]);
    for (const text of [PULL, "The form keeps its session.", "What remains"]) expect(task.notes[2]?.body).toContain(text);
  }
});

test("unfinished work is paused, and work of a listed task or of the lane's own task goes to that task's notes", async () => {
  const h = await setup();
  const listed = h.toodo.add("Login");
  await endLane(h.deps, KEY, "owner");
  await h.step();
  await h.claim({ ...topic, finished: false, remaining: ["Check it on a phone"] }, { ...topic, task: listed.id });
  await h.step();
  expect(h.toodo.world.tasks[1]).toMatchObject({ status: "planned", notes: [{ kind: "decision" }, { kind: "decision" }, { kind: "progress", body: expect.stringContaining("- Check it on a phone") }] });
  expect(listed).toMatchObject({ status: "planned", refs: [`pr:${PULL}`, `lane:${KEY}`], notes: [{}, {}, {}] });

  const own = await setup(worked, { workspace: undefined, task: 10 });
  own.toodo.add("Login");
  await endLane(own.deps, KEY, "owner");
  await own.step();
  await own.claim({ ...topic, task: 10 });
  await own.step();
  expect(own.toodo.world.tasks).toMatchObject([{ id: 10, status: "planned", notes: [{}, {}, {}] }]);
});

test("every session a lane had open is recorded, each only for the time it was open there", async () => {
  const h = await setup();
  const held: Record<string, LaneConversationEntry[]> = {
    // Its last entry came once the lane had ended: another lane went on with the session.
    first: [entry(1, "user", "Fix the login form"), entry(2, "assistant", "Fixed it."), entry(7, "user", "Back to the form"), entry(9, "user", "Said in another lane")],
    // A fork repeats what was said before it.
    forked: [entry(1, "user", "Fix the login form"), entry(2, "assistant", "Fixed it."), entry(4, "user", "Now the price page")],
    // Resumed from elsewhere.
    resumed: [entry(0, "user", "Older work of another lane"), entry(6, "user", "Drop the banner")],
  };
  const at = (n: number) => T0 + n * 60_000;
  const ops: LaneOps = {
    ...h.deps.ops,
    sessions: async () => [
      { session: "first", at: at(0) }, { session: "forked", at: at(3) }, { session: "resumed", at: at(5) },
      { session: "unsaved", at: at(6.2) }, { session: "first", at: at(6.5) }, { session: "", at: at(8) },
    ],
    // One entry a page, to read the older ones too.
    conversation: async (_lane, _after, before, _onDemand, _fork, session) => {
      const entries = held[session!] ?? [];
      const index = (before ?? entries.length) - 1;
      return { entries: entries.slice(Math.max(0, index), index + 1), more: index > 0, state: null, ...(index > 0 ? { older: index } : {}) };
    },
  };
  await endLane(h.deps, KEY, "owner");
  await runSessionRecord({ ...h.deps, ops }, KEY);
  const [start] = h.starts();
  const read = start!.files!.tree.files.map((f) => Buffer.from(f.base64, "base64").toString()).find((text) => text.includes("[U1]"))!;
  const change = "[system] The owner went on in another session of this lane.";
  expect(read.split("\n").filter((line) => line && !/^\[[A-Z]\d+\]/.test(line))).toEqual([
    "Fix the login form", "Fixed it.", change, "Now the price page", change, "Drop the banner", change, "Back to the form",
  ]);
  await h.claim({ ...topic, done: [{ text: "Fixed.", sources: ["A2"] }], decisions: [{ what: "Drop the banner", why: null, by: "owner", sources: ["U6"] }], pulls: [], files: [] });
  await h.step();
  expect(h.toodo.world.tasks).toMatchObject([{ status: "done", refs: ["session:first#1", `lane:${KEY}`] }]);
});

test("each result file is attached to the task of the topic that made it, and one that is not is named there with the reason", async () => {
  const h = await setup();
  h.outputs({
    "plan.md": "# Plan", "schema.sql": "create table a (b);", "a/report.md": "one", "b/report.md": "two", "draft/x.md": "x",
    "env.md": `token ${SECRET}`, "video.mp4": { bytes: 262_145 }, "link.md": { bytes: 0, unsafe: true },
  });
  await endLane(h.deps, KEY, "owner");
  await h.step();
  const listed = h.starts()[0]!.files!.tree.files.map((f) => Buffer.from(f.base64, "base64").toString()).join();
  expect(listed).toContain('- "schema.sql" (19 bytes)');
  await h.claimRecord({
    topics: [
      { ...topic, outputs: ["plan.md", "schema.sql", "env.md", "video.mp4"] },
      { ...topic, title: "Second", outputs: ["a/report.md", "b/report.md", "link.md"] },
    ],
    scratch: ["draft/"],
  });
  await h.step();
  expect(await h.lines()).toEqual([`LANE_RECORDED ${KEY} #10 #11`]);
  await h.step();
  await h.step();
  expect(h.record().state).toBe("recorded");
  const [first, second] = h.toodo.world.tasks;
  expect(first!.attachments.map((a) => [a.name, a.contentType])).toEqual([["plan.md", expect.stringContaining("text/markdown")], ["schema.sql", "text/plain;charset=utf-8"]]);
  expect(second!.attachments.map((a) => a.name)).toEqual(["a-report.md", "b-report.md"]);
  expect(h.toodo.world.uploads).toHaveLength(4);
  expect(first!.status).toBe("done");
  expect(first!.completion).toContain("The form keeps its session.");
  expect(first!.completion).toContain("- `login.ts`\n- `plan.md`\n- `schema.sql`");
  expect(first!.notes.at(-1)!.body).toBe(
    "### Files that are not attached\n\n- `env.md`: it holds a password, key or other secret\n- `video.mp4`: it is larger than 256 KB\n- `draft/x.md`: a draft or working file",
  );
  expect(second!.notes.at(-1)!.body).toEndWith("- `link.md`: it is a link or not the lane's own file");
});

test("a newer server gets the session's reports as documents and who took each decision as a field", async () => {
  const run = { id: "run-1", requiredReport: false };
  const h = await setup(worked, { fileRun: run });
  h.toodo.world.newer = true;
  const listed = h.toodo.add("Login");
  h.outputs({ "a/report.md": "one", "b/report.md": "two", "plan.md": "# Plan" });
  await endLane(h.deps, KEY, "owner");
  await h.step();
  // Both topics go to one task, with the same decisions: each has its own notes.
  const onListed = { ...topic, task: listed.id };
  await h.claimRecord({ topics: [{ ...onListed, outputs: ["a/report.md", "b/report.md", "plan.md"] }, { ...onListed, outputs: [] }] });
  await h.step();
  await h.step();
  expect(h.record().state).toBe("recorded");
  const source = `lane:${KEY}:run-1`;
  expect(listed.documents).toEqual([{ name: "a-report.md", source, body: "one" }, { name: "b-report.md", source, body: "two" }]);
  expect(listed.attachments.map((a) => a.name)).toEqual(["a-report.md", "b-report.md", "plan.md"]);
  expect(listed.notes.filter((n) => n.kind === "decision")).toEqual([0, 1].flatMap((index) => [
    { kind: "decision", decidedBy: "owner", key: `${source}:${index}:0`, body: "**Proposed by the agent, approved by the owner**: Keep the session in a cookie\n\nWhy: the conversation does not say" },
    { kind: "decision", decidedBy: "agent", key: `${source}:${index}:1`, body: "Rename login.ts\n\nWhy: The names are alike" },
  ]));
});

test("files past the limit are named, however many drafts lie beside them", async () => {
  const h = await setup();
  const drafts = Array.from({ length: 12 }, (_, i) => `draft/${i}.md`), results = Array.from({ length: 65 }, (_, i) => `r${String(i).padStart(2, "0")}.md`);
  h.outputs(Object.fromEntries([...drafts, ...results].map((path) => [path, path])));
  await endLane(h.deps, KEY, "owner");
  await h.step();
  await h.claimRecord({ topics: [{ ...topic, outputs: results }], scratch: ["draft/"] });
  await h.step();
  await h.step();
  const [task] = h.toodo.world.tasks;
  expect(task!.attachments.map((a) => a.name)).toEqual(results.slice(0, 64));
  const rows = task!.notes.at(-1)!.body.split("\n").slice(2);
  expect(rows[0]).toBe("- `r64.md`: a lane attaches at most 64 files");
  expect(rows).toHaveLength(12);
  expect(rows.at(-1)).toBe("- 2 more drafts or working files");
});

test("files of a runner that went away are attached once it is back, none twice, and named on the task when it stays away", async () => {
  const recorded = async () => {
    const h = await setup();
    const folder = h.outputs({ "plan.md": "# Plan", "schema.sql": "select 1;" });
    await endLane(h.deps, KEY, "owner");
    await h.step();
    await h.claim({ ...topic, outputs: ["plan.md", "schema.sql"] });
    await h.step();
    folder.away = true;
    await h.step();
    expect(h.record()).toMatchObject({ state: "attaching", attempts: 1 });
    expect(h.toodo.world.tasks).toMatchObject([{ status: "done", attachments: [] }]);
    return { ...h, folder, names: () => h.toodo.world.tasks[0]!.attachments.map((a) => a.name) };
  };
  const back = await recorded();
  back.folder.away = false;
  // The first try attached the plan, but ended before the record said so.
  back.toodo.world.tasks[0]!.attachments.push({ id: 99, name: "plan.md", contentType: "text/markdown", size: 6 });
  back.clock.at += RECORD_RETRY_MS[0]!;
  await back.step();
  expect(back.record().state).toBe("recorded");
  expect(back.names()).toEqual(["plan.md", "schema.sql"]);
  expect(back.toodo.world.tasks[0]!.notes).toHaveLength(2);

  const away = await recorded();
  for (const wait of RECORD_RETRY_MS) { away.clock.at += wait; await away.step(); }
  expect(away.record().state).toBe("recorded");
  expect(away.names()).toEqual([]);
  expect(away.toodo.world.tasks[0]!.notes.at(-1)!.body).toEndWith(
    "- `plan.md`: the computer the lane ran on could not be reached\n- `schema.sql`: the computer the lane ran on could not be reached",
  );
});

test("a record given up while its files were attached goes on with them, without another lane or task", async () => {
  const h = await setup();
  h.outputs({ "plan.md": "# Plan" });
  await endLane(h.deps, KEY, "owner");
  await h.step();
  await h.claim({ ...topic, outputs: ["plan.md"] });
  await h.step();
  h.toodo.world.down = true;
  for (const wait of [...RECORD_RETRY_MS, 0]) { await h.step(); h.clock.at += wait; }
  expect(h.record().state).toBe("failed");
  h.toodo.world.down = false;
  expect(retrySessionRecord(h.deps, (await h.deps.registry.read(KEY))!).ok).toBe(true);
  await h.step();
  expect(h.record().state).toBe("recorded");
  expect(h.toodo.world.tasks).toMatchObject([{ attachments: [{ name: "plan.md" }] }]);
  expect(h.starts()).toHaveLength(1);
});

test("files the recorder does not place are sent back, but never cost the record its text; neither does an unreadable folder", async () => {
  const h = await setup();
  h.outputs({ "plan.md": "# Plan", "other.md": "other" });
  await endLane(h.deps, KEY, "owner");
  await h.step();
  const claimed = { ...topic, outputs: ["plan.md", "made-up.md"] };
  await h.claim(claimed);
  expect((await h.recorder()).objection!.reasons).toEqual([
    'topics[0].outputs: "made-up.md" is not in the list of files', 'the file "other.md" is neither in the outputs of a topic nor in scratch',
  ]);
  await h.claim(claimed);
  await h.claim(claimed);
  await h.step();
  await h.step();
  expect(h.toodo.world.tasks).toMatchObject([{ status: "done", attachments: [{ name: "plan.md" }] }]);
  expect(h.toodo.world.tasks[0]!.notes.at(-1)!.body).toEndWith("- `other.md`: it is not clear which work made it");

  const old = await setup();
  Object.assign(old.deps.ops, { outputs: async () => { throw new LaneOpsError("RUNNER_OUTDATED", "local", "no lane-outputs-v1"); } });
  await endLane(old.deps, KEY, "owner");
  await old.step();
  await old.claim(topic);
  await old.step();
  await old.step();
  expect(old.toodo.world.tasks[0]).toMatchObject({ status: "done", notes: [{}, {}, { body: expect.stringContaining("output folder could not be read") }] });
});

test("small talk starts no lane, and a session the recorder finds nothing in makes no task", async () => {
  const idle = await setup([entry(1, "user", "hi"), entry(2, "assistant", "Hello!")]);
  await endLane(idle.deps, KEY, "owner");
  await idle.step();
  expect(idle.record().state).toBe("empty");
  expect(idle.starts()).toEqual([]);
  const asked = await setup();
  await endLane(asked.deps, KEY, "owner");
  await asked.step();
  await asked.claim();
  expect(asked.record().state).toBe("empty");
  expect(asked.toodo.world.tasks).toEqual([]);
});

test("a record that does not match the conversation goes back to its lane, then to a new lane later", async () => {
  const h = await setup();
  await endLane(h.deps, KEY, "owner");
  await h.step();
  const wrong = { ...topic, commits: ["abcdef1"], task: 99, decisions: [{ what: "x", why: null, by: "owner", sources: ["A2"] }, { what: "y", why: null, by: "agent", sources: ["U3"] }] };
  await h.claim(wrong);
  const { objection } = await h.recorder();
  expect(objection!.reasons).toHaveLength(4);
  await h.claim(wrong);
  await h.claim(wrong);
  expect(h.record()).toMatchObject({ state: "waiting", attempts: 1, nextAt: T0 + RECORD_RETRY_MS[0]! });
  expect((await h.lines())[0]).toStartWith(`LANE_RECORD_RETRY ${KEY} try 1 failed`);
  await h.step();
  expect(h.starts()).toHaveLength(1);
  h.clock.at += RECORD_RETRY_MS[0]!;
  await h.step();
  await h.step();
  expect(h.starts().map((s) => s.key)).toEqual([`rec-${KEY}-1`, `rec-${KEY}-2`]);
});

test("a record Toodo could not take is written later without another lane and nothing twice", async () => {
  const h = await setup();
  await endLane(h.deps, KEY, "owner");
  await h.step();
  await h.claim(topic, { ...topic, title: "Second" });
  h.toodo.world.down = true;
  await h.step();
  expect(h.record()).toMatchObject({ state: "writing", attempts: 1 });
  h.toodo.world.down = false;
  // The first try got as far as making the task and its first note.
  h.toodo.add("Fix the login form", ["session:ses-1#1"]).notes.push({ kind: "decision", body: (h.record().topics![0]!.text.decisions[0] as LaneDecision).signed });
  h.clock.at += RECORD_RETRY_MS[0]!;
  await h.step();
  expect(h.record()).toMatchObject({ state: "recorded", tasks: [10, 11] });
  expect(h.toodo.world.tasks.map((t) => [t.title, t.status, t.notes.length])).toEqual([["Fix the login form", "done", 2], ["Second", "done", 2]]);
  expect(h.starts()).toHaveLength(1);
});

test("a record that keeps failing is given up with one line for the lead, and can be asked for again", async () => {
  const h = await setup();
  await endLane(h.deps, KEY, "owner");
  const lines: string[] = [];
  for (const wait of [...RECORD_RETRY_MS, 0]) {
    await h.step();
    h.clock.at += RECORD_LANE_MAX_MS + 1;
    await h.step();
    lines.push(...await h.lines());
    h.clock.at += wait;
    await h.step();
  }
  expect(h.record().state).toBe("failed");
  expect(lines.map((line) => line.split(" ")[0])).toEqual([...RECORD_RETRY_MS.map(() => "LANE_RECORD_RETRY"), "LANE_RECORD_FAILED"]);
  const lane = (await h.deps.registry.read(KEY))!;
  expect(retrySessionRecord(h.deps, lane)).toEqual({ ok: true, line: `LANE_RECORD_QUEUED ${KEY}` });
  await h.step();
  expect(h.record()).toMatchObject({ state: "running", recorder: `rec-${KEY}-${RECORD_RETRY_MS.length + 2}` });
});

test("a record waits for a free lane slot without counting a try or holding the launch queue", async () => {
  const h = await setup();
  await endLane(h.deps, KEY, "owner");
  const full: FlowDeps = { ...h.deps, config: { ...h.deps.config, placement: { ...h.deps.config.placement, maxLanes: { local: 0 } } } };
  await runSessionRecord(full, KEY);
  expect(h.record()).toMatchObject({ state: "waiting", attempts: 0 });
  expect(launchQueue(h.state.dir)).toEqual([]);
  await h.step();
  expect(h.record().state).toBe("running");
});

test("a transcript names who wrote each entry, and keeps every word of the owner's when it is too long", async () => {
  const say = (n: number, text: string) => entry(n, "user", text);
  const question = (n: number, output: string): LaneConversationEntry => ({ kind: "tool", id: String(n).repeat(16), name: "ask_user_question", title: "A or B?", output });
  const read = (entries: LaneConversationEntry[]) => readTranscript({ entries, more: false, state: null }, async () => { throw new Error("no older page"); });
  const transcript = await read([
    say(1, "Go"), say(2, "[system] idle"), say(3, "[dori] Owner answered d7 (A or B?): 1. A."), question(4, "The user responded: B"), question(5, "Question accepted; the answer will arrive as a user message."),
  ]);
  expect(transcript.entries.map((e) => e.id)).toEqual(["U1", "S2", "Q3", "Q4", "T5"]);
  expect(transcript.entries[3]!.text).toBe("Asked: A or B?\nThe user responded: B");
  const long = await read(Array.from({ length: 400 }, (_, i) => (i % 40 === 0 ? say(i, `owner ${i}.`) : entry(i, "assistant", "x".repeat(4_000)))));
  const text = renderTranscript(long);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(TRANSCRIPT_MAX_BYTES);
  for (let i = 0; i < 400; i += 40) expect(text).toContain(`owner ${i}.`);
});

test("a secret the recorder repeats is masked in what it hands in", async () => {
  const transcript = await readTranscript({ entries: worked, more: false, state: null }, async () => { throw new Error("no older page"); });
  const result = parseRecord(JSON.stringify({ topics: [{ ...topic, purpose: `Use ${SECRET}` }] }), { transcript, tasks: new Set() });
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(result).toMatchObject({ topics: [{ purpose: "Use [REDACTED]" }] });
});
