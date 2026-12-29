import { expect, test } from "bun:test";

import type { Runner } from "../src/run.ts";
import { findSessionFile, resolveSession, sessionDirFor, sessionDirOf } from "../src/session-id.ts";

const SESSION = "22222222-2222-4222-8222-222222222222";
const STARTED = "Fri Jan 15 08:00:00 2027";
const FILE = `2027-01-15T08-00-01-000Z_${SESSION}.jsonl`;

/** hc reports shell 10; `ps -o lstart` uses Korean locale names unless prefixed by `env LC_ALL=C`. */
const run: Runner = async (argv) => {
  if (argv[0] === "hc") return { code: 0, err: "", out: JSON.stringify({ address: "t1", state: "live", pid: 10 }) };
  const psAt = argv.indexOf("ps");
  if (psAt >= 0 && argv[psAt + 1] === "-o" && argv[psAt + 2] === "lstart=") {
    return { code: 0, err: "", out: psAt > 0 && argv[0] === "env" && argv[1] === "LC_ALL=C" ? `${STARTED} UTC` : "금  1월 15 08:00:00 2027" };
  }
  return { code: 0, err: "", out: "" };
};

const resolve = async (cmd: string) => {
  const listed: string[] = [];
  const hit = await resolveSession("hc:t1", "/old/lead", [{ pid: 101, ppid: 10, cmd }], {
    run, sessionsDir: "/s", listDir: (dir) => { listed.push(dir); return [FILE]; },
  });
  return { hit, listed };
};

test("on Windows a backslash-path omo.exe agent is found by its --session-id, and a miss runs no ps", async () => {
  const calls: string[][] = [];
  const win: Runner = async (argv, options) => { calls.push([...argv]); return run(argv, options); };
  const resolveWin = (cmd: string) => resolveSession("hc:t1", "C:\\repo", [
    { pid: 50, ppid: 10, cmd: "C:\\Users\\o\\omo\\omo.exe mcp serve" }, { pid: 101, ppid: 10, cmd },
  ], { run: win, sessionsDir: "/s", platform: "win32" });
  expect(await resolveWin(`"C:\\Users\\o\\AppData\\Local\\omo\\omo.exe" --session-id ${SESSION} --mode tui`))
    .toEqual({ id: SESSION, via: "argv", pid: 101 });
  expect(await resolveWin("C:\\Users\\o\\AppData\\Local\\omo\\omo.exe --mode tui")).toEqual({ id: "", via: "none", pid: 101 });
  expect(calls.some((call) => call.includes("ps"))).toBe(false);
});

test("a lead launched with --session-dir reports that directory, and its start-time lookup lists it", async () => {
  const { hit } = await resolve(`omo --session-id ${SESSION} --session-dir /s/--new-lead--`);
  expect(hit).toEqual({ id: SESSION, via: "argv", pid: 101, dir: "/s/--new-lead--" });
  expect(sessionDirOf(hit, "/s", "/old/lead")).toBe("/s/--new-lead--");
  const fallback = await resolve("omo --session-dir /s/--new-lead--");
  expect(fallback.hit).toEqual({ id: SESSION, via: "start-time", pid: 101, dir: "/s/--new-lead--" });
  expect(fallback.listed).toEqual(["/s/--new-lead--"]);
});

test("an agent that replaced its pane's shell is found as the pane's own process, and a shell that only names one is not", async () => {
  const deps = { run, sessionsDir: "/s", listDir: () => [] };
  const found = (cmd: string) => resolveSession("hc:t1", "/old/lead", [{ pid: 10, ppid: 1, cmd }], deps);
  expect(await found(`/opt/omo --session-id ${SESSION}`)).toEqual({ id: SESSION, via: "argv", pid: 10 });
  expect(await found(`/bin/sh -c exec /opt/omo --session-id ${SESSION}`)).toEqual({ id: "", via: "none" });
});

test("a child task session's shell is skipped and a later child's own session id resolves", async () => {
  const CHILD = "33333333-3333-4333-8333-333333333333";
  const childFile = `/h/.omo/agent/projects/p/senpi-task/children/st_x/sessions/st_x/2027-01-15T08-00-01-000Z_${CHILD}.jsonl`;
  const mainFile = `/h/.omo/agent/sessions/--old-lead--/${FILE}`;
  const psRun: Runner = async (argv) => argv[0] === "ps" && argv[1] === "eww"
    ? { code: 0, err: "", out: ` 102 -zsh PI_SESSION_ID=${CHILD} PI_SESSION_FILE=${childFile} PWD=/x\n 103 -zsh PWD=/x PI_SESSION_ID=${SESSION} PI_SESSION_FILE=${mainFile}\n` }
    : run(argv);
  const hit = await resolveSession("hc:t1", "/old/lead", [
    { pid: 101, ppid: 10, cmd: "omo" }, { pid: 102, ppid: 101, cmd: "-zsh" }, { pid: 103, ppid: 101, cmd: "-zsh" },
  ], { run: psRun, sessionsDir: "/s", listDir: () => [] });
  expect(hit).toEqual({ id: SESSION, via: "child-env", pid: 101 });
});

test("a closed lane's session file is the newest non-empty one, in its cwd's directory or in any named after its key", () => {
  const OTHER = "44444444-4444-4444-8444-444444444444";
  const STRAY = "55555555-5555-4555-8555-555555555555";
  const lane = "--Users-me-.toodo-worktree-toodo-ap-1-1--";
  const dirs: Record<string, string[]> = {
    "/s": [lane, "--Users-me-.toodo-worktree-toodo-ap-11-1--", "--elsewhere--"],
    [`/s/${lane}`]: [FILE, `2027-01-15T09-00-00-000Z_${OTHER}.jsonl`, `2027-01-16T00-00-00-000Z_${STRAY}.jsonl`, "notes.txt"],
    "/s/--Users-me-.toodo-worktree-toodo-ap-11-1--": [`2027-01-17T00-00-00-000Z_${STRAY}.jsonl`],
  };
  const sizes: Record<string, { size: number; mtimeMs: number }> = {
    [`/s/${lane}/${FILE}`]: { size: 10, mtimeMs: 2 },
    [`/s/${lane}/2027-01-15T09-00-00-000Z_${OTHER}.jsonl`]: { size: 10, mtimeMs: 1 },
    [`/s/${lane}/2027-01-16T00-00-00-000Z_${STRAY}.jsonl`]: { size: 0, mtimeMs: 3 },
    [`/s/--Users-me-.toodo-worktree-toodo-ap-11-1--/2027-01-17T00-00-00-000Z_${STRAY}.jsonl`]: { size: 10, mtimeMs: 9 },
  };
  const fs = { listDir: (dir: string) => dirs[dir] ?? [], stat: (path: string) => sizes[path] };
  expect(findSessionFile("/s", { key: "ap-1-1" }, fs)).toEqual({ id: SESSION, file: `/s/${lane}/${FILE}` });
  expect(findSessionFile("/s", { key: "ap-1-1", cwd: "/Users/me/.toodo/worktree/toodo-ap-1-1" }, fs)?.id).toBe(SESSION);
  sizes[`/s/${lane}/2027-01-15T09-00-00-000Z_${OTHER}.jsonl`] = { size: 10, mtimeMs: 2 };
  expect(findSessionFile("/s", { key: "ap-1-1" }, fs)?.id).toBe(OTHER);
  expect(findSessionFile("/s", { key: "ap-9-1" }, fs)).toBeUndefined();
  expect(findSessionFile("/s", { key: "ap-1-1", cwd: "/gone" }, fs)).toBeUndefined();
});

test("without --session-dir the session directory still comes from the cwd", async () => {
  const { hit, listed } = await resolve("omo");
  expect(hit).toEqual({ id: SESSION, via: "start-time", pid: 101 });
  expect(listed).toEqual([sessionDirFor("/s", "/old/lead")]);
  expect(sessionDirOf(hit, "/s", "/old/lead")).toBe(sessionDirFor("/s", "/old/lead"));
});

test("a runner in a Korean locale still finds the session by its start time", async () => {
  expect(Date.parse((await run(["ps", "-o", "lstart=", "-p", "101"])).out)).toBeNaN();
  expect((await resolve("omo")).hit).toEqual({ id: SESSION, via: "start-time", pid: 101 });
});
