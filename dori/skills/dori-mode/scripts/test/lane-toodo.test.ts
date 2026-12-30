import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER, treeDigest } from "../src/lane-file-contract.ts";
import { LANE_SUMMARY_NAME, laneOutputDir } from "../src/lane-files.ts";
import type { ToodoTask } from "../src/autopilot.ts";
import {
  laneFollowUps, laneQuestionCaptures, laneTaskFiles, pullRequestRef, recordLaneMilestone, recordLaneTransition,
  resumeWaitingLaneTasks, setOutcomeStatus, setPublicStatus,
} from "../src/lane-toodo.ts";
import { toodoChat } from "../src/messenger/toodo-chat.ts";
import { openLaneDecision } from "../src/owner-decisions.ts";
import { replaceKnownSecrets } from "../src/redact.ts";
import type { Lane } from "../src/registry.ts";
import { serializeDecisionText } from "../src/runner/decision-text.ts";
import type { LaneOutputFiles } from "../src/runner/protocol.ts";
import { resetToodoCapabilities, type ToodoTaskMoves, ToodoWriteFailed } from "../src/toodo-client.ts";
import { depsFor, fakeClock, fakeLaneTaskWriter, newWorld, testTunables } from "./fakes.ts";

const dirs: string[] = [];
const servers: { stop: (force?: boolean) => unknown }[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) server.stop(true);
  resetToodoCapabilities();
  replaceKnownSecrets([]);
});

const taskLane: Lane = { key: "ap-12-1", title: "t", thread: "toodo:task/12", brief: "/b.md", done: "merged acme/app#7", openedAt: "2026-01-01T00:00:00.000Z", task: 12 };

test("pullRequestRef lowercases the repository", () => {
  expect(pullRequestRef("Dubusoft/Toodo", 636)).toBe("pr:https://github.com/dubusoft/toodo/pull/636");
});

test("each lane transition is one status write on the lane's task, and a lane with no task writes nothing", async () => {
  const { writer, calls } = fakeLaneTaskWriter();
  const deps = { tunables: testTunables(), laneTaskWriter: writer };
  await recordLaneTransition(deps, taskLane, { kind: "done-claimed", pulls: [{ repo: "acme/app", number: 7, sha: "a".repeat(40) }, { repo: "acme/lib", number: 3, sha: "b".repeat(40) }] });
  await recordLaneTransition(deps, taskLane, { kind: "not-done", reasons: ["tests red", "no changelog"] });
  await recordLaneTransition(deps, taskLane, { kind: "paused", note: "owner said wait" });
  await recordLaneTransition(deps, taskLane, { kind: "resumed" });
  expect(calls).toEqual([
    ["review", 12, ["pr:https://github.com/acme/app/pull/7", "pr:https://github.com/acme/lib/pull/3", "lane:ap-12-1"]],
    ["backToInProgress", 12, "Lane ap-12-1 not done: tests red; no changelog"],
    ["pause", 12, "owner said wait"],
    ["resume", 12, "Lane ap-12-1 resumed"],
  ]);

  const { task: _, ...noTask } = taskLane;
  await recordLaneTransition(deps, noTask, { kind: "paused", note: "wait" });
  expect(calls).toHaveLength(4);
});

test("a Toodo failure is one TOODO_TASK_STATUS_FAILED line, never thrown", async () => {
  const { writer, calls } = fakeLaneTaskWriter(new ToodoWriteFailed("task 12 is planned", "invalidStatusChange"));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await recordLaneTransition({ tunables: testTunables(), laneTaskWriter: writer }, taskLane, { kind: "done-claimed", pulls: [] });
    expect(calls).toEqual([["review", 12, ["lane:ap-12-1"]]]);
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^TOODO_TASK_STATUS_FAILED ap-12-1 done-claimed: .*task 12 is planned/)]);
  } finally {
    logged.mockRestore();
  }
});

test("a milestone is one progress note on the lane's task, and a lane with no task or an empty text writes nothing", async () => {
  const { writer, calls } = fakeLaneTaskWriter();
  const deps = { tunables: testTunables(), laneTaskWriter: writer };
  await recordLaneMilestone(deps, taskLane, "Parser landed");
  expect(calls).toEqual([["addProgressNote", 12, "Parser landed", "progress"]]);
  const { task: _, ...noTask } = taskLane;
  await recordLaneMilestone(deps, noTask, "Parser landed");
  await recordLaneMilestone(deps, taskLane, "  ");
  expect(calls).toHaveLength(1);
});

test("a failing milestone note is one TOODO_TASK_NOTE_FAILED line, never thrown", async () => {
  const { writer } = fakeLaneTaskWriter(new Error("toodo down"));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await recordLaneMilestone({ tunables: testTunables(), laneTaskWriter: writer }, taskLane, "Parser landed");
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^TOODO_TASK_NOTE_FAILED ap-12-1 milestone: .*toodo down/)]);
  } finally {
    logged.mockRestore();
  }
});

const toodoTask = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: 1, title: `t${id}`, description: "", status: "planned", resolution: null, dependsOn: [], refs: [], criteria: [],
  wait: null, autopilot: false, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});
const DEPENDENCY_PAUSED: ToodoTaskMoves = {
  task: toodoTask(12, { dependsOn: [11] }), startedAt: 1_700_000_000,
  latest: { status: "planned", reason: "Waiting on #11 Parser (in_review)" },
};

/** resumeWaitingLaneTasks over `lanes` with task 12 read as `moves` and prerequisite #11 as `dep`; returns the resumes and log lines. */
const resumeOver = async (lanes: readonly Lane[], moves: ToodoTaskMoves = DEPENDENCY_PAUSED, dep: ToodoTask = toodoTask(11, { status: "done", resolution: "merged" })) => {
  const { writer, calls } = fakeLaneTaskWriter();
  const logs: string[] = [];
  await resumeWaitingLaneTasks(lanes, {
    taskMoves: async (id) => (id === moves.task.id ? moves : undefined),
    tasksByIds: async (ids) => (ids.includes(dep.id) ? [dep] : []),
  }, writer, (line) => { logs.push(line); });
  return { calls, logs };
};

test("a live lane's task paused by toodo-server for a prerequisite now done is resumed", async () => {
  const { calls, logs } = await resumeOver([taskLane, { ...taskLane, key: "ap-12-2", status: "not-done" }]);
  expect(calls).toEqual([
    ["resume", 12, "Lane ap-12-1 is running and its prerequisites are done; resumed after a dependency pause"],
    ["resume", 12, "Lane ap-12-2 is running and its prerequisites are done; resumed after a dependency pause"],
  ]);
  expect(logs).toEqual(["LANE_TASK_RESUMED ap-12-1 #12", "LANE_TASK_RESUMED ap-12-2 #12"]);
});

test("a dependency-paused task stays paused while a prerequisite is open", async () => {
  expect(await resumeOver([taskLane], DEPENDENCY_PAUSED, toodoTask(11, { status: "in_review" }))).toEqual({ calls: [], logs: [] });
  expect(await resumeOver([taskLane], { ...DEPENDENCY_PAUSED, task: toodoTask(12, { dependsOn: [11, 10] }) })).toEqual({ calls: [], logs: [] });
});

test("a task whose latest pause is not toodo-server's dependency pause, or that never started, is never resumed", async () => {
  for (const latest of [{ status: "planned" as const, reason: "Owner said wait" }, { status: "planned" as const, reason: null }, null]) {
    expect(await resumeOver([taskLane], { ...DEPENDENCY_PAUSED, latest })).toEqual({ calls: [], logs: [] });
  }
  expect(await resumeOver([taskLane], { ...DEPENDENCY_PAUSED, startedAt: null })).toEqual({ calls: [], logs: [] });
});

test("a paused, claimed, closed or taskless lane, and a task already in progress, are left alone", async () => {
  const { task: _, ...noTask } = taskLane;
  const idle: Lane[] = [
    { ...taskLane, status: "paused" }, { ...taskLane, status: "done-claimed" }, { ...taskLane, status: "verified-done" },
    { ...taskLane, closedAt: "2026-01-02T00:00:00.000Z" }, noTask,
  ];
  expect(await resumeOver(idle)).toEqual({ calls: [], logs: [] });
  const started = { ...DEPENDENCY_PAUSED, task: toodoTask(12, { status: "in_progress", dependsOn: [11] }), latest: { status: "in_progress" as const, reason: null } };
  expect(await resumeOver([taskLane], started)).toEqual({ calls: [], logs: [] });
});

test("a failing read or resume is one TOODO_TASK_STATUS_FAILED line per lane, never thrown", async () => {
  const { writer } = fakeLaneTaskWriter(new Error("toodo down"));
  const logs: string[] = [];
  const reader = { taskMoves: async () => DEPENDENCY_PAUSED, tasksByIds: async () => [toodoTask(11, { status: "done", resolution: "completed" })] };
  await resumeWaitingLaneTasks([taskLane], reader, writer, (line) => { logs.push(line); });
  await resumeWaitingLaneTasks([{ ...taskLane, key: "ap-12-2" }], { ...reader, taskMoves: async () => { throw new Error("unreadable"); } }, writer, (line) => { logs.push(line); });
  expect(logs).toEqual([
    expect.stringMatching(/^TOODO_TASK_STATUS_FAILED ap-12-1 resume-ready: .*toodo down/),
    expect.stringMatching(/^TOODO_TASK_STATUS_FAILED ap-12-2 resume-ready: .*unreadable/),
  ]);
});

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const CLAIMED: Lane = { ...taskLane, status: "done-claimed", claim: { at: new Date(T0).toISOString(), id: "claim-1", evidence: "e" } };
/**
 * A fake toodo-server MCP: task 12's thread is 7, `reply_in_chat` keeps one message per effect key (the same body is
 * answered as a replay, another body is refused as the server's conflict), `update_thread` records status lines.
 * `uploads` holds the
 * names of the uploaded files, whose ids count from 41; `failUpload` names one the server refuses.
 */
const fakeToodo = (opts: { readonly failUpload?: string } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "lane-toodo-mcp-"));
  dirs.push(root);
  const tokenFile = join(root, "mcp-token");
  writeFileSync(tokenFile, "tok\n");
  const replies: Record<string, unknown>[] = [];
  const statusLines: Record<string, unknown>[] = [];
  const uploads: string[] = [];
  const keyed = new Map<string, { id: number; body: unknown }>();
  let nextId = 7;
  const tool = (name: string, ...args: string[]) => ({ name, inputSchema: { type: "object", properties: Object.fromEntries(args.map((a) => [a, {}])) } });
  const answer = (id: unknown, result: unknown, isError = false) =>
    Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }], ...(isError ? { isError } : {}) } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    if (pathname === "/mcp/attachments") {
      const name = searchParams.get("name") ?? "";
      if (name === opts.failUpload) return new Response(null, { status: 500 });
      const size = (await req.arrayBuffer()).byteLength;
      return Response.json({ id: 40 + uploads.push(name), name, contentType: req.headers.get("content-type"), size }, { status: 201 });
    }
    const rpc = await req.json() as { id: number; method: string; params: { name?: string; arguments?: Record<string, unknown> } };
    if (rpc.method === "tools/list") {
      const reply = tool("reply_in_chat", "body", "thread_id", "effect_key");
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [reply, tool("update_thread", "id", "status_line")] } });
    }
    const args = rpc.params.arguments ?? {};
    switch (rpc.params.name) {
      case "list_threads": return answer(rpc.id, [{ id: 7, taskId: 12, status: "open" }]);
      case "update_thread": statusLines.push(args); return answer(rpc.id, {});
      case "reply_in_chat": {
        const key = typeof args.effect_key === "string" ? args.effect_key : undefined;
        const held = key === undefined ? undefined : keyed.get(key);
        if (held && held.body !== args.body) return answer(rpc.id, `Rejected: already posted chat message ${held.id} with other content`, true);
        const message = { id: held?.id ?? nextId++, author: "agent", channelId: 1, threadId: args.thread_id, body: args.body, attachments: [] };
        if (held) return answer(rpc.id, { ...message, replayed: true });
        if (key !== undefined) keyed.set(key, { id: message.id, body: args.body });
        replies.push(args);
        return answer(rpc.id, message);
      }
      default: return new Response(null, { status: 400 });
    }
  } });
  servers.push(server);
  return { toodoWriter: { url: server.url.href, tokenFile }, replies, statusLines, uploads };
};

/** FlowDeps over a fresh state dir that holds `lane`, talking to `toodo`. */
const publishDeps = async (toodo: ReturnType<typeof fakeToodo>, lane: Lane = CLAIMED) => {
  const stateDir = mkdtempSync(join(tmpdir(), "lane-toodo-state-"));
  dirs.push(stateDir);
  const deps = depsFor(newWorld(), fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter, ownerLanguage: "Korean" });
  await deps.registry.write(lane);
  return deps;
};

test("how a lane ended becomes its public status and its thread's status line, with nothing posted in the thread", async () => {
  const toodo = fakeToodo();
  const deps = await publishDeps(toodo, { ...CLAIMED, status: "closed" });
  await setOutcomeStatus(deps, CLAIMED, "merged");
  expect((await deps.registry.read("ap-12-1"))?.publicStatus).toMatchObject({ text: "병합했습니다.", kind: "result", claimAt: "claim-1", state: { stage: "merged" } });
  expect(toodo.statusLines.map((s) => s.status_line)).toEqual(["병합했습니다."]);
  expect(toodo.replies).toEqual([]);
});

test("a result status stands against a later report row of the same claim and gives way once the claim changes", async () => {
  const toodo = fakeToodo();
  const deps = await publishDeps(toodo);
  const state = { stage: "merged" };
  expect(await setPublicStatus(deps, CLAIMED, "병합했습니다.", "result", "claim-1", state)).toBe(true);
  expect(await setPublicStatus(deps, CLAIMED, "작업 중", "progress")).toBe(false);
  expect((await deps.registry.read("ap-12-1"))?.publicStatus).toMatchObject({ text: "병합했습니다.", kind: "result", claimAt: "claim-1", state });
  expect(toodo.statusLines.map((s) => s.status_line)).toEqual(["병합했습니다."]);

  await deps.registry.update("ap-12-1", (current) => current ? { ...current, claim: { at: new Date(T0 + 1).toISOString(), id: "claim-2", evidence: "e2" } } : undefined);
  expect(await setPublicStatus(deps, CLAIMED, "작업 중", "progress")).toBe(true);
  const held = (await deps.registry.read("ap-12-1"))?.publicStatus;
  expect(held).toMatchObject({ text: "작업 중", kind: "progress" });
  expect(held?.state).toBeUndefined();
  expect(toodo.statusLines.map((s) => s.status_line)).toEqual(["병합했습니다.", "작업 중"]);
  const versions = toodo.statusLines.map((s) => Number(s.status_version));
  expect(versions[1]).toBeGreaterThan(versions[0] ?? Infinity);
});

test("a lane's task keeps its images, GIFs, videos and reports, never secrets, data or dot files", () => {
  const root = mkdtempSync(join(tmpdir(), "lane-toodo-"));
  dirs.push(root);
  const stateDir = join(root, "state"), out = laneOutputDir(stateDir, "ap-1-1");
  mkdirSync(join(out, "shots"), { recursive: true });
  mkdirSync(join(out, ".cache"), { recursive: true });
  writeFileSync(join(out, MARKER), "{}");
  writeFileSync(join(out, ".DS_Store"), "x");
  writeFileSync(join(out, ".cache", "blob"), "x");
  writeFileSync(join(out, "report.md"), "# report");
  writeFileSync(join(out, "not-adopted.md"), "# not adopted");
  writeFileSync(join(out, "app-password"), "secret");
  writeFileSync(join(out, "data.json"), "{}");
  writeFileSync(join(out, "notes.txt"), "x");
  writeFileSync(join(out, "demo.mp4"), "mp4");
  writeFileSync(join(out, "shots", "a.png"), "png");
  writeFileSync(join(out, "shots", "b.gif"), "gif");
  expect(laneTaskFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["not-adopted.md", "text/markdown"], ["report.md", "text/markdown"], ["a.png", "image/png"],
    ["b.gif", "image/gif"],
  ]);
});

const FILE_RUN = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
/** The DORI_LANE_OUT snapshot of a lane that wrote `paths`, in tree order. */
const snapshotOf = (paths: readonly string[]): LaneOutputFiles => {
  const files = [...paths].sort().map((path) => {
    const data = Buffer.from(`bytes of ${path}`);
    return { path, bytes: data.length, base64: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") };
  });
  const tree = { directories: [...new Set(paths.filter((p) => p.includes("/")).map((p) => p.slice(0, p.lastIndexOf("/"))))].sort(), files };
  return { run: FILE_RUN, revision: 1, tree, sha256: treeDigest(tree) };
};

/** A running lane whose runner answers `files`, over a fake server; `ask` opens its question as the supervisor does. */
const captureWorld = async (files: LaneOutputFiles | undefined, opts: Parameters<typeof fakeToodo>[0] = {}) => {
  const toodo = fakeToodo(opts);
  const stateDir = mkdtempSync(join(tmpdir(), "lane-toodo-state-"));
  dirs.push(stateDir);
  const world = newWorld();
  if (files) world.files = files;
  const deps = depsFor(world, fakeClock(T0), stateDir, { toodoWriter: toodo.toodoWriter });
  const lane: Lane = { ...taskLane, fileRun: FILE_RUN };
  await deps.registry.write(lane);
  const ask = (question: string, options = ["Approve", "Reject"], optionDescriptions?: (string | null)[]) => openLaneDecision({
    config: deps.config, now: deps.clock.now, home: "/home/test", toodo: () => toodoChat(deps.tunables.toodoWriter),
    captures: (d) => laneQuestionCaptures(deps, d),
  }, lane, { id: "row-1", text: serializeDecisionText({
    question, options, ...(optionDescriptions ? { optionDescriptions } : {}), recommend: 1, reason: "r", waiting: "w", blocking: true,
  }) });
  const queries = () => world.ops.filter((op) => op.op === "files").length;
  const details = () => (toodo.replies[0]?.form as { items: { details: { label: string }[] }[] }).items[0]?.details.map((d) => d.label);
  return { toodo, world, ask, queries, details };
};

/** Runs `work` with the supervisor's stderr lines collected instead of printed. */
const logsOf = async (work: () => Promise<unknown>): Promise<string[]> => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await work();
    return logged.mock.calls.map((c) => String(c[0]));
  } finally { logged.mockRestore(); }
};

test("a lane question's form carries the captures it names, each once and in the order named", async () => {
  const w = await captureWorld(snapshotOf(["home.png", "shots/home.png", "shots/menu.JPG", "wide.webp", "unnamed.png", "report.md"]));
  const lines = await logsOf(() => w.ask(
    "Ship /run/out/shots/menu.JPG and home.png\uC785\uB2C8\uB2E4? See https://example.test/unnamed.png and report.md",
    ["Approve home.png", "Reject"], [null, "Keep C:\\out\\shots\\home.png/wide.webp"],
  ));
  expect(lines).toEqual([]);
  expect(w.toodo.uploads).toEqual(["menu.JPG", "home.png", "home.png", "wide.webp"]);
  expect(w.toodo.replies.map((r) => r.attachments)).toEqual([[41, 42, 43, 44]]);
  expect(w.details()).toEqual(["근거", "대기"]);
});

test("a lane question naming no image never queries the runner", async () => {
  const w = await captureWorld(snapshotOf(["home.png"]));
  expect(await logsOf(() => w.ask("Use https://example.test/home.png or home.png.bak?"))).toEqual([]);
  expect(w.queries()).toBe(0);
  expect(w.toodo.replies).toHaveLength(1);
  expect(w.toodo.replies[0]).not.toHaveProperty("attachments");
});

test("a named image that is not in the lane's output is logged only", async () => {
  const w = await captureWorld(snapshotOf(["home.png"]));
  expect(await logsOf(() => w.ask("Rename logo.png?"))).toEqual(["LANE_CAPTURE_NOT_FOUND ap-12-1 logo.png: not in DORI_LANE_OUT; not attached"]);
  expect(w.toodo.replies[0]).not.toHaveProperty("attachments");
  expect(w.details()).toEqual(["근거", "대기"]);
});

test("a failed or invalid snapshot, or a failed upload, still posts the form and tells the owner", async () => {
  const down = await captureWorld(undefined);
  down.world.runnerDown = true;
  expect(await logsOf(() => down.ask("Ship home.png?"))).toEqual([expect.stringMatching(/^LANE_CAPTURES_FAILED ap-12-1: /)]);
  expect(down.toodo.replies).toHaveLength(1);
  expect(down.details()).toEqual(["근거", "대기", "캡처"]);

  const invalid = await captureWorld({ ...snapshotOf(["home.png"]), sha256: "0".repeat(64) });
  expect(await logsOf(() => invalid.ask("Ship home.png?"))).toEqual([expect.stringMatching(/^LANE_CAPTURES_FAILED ap-12-1: .*digest/)]);
  expect(invalid.details()).toEqual(["근거", "대기", "캡처"]);

  const refused = await captureWorld(snapshotOf(["home.png", "menu.png"]), { failUpload: "home.png" });
  expect(await logsOf(() => refused.ask("Ship home.png and menu.png?"))).toEqual([expect.stringMatching(/^TOODO_CHAT_UPLOAD_FAILED ap-12-1 home\.png: /)]);
  expect(refused.toodo.replies[0]?.attachments).toEqual([41]);
  expect(refused.details()).toEqual(["근거", "대기", "캡처"]);
});

test("laneFollowUps reads the follow-up lines of a lane's summary.md, gives none for a missing file, and logs each line it drops", () => {
  const root = mkdtempSync(join(tmpdir(), "lane-toodo-"));
  dirs.push(root);
  const stateDir = join(root, "state"), out = laneOutputDir(stateDir, "ap-1-1");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(laneFollowUps(stateDir, "ap-1-1", "English")).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, LANE_SUMMARY_NAME), [
      "what: Fixed the sort order", "follow-up: Add paging to the results | The list gets long", "follow-up: Revisit ap-1-1 later | It may regress",
    ].join("\n"));
    expect(laneFollowUps(stateDir, "ap-1-1", "English")).toEqual([{ what: "Add paging to the results", why: "The list gets long" }]);
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual([expect.stringMatching(/^LANE_FOLLOW_UPS_SKIPPED ap-1-1: follow-up\.what EXEC_DETAIL: lane key/)]);
  } finally { errors.mockRestore(); }
});
