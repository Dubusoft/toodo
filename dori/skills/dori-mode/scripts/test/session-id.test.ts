import { expect, test } from "bun:test";

import type { Runner } from "../src/run.ts";
import { resolveSession, sessionDirFor, sessionDirOf } from "../src/session-id.ts";

const SESSION = "22222222-2222-4222-8222-222222222222";
const STARTED = "Fri Jan 15 08:00:00 2027";
const FILE = `2027-01-15T08-00-01-000Z_${SESSION}.jsonl`;

/** hc reports the pane's shell 10; `ps -o lstart` answers the agent's start time and other ps calls print nothing. */
const run: Runner = async (argv) => {
  if (argv[0] === "hc") return { code: 0, err: "", out: JSON.stringify({ address: "t1", state: "live", pid: 10 }) };
  if (argv[0] === "ps" && argv[2] === "lstart=") return { code: 0, err: "", out: `${STARTED} UTC` };
  return { code: 0, err: "", out: "" };
};

const resolve = async (cmd: string) => {
  const listed: string[] = [];
  const hit = await resolveSession("hc:t1", "/old/lead", [{ pid: 101, ppid: 10, cmd }], {
    run, sessionsDir: "/s", listDir: (dir) => { listed.push(dir); return [FILE]; },
  });
  return { hit, listed };
};

test("a lead launched with --session-dir reports that directory, and its start-time lookup lists it", async () => {
  const { hit } = await resolve(`omo --session-id ${SESSION} --session-dir /s/--new-lead--`);
  expect(hit).toEqual({ id: SESSION, via: "argv", pid: 101, dir: "/s/--new-lead--" });
  expect(sessionDirOf(hit, "/s", "/old/lead")).toBe("/s/--new-lead--");
  const fallback = await resolve("omo --session-dir /s/--new-lead--");
  expect(fallback.hit).toEqual({ id: SESSION, via: "start-time", pid: 101, dir: "/s/--new-lead--" });
  expect(fallback.listed).toEqual(["/s/--new-lead--"]);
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

test("without --session-dir the session directory still comes from the cwd", async () => {
  const { hit, listed } = await resolve("omo");
  expect(hit).toEqual({ id: SESSION, via: "start-time", pid: 101 });
  expect(listed).toEqual([sessionDirFor("/s", "/old/lead")]);
  expect(sessionDirOf(hit, "/s", "/old/lead")).toBe(sessionDirFor("/s", "/old/lead"));
});
