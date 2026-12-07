import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { LaunchError, launchLane, launchNextLine, validateLaunch } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let home: string; // a temp home whose .dori/state is the config stateDir: the real ~/.dori is never touched
beforeEach(() => {
  state = withState();
  home = join(state.dir, "home");
  mkdirSync(join(home, ".dori", "state"), { recursive: true });
});
afterEach(() => {
  state.done();
});

test("launchNextLine reports unconfirmed and error startup", () => {
  const expected = "LAUNCH_NEXT the lane is registered; cancel it with dori close test-key --cancelled --reason TEXT before relaunching";
  expect(launchNextLine("test-key", "STARTUP_UNCONFIRMED")).toBe(expected);
  expect(launchNextLine("test-key", "STARTUP_ERROR")).toBe(expected);
});

test("launchNextLine omits follow-up for successful startup", () => {
  expect(launchNextLine("test-key", "STARTUP_OK pane")).toBeUndefined();
});

const deps = (which: (cmd: string) => string | null = () => "/bin/lane-sandbox", world: World = newWorld()) => {
  const base = depsFor(world, fakeClock(Date.parse("2026-01-01T12:00:00.000Z")), join(home, ".dori", "state"));
  return { ...base, which, home, config: { ...base.config, stateDir: join(home, ".dori", "state"), laneSandbox: { command: ["lane-sandbox"] }, leadCwd: join(home, "work", "main") } } as typeof base;
};
// The fixture's ~/.dori is a directory, so it is the Toodo root with the names from before the move (worktrees/).
const refusal = (cwd: string, rule: string, where = "is inside") =>
  `--cwd ${cwd} ${where} the Toodo root ${join(home, ".dori")} (${rule}); start a local lane in a worktree under ${join(home, ".dori", "worktrees")}, or without --cwd in its own runner directory`;
const input = (extra: Record<string, string | true> = {}) => ({ key: "cwd-lane", title: "t", brief: join(state.dir, "brief.md"), done: "closed acme/app#3", ...extra });

test("a local --cwd inside the Toodo root passes only as a worktree or the lane's own runner dir, and the root's parent is refused", async () => {
  await validateLaunch(deps(), input({ cwd: join(home, ".dori", "worktrees", "default-platform") }));
  await validateLaunch(deps(), input({ cwd: join(home, ".dori", "runner", "lanes", "cwd-lane") }));
  const state = join(home, ".dori", "state", "wt");
  const attempt = validateLaunch(deps(), input({ cwd: state }));
  await expect(attempt).rejects.toBeInstanceOf(LaunchError);
  await expect(attempt).rejects.toThrow(refusal(state, "cwd-root-subtree"));
  const other = join(home, ".dori", "runner", "lanes", "other-lane");
  await expect(validateLaunch(deps(), input({ cwd: other }))).rejects.toThrow(refusal(other, "cwd-root-subtree"));
  await expect(validateLaunch(deps(), input({ cwd: home }))).rejects.toThrow(refusal(home, "cwd-root-ancestor", "holds"));
});

test("--cwd outside the root and --machine pass; a --pane lane and a missing sandbox command get the same refusal inside it", async () => {
  const inState = join(home, ".dori", "state", "x");
  await validateLaunch(deps(), input({ cwd: join(home, "work", "wt") }));
  await validateLaunch(deps(), input({ cwd: inState, machine: "box" }));
  await expect(validateLaunch(deps(), input({ cwd: inState, pane: "w:p3" }))).rejects.toThrow(/\(cwd-root-subtree\)/);
  // A missing wrapper no longer lets the lane run unsandboxed: the cwd is still refused, and launch refuses SANDBOX_MISSING.
  await expect(validateLaunch(deps(() => null), input({ cwd: inState }))).rejects.toThrow(/\(cwd-root-subtree\)/);
  await Bun.write(join(state.dir, "brief.md"), "goal\n");
  await expect(launchLane(deps(() => null), input({ cwd: join(home, "work", "wt") }))).rejects.toThrow(/^SANDBOX_MISSING cwd-lane: lane-sandbox is not on PATH/);
});

test("9 a local launch without --cwd names none to its runner and records the directory the runner reports", async () => {
  await Bun.write(join(state.dir, "brief.md"), "goal\n");
  const world = newWorld();
  const own = join(home, ".dori", "runner", "lanes", "cwd-lane");
  world.startResult = { pane: "w-cwd-lane:p1", tab: "w-cwd-lane:t1", startup: { verdict: "ok", detail: "" }, cwd: own };
  const d = deps(undefined, world);
  const { lane } = await launchLane(d, input());
  const sent = world.ops.find((o) => o.op === "start")?.args as Record<string, unknown>;
  expect(sent.key).toBe("cwd-lane");
  expect("cwd" in sent).toBe(false);
  expect(lane).toMatchObject({ cwd: own, cwdOrigin: "runner" });
  expect(await d.registry.read("cwd-lane")).toMatchObject({ cwd: own, cwdOrigin: "runner" });
});

test("a local launch with --cwd sends it and records it as given", async () => {
  await Bun.write(join(state.dir, "brief.md"), "goal\n");
  const given = join(home, "work", "wt");
  const second = newWorld();
  second.startResult = { pane: "w-wt-lane:p1", tab: "w-wt-lane:t1", startup: { verdict: "ok", detail: "" }, cwd: given };
  const { lane: explicit } = await launchLane(deps(undefined, second), input({ key: "wt-lane", cwd: given }));
  expect((second.ops.find((o) => o.op === "start")?.args as { cwd?: string }).cwd).toBe(given);
  expect(explicit).toMatchObject({ cwd: given, cwdOrigin: "explicit" });
});

test("--sandbox makes a --pane launch inside the Toodo root refused", async () => {
  await expect(validateLaunch(deps(), input({ cwd: join(home, ".dori", "wt"), pane: "w:p3", sandbox: true }))).rejects.toThrow(/\(cwd-root-subtree\)/);
});
