import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER } from "../src/lane-file-contract.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import { laneOutputFiles, laneTaskFiles, pullRequestRef, recordLaneMilestone, recordLaneTransition } from "../src/lane-toodo.ts";
import type { Lane } from "../src/registry.ts";
import { ToodoWriteFailed } from "../src/toodo-client.ts";
import { fakeLaneTaskWriter, testTunables } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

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

test("a lane's output attaches its images, GIFs and videos to the thread and its report too to the task, never secrets, data or dot files", () => {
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
  expect(laneOutputFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["a.png", "image/png"], ["b.gif", "image/gif"],
  ]);
  expect(laneTaskFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["not-adopted.md", "text/markdown"], ["report.md", "text/markdown"], ["a.png", "image/png"],
    ["b.gif", "image/gif"],
  ]);
});
