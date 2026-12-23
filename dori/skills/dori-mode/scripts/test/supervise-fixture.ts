import { afterEach, expect } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { leadLaunchArgv } from "../src/supervise-lead-lifecycle.ts";
import { depsFor, fakeClock, leadTake, newWorld, withState, readJournal } from "./fakes.ts";
import { takeCarriedReminders } from "../src/inbox.ts";

export const cleanups: (() => void)[] = [];

afterEach(() => { for (const done of cleanups.splice(0)) done(); });

export const fixture = (extra: Record<string, unknown> = {}, runningLead: { readonly paneCwd?: string; readonly pwd?: string; readonly cwd?: string; readonly cmd?: (launch: readonly string[]) => string } = {}) => {
  const state = withState();
  cleanups.push(state.done);
  // The evidence deadline is measured on this clock, so a sleep must move it forward.
  // A /new session's model entry is written once this clock reaches its start time (Infinity: it never starts).
  let startDelay = 0;
  let startedAt: number | undefined;
  let pendingStart: { readonly at: number; readonly file: string } | undefined;
  const startPending = () => {
    if (!pendingStart || clock.at < pendingStart.at) return;
    appendFileSync(pendingStart.file, `${JSON.stringify({ type: "model_change", provider: "test", modelId: "soft" })}\n`);
    utimesSync(pendingStart.file, clock.at / 1000, clock.at / 1000);
    startedAt = clock.at;
    pendingStart = undefined;
  };
  // After /new omo's terminal integration can release the pane's agent for a moment while the old session shuts down;
  // `dead` instead ends the process for good.
  let release: { from: number; to: number; dead: boolean; pending?: { readonly delay: number; readonly gap: number; readonly dead: boolean } } | undefined;
  const syncRelease = () => {
    if (!release || clock.at < release.from) return;
    if (release.dead) { pid = 0; pane.agent = ""; pane.agent_status = "unknown"; return; }
    if (clock.at < release.to) { pane.agent = ""; pane.agent_status = "unknown"; return; }
    pane.agent = "omo";
    pane.agent_status = "idle";
    release = undefined;
  };
  const clock: ReturnType<typeof fakeClock> = { at: 1_800_000_000_000, now: () => clock.at, sleep: async (ms: number) => { clock.at += ms; startPending(); syncRelease(); } };
  const world = newWorld();
  const session = "11111111-1111-4111-8111-111111111111";
  const config = { sessionsDir: join(state.dir, "sessions"), leadCwd: "/repo", ...extra };
  const dir = sessionDirFor(config.sessionsDir, runningLead.paneCwd ?? "/repo");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2027-01-15T08-00-00-000Z_${session}.jsonl`);
  writeFileSync(file, "{}\n");
  utimesSync(file, clock.now() / 1000, clock.now() / 1000);
  const pane = { pane_id: "hc:t1", workspace_id: "", cwd: runningLead.paneCwd ?? "/repo", agent: "omo", agent_status: "idle", revision: 0 };
  world.panes.push(pane);
  let active = session;
  let launchedId = session;
  let pid = 101;
  let confirm = true;
  let admitted: string | undefined;
  let prompt: string | undefined;
  let onWait: (() => Promise<void>) | undefined;
  let hangs = 0;
  let softEvidence = true;
  let typed = "";
  let waiting = false;
  let terminals = 1;
  const auth: Record<string, string> = {};
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push([...argv]);
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0] === "omo" && argv[1] === "auth") return { code: 1, out: auth[argv[argv.indexOf("--provider") + 1] ?? ""] ?? "", err: "" };
    // The lead's command line is the launch the code builds unless the test gives the one an older launch used.
    const leadCmd = () => {
      const launch = leadLaunchArgv(deps, deps.config, launchedId, join(state.dir, `lead-${launchedId}.md`));
      return runningLead.cmd?.(launch) ?? launch.join(" ");
    };
    if (argv[0] === "ps" && argv[1] === "-A") return ok(pid ? `${pid} 10 ${leadCmd()}\n102 ${pid} tail -F events\n103 1 tail -F orphan\n104 1 other-agent\n10 1 /bin/bash` : "");
    if (argv[0] === "ps" && argv[1] === "eww") {
      if (argv.at(-1) === "101" && runningLead.pwd) return ok(`omo --session-id ${launchedId} PWD=${runningLead.pwd} SHELL=/bin/bash`);
      return ok(argv.at(-1) === "103" ? `tail -F orphan PI_SESSION_ID=${session}` : "PI_SESSION_ID=other");
    }
    if (argv[0] === "kill") {
      if (argv[2] === String(pid)) { pid = 0; pane.agent = ""; pane.agent_status = ""; }
      return ok();
    }
    if (argv[0] !== "hc") throw new Error(`unexpected ${argv.join(" ")}`);
    if (argv[1] === "--version") return ok("hc 0.1.22\n");
    const [verb, addr = ""] = argv.slice(2);
    const at = world.panes.find((p) => p.pane_id === `hc:${addr}`);
    // Terminal reads right after a launch stand where the lead's readiness is polled (onWait); any other call ends that window.
    if (verb === "ls") {
      if (waiting) await onWait?.();
      return ok(JSON.stringify({ terminals: world.panes.filter((p) => p.pane_id.startsWith("hc:")).map((p) => ({ address: p.pane_id.slice(3), state: "live" })) }));
    }
    if (verb === "get") {
      if (!at) return { code: 1, out: "", err: `no terminal ${addr}` };
      // Only the lead's terminal runs the fake omo; until confirmed (confirm false) its status never reads ready.
      const lead = at === pane;
      const state = lead && waiting && !confirm ? "unknown" : at.agent_status;
      return ok(JSON.stringify({
        address: addr, state: "live", cwd: at.cwd, created_ms: 1, pid: 10,
        status: at.agent ? { app: at.agent, state } : null,
        foreground: lead && pid ? { pid, argv: ["omo", "--session-id", launchedId], cwd: pid === 101 ? runningLead.cwd : undefined } : null,
      }));
    }
    waiting = false;
    if (verb === "run") {
      // A new terminal at the lead's cwd: the fixture's pane object (the one its fakes change) moves there; a terminal it
      // leaves behind stays a plain shell.
      const made = `t${++terminals}`;
      const old = world.panes.indexOf(pane);
      if (old >= 0) world.panes[old] = { pane_id: pane.pane_id, workspace_id: "", cwd: "/repo", agent: "", agent_status: "" };
      pane.pane_id = `hc:${made}`;
      world.panes.push(pane);
      return ok(JSON.stringify({ address: made }));
    }
    if (verb === "kill") {
      if (!at) return { code: 1, out: "", err: `no terminal ${addr}` };
      world.panes.splice(world.panes.indexOf(at), 1);
      return ok();
    }
    if (verb === "rm") return ok();
    // hc has no pane revision: each Enter shows on the screen (one more row past the prompt; a --lines read trims it).
    if (verb === "read") return ok(JSON.stringify({ text: `${world.screen}${"\n".repeat(pane.revision)}` }));
    const text = verb === "send" ? argv[5] ?? "" : undefined;
    if (text?.startsWith("cd ")) {
      admitted = text;
      const path = /@([^'\s]+)/.exec(admitted)?.[1];
      prompt = path ? readFileSync(path, "utf8") : undefined;
      active = /--session-id ([\w-]+)/.exec(admitted)?.[1] ?? "";
      launchedId = active;
      pid = 201;
      // A healthy omo writes its holder pid file at once; a hung cold start only creates the empty directory.
      const launchDir = sessionDirFor(config.sessionsDir, deps.config.leadCwd);
      mkdirSync(join(launchDir, "session-holders", active), { recursive: true });
      if (hangs > 0) hangs--;
      else writeFileSync(join(launchDir, "session-holders", active, `${pid}.json`), "{}");
      pane.agent = "omo";
      pane.agent_status = "idle";
      waiting = true;
      return ok();
    }
    if (text !== undefined) typed = text;
    if (verb === "send" || verb === "keys") {
      pane.revision++;
      if (typed === "/new") {
        active = randomUUID();
        startedAt = undefined;
        writeFileSync(join(dir, `${active}.jsonl`), `${JSON.stringify({ type: "session", id: active })}\n`);
        pendingStart = { at: clock.now() + startDelay, file: join(dir, `${active}.jsonl`) };
        startPending();
        if (release?.pending) {
          const { delay, gap, dead } = release.pending;
          release = { from: clock.now() + delay, to: clock.now() + delay + gap, dead };
          syncRelease();
        }
      }
      if (typed.startsWith("Dori mode. ")) {
        prompt = typed;
        if (softEvidence) {
          mkdirSync(join(dir, "session-holders", active), { recursive: true });
          writeFileSync(join(dir, "session-holders", active, `${pid}.json`), "{}");
          appendFileSync(join(dir, `${active}.jsonl`), `${JSON.stringify({ type: "message", message: { role: "user", content: typed } })}\n`);
          utimesSync(join(dir, `${active}.jsonl`), clock.now() / 1000, clock.now() / 1000);
        }
        await onWait?.();
      }
      return ok();
    }
    throw new Error(`unexpected ${argv.join(" ")}`);
  };
  const deps = { ...depsFor(world, clock, state.dir, config), run };
  const log = () => readFileSync(join(state.dir, "lead-events.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return {
    state, deps, pane, clock, calls, log, file, world, auth,
    cold: () => { clock.at += 300_000; },
    command: () => admitted,
    session: () => active,
    softEvidence: (value: boolean) => { softEvidence = value; },
    startDelay: (ms: number) => { startDelay = ms; },
    releaseAfterNew: (delay: number, gap: number, dead = false) => { release = { from: Infinity, to: Infinity, dead, pending: { delay, gap, dead } }; },
    startedAt: () => startedAt,
    prompt: () => prompt,
    setConfirm: (value: boolean) => { confirm = value; },
    hang: (launches: number) => { hangs = launches; },
    noAgent: () => { pid = 0; pane.agent = ""; pane.agent_status = ""; },
    onWait: (callback: () => Promise<void>) => { onWait = callback; },
  };
};

/** A launch line typed into an hc terminal (`hc send <addr> -- cd <dir> && omo ...`). */
export const isLaunch = (call: readonly string[]): boolean => call[0] === "hc" && call[2] === "send" && (call[5] ?? "").startsWith("cd ");

/** Text typed into an hc terminal other than a launch line (`hc send <addr> -- <text>`, one paste and Enter). */
export const isTyped = (call: readonly string[]): boolean => call[0] === "hc" && call[2] === "send" && !(call[5] ?? "").startsWith("cd ");

export const restartStarts = (f: ReturnType<typeof fixture>): string[][] =>
  f.calls.filter((call) => isLaunch(call) || (isTyped(call) && call[5] === "/new"));

/** The startup prompt's first instruction: every event past the take cursor is read with `dori inbox take`. */
export const TAKE_FIRST = "Run dori inbox take now";

/** What `dori inbox take` prints the lead now, as `id\tline`. */
export const taken = (f: ReturnType<typeof fixture>): string[] => leadTake(f.state.dir, { maxBytes: 16_384, now: f.clock.now() });

/**
 * What a new lead is handed, as `dori inbox take` prints it: the events past the cursor, then the cold start's carried
 * reminders. The startup prompt itself carries no event line (asserted here too). Takes, so call it once per handoff.
 */
export const handed = (f: ReturnType<typeof fixture>): string => {
  expect(f.prompt()?.split("\n").filter((line) => line.startsWith("{") || /^(UNRESOLVED|UNREPORTED|LAUNCH_QUEUE) /.test(line))).toEqual([]);
  return [...taken(f), ...takeCarriedReminders(f.state.dir)].join("\n");
};

/**
 * An omo session-lifecycle entry: the lead waits on `children` child tasks, `background` sources and the owner's answer
 * to the question calls `questions` since `since`.
 */
export const lifecycle = (children: number, since: number, background: { source: string; activeCount: number }[] = [], questions: string[] = []): string =>
  JSON.stringify({
    type: "custom", customType: "session-lifecycle", timestamp: new Date(since).toISOString(),
    data: {
      state: children ? "waiting_children" : questions.length ? "waiting_human" : "done", since: new Date(since).toISOString(),
      waitingOn: { children, background, human: questions.map((requestId) => ({ kind: "question", requestId })) },
    },
  }) + "\n";

export const restarted = (f: ReturnType<typeof fixture>): string[][] => f.calls.filter((call) => isLaunch(call) || call[0] === "kill");

export const restartSession = (f: ReturnType<typeof fixture>) => readJournal(f.state.dir).restart;

export const launchedSessions = (f: ReturnType<typeof fixture>) => f.calls.filter((call) => isLaunch(call)).map((call) => /--session-id ([\w-]+)/.exec(call[5] ?? "")?.[1]);

/** Captures console.log lines and silences console.error while `body` runs. */
export const quiet = async (body: () => Promise<void>): Promise<string[]> => {
  const lines: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  console.error = () => {};
  try { await body(); } finally { [console.log, console.error] = [log, error]; }
  return lines;
};

/** Model selections through either a process launch or the interactive model commands, in argv spelling. */
export const launches = (f: ReturnType<typeof fixture>) => f.calls.flatMap((call, i) => {
  if (isLaunch(call)) return [call[5] ?? ""];
  if (!isTyped(call) || !call[5]?.startsWith("/model ")) return [];
  const next = f.calls.slice(i + 1).find((item) => isTyped(item))?.[5];
  return [`--model ${call[5].slice("/model ".length)}${next?.startsWith("/thinking ") ? ` --thinking ${next.slice("/thinking ".length)}` : ""}`];
});

export const muted = async (work: () => Promise<void>) => {
  const original = console.log;
  console.log = () => {};
  try { await work(); } finally { console.log = original; }
};
