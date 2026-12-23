import { expect, test } from "bun:test";
import type { Clock, Ran, Runner } from "../src/run.ts";
import { laneTree, reapLaneTree } from "../src/runner/lane-reap.ts";
import { hcAnswer, newHcWorld } from "./runner-hc-world.ts";

type FakeProc = { ppid: number; cmd: string; onTerm: "exit" | "ignore" };

/**
 * A host whose process table is `procs`: `ps` lists it, `kill -TERM` ends a process that exits on TERM, `kill -KILL`
 * ends any. Every kill is recorded as `<sig> <pid>`; `hc` calls are answered by a scripted hc whose pane hc:t1 has
 * shell pid 100. A `windows` host has no `ps` or `kill`: Windows PowerShell lists Win32_Process in CRLF lines, and
 * `taskkill` (with `/F` as KILL) signals, recorded the same way.
 */
const host = (procs: Record<number, FakeProc>, windows = false) => {
  const table = new Map(Object.entries(procs).map(([pid, p]) => [Number(pid), p]));
  const kills: string[] = [];
  const world = newHcWorld();
  world.panes = [{ pane_id: "hc:t1", shellPid: 100 }];
  const run: Runner = async (argv) => {
    if (windows && (argv[0] === "ps" || argv[0] === "kill")) return { code: 127, out: "", err: `Executable not found in $PATH: "${argv[0]}"` } as Ran;
    if (argv[0] === "powershell.exe" && argv.at(-1)?.startsWith("Get-CimInstance Win32_Process")) {
      const out = [...table].map(([pid, p]) => `${pid} ${p.ppid} ${p.cmd}\r\n`).join("");
      return { code: 0, out, err: "" } as Ran;
    }
    if (argv[0] === "taskkill") {
      const [sig, pid] = [argv.includes("/F") ? "KILL" : "TERM", Number(argv[argv.indexOf("/PID") + 1])];
      kills.push(`${sig} ${pid}`);
      const p = table.get(pid);
      if (!p) return { code: 128, out: "", err: "not found" } as Ran;
      if (sig === "KILL" || p.onTerm === "exit") table.delete(pid);
      return { code: 0, out: "", err: "" } as Ran;
    }
    if (argv[0] === "ps") {
      const out = [...table].map(([pid, p]) => `${pid} ${p.ppid} ${p.cmd}`).join("\n");
      return { code: 0, out, err: "" } as Ran;
    }
    if (argv[0] === "kill") {
      const [sig, pid] = [argv[1]?.slice(1) ?? "", Number(argv[2])];
      kills.push(`${sig} ${pid}`);
      const p = table.get(pid);
      if (!p) return { code: 1, out: "", err: "no such process" } as Ran;
      if (sig === "KILL" || p.onTerm === "exit") table.delete(pid);
      return { code: 0, out: "", err: "" } as Ran;
    }
    return hcAnswer(world, argv) ?? ({ code: 0, out: "", err: "" } as Ran);
  };
  const clock: Clock & { at: number } = { at: 0, now: () => clock.at, sleep: async (ms) => { clock.at += ms; } };
  /** The lane's TUI exits: its children are reparented to pid 1, as the omo supervisor's own process group is. */
  const tuiExits = (pid: number): void => {
    table.delete(pid);
    for (const p of table.values()) if (p.ppid === pid) p.ppid = 1;
  };
  return { run, clock, kills, table, tuiExits };
};

const SUPERVISOR = "omo --internal-rpc-host-supervisor --owner-fd 3";
const HOST = "omo --mode rpc --multi-session";

/** Lane hc:t1 (shell 100, TUI 200, supervisor 300, host 301) beside another lane (shell 900, its supervisor 910). */
const twoLanes = (onTerm: FakeProc["onTerm"] = "exit"): Record<number, FakeProc> => ({
  100: { ppid: 1, cmd: "-zsh", onTerm: "exit" },
  200: { ppid: 100, cmd: "omo --model m1", onTerm: "exit" },
  300: { ppid: 200, cmd: SUPERVISOR, onTerm },
  301: { ppid: 300, cmd: HOST, onTerm },
  900: { ppid: 1, cmd: "-zsh", onTerm: "exit" },
  910: { ppid: 900, cmd: SUPERVISOR, onTerm: "exit" },
});

test("laneTree takes every process below the pane's shell and nothing of another lane", async () => {
  const h = host(twoLanes());
  expect((await laneTree(h.run, "hc:t1")).map((p) => p.pid).sort()).toEqual([200, 300, 301]);
});

test("reapLaneTree sends TERM to the survivors and no KILL when they exit within the grace", async () => {
  const h = host(twoLanes());
  const tree = await laneTree(h.run, "hc:t1");
  h.tuiExits(200);
  expect(await reapLaneTree(h.run, h.clock, tree)).toBe(2);
  expect(h.kills).toEqual(["TERM 300", "TERM 301"]);
  expect(h.clock.at).toBe(500);
  expect(h.table.has(910)).toBe(true);
});

test("reapLaneTree sends KILL after the grace to a survivor that ignores TERM", async () => {
  const h = host(twoLanes("ignore"));
  const tree = await laneTree(h.run, "hc:t1");
  h.tuiExits(200);
  expect(await reapLaneTree(h.run, h.clock, tree, 2_000)).toBe(2);
  expect(h.kills).toEqual(["TERM 300", "TERM 301", "KILL 300", "KILL 301"]);
  expect(h.clock.at).toBe(2_000);
  expect([...h.table.keys()].sort()).toEqual([100, 900, 910]);
});

test("reapLaneTree never signals a process outside the pre-close tree or a pid reused by another command", async () => {
  const h = host(twoLanes());
  const tree = await laneTree(h.run, "hc:t1");
  h.tuiExits(200);
  h.table.delete(301);
  h.table.set(301, { ppid: 1, cmd: "/usr/bin/some-other-program", onTerm: "exit" });
  h.table.set(911, { ppid: 910, cmd: HOST, onTerm: "exit" });
  expect(await reapLaneTree(h.run, h.clock, tree)).toBe(1);
  expect(h.kills).toEqual(["TERM 300"]);
  expect([...h.table.keys()].sort()).toEqual([100, 301, 900, 910, 911]);
});

test("reapLaneTree signals nothing for an empty tree or a tree that already exited", async () => {
  const h = host(twoLanes());
  expect(await reapLaneTree(h.run, h.clock, [])).toBe(0);
  const tree = await laneTree(h.run, "hc:t1");
  for (const pid of [200, 300, 301]) h.table.delete(pid);
  expect(await reapLaneTree(h.run, h.clock, tree)).toBe(0);
  expect(h.kills).toEqual([]);
  expect(h.clock.at).toBe(0);
});

test("on Windows the tree comes from Win32_Process and taskkill stops it, forced only after the grace", async () => {
  const h = host(twoLanes("ignore"), true);
  const tree = await laneTree(h.run, "hc:t1", "win32");
  expect(tree.map((p) => `${p.pid} ${p.cmd}`).sort()).toEqual(["200 omo --model m1", `300 ${SUPERVISOR}`, `301 ${HOST}`]);
  h.tuiExits(200);
  expect(await reapLaneTree(h.run, h.clock, tree, 2_000, "win32")).toBe(2);
  expect(h.kills).toEqual(["TERM 300", "TERM 301", "KILL 300", "KILL 301"]);
  expect([...h.table.keys()].sort()).toEqual([100, 900, 910]);
});

test("laneTree is empty when the pane reports no shell", async () => {
  const h = host(twoLanes());
  expect(await laneTree(h.run, "hc:t9")).toEqual([]);
});
