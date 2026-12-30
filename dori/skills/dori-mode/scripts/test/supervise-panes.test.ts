import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../src/run.ts";
import { RetryingDelivery, Supervisor } from "../src/supervise.ts";
import { plainShell, stopLead, UNCONFIRMED_LIMIT } from "../src/lead-process.ts";
import { writeJournal } from "./fakes.ts";
import { fixture, isLaunch, restartStarts, TAKE_FIRST, taken, restartSession, launchedSessions, quiet } from "./supervise-fixture.ts";

test("a lead terminal closed by hand is recreated as a new dori-lead hc terminal and cold-started with the pending events", async () => {
  const f = fixture();
  f.cold();
  // The owner closes the lead's terminal: the process is gone with it.
  f.world.panes.splice(f.world.panes.indexOf(f.pane), 1);
  f.noAgent();
  const run = f.deps.run;
  const persisted: string[] = [];
  const supervisor = new Supervisor({ ...f.deps, run, config: { ...f.deps.config } }, { persistLeadPane: (pane) => { persisted.push(pane); } });
  supervisor.enqueue("inbound:1", "INBOUND hello");
  const retries: string[] = [];
  const delivery = new RetryingDelivery({
    now: f.clock.now, flush: () => supervisor.flush(), repair: () => supervisor.repairLeadPane(),
    enqueue: () => {}, notify: async () => {}, log: (line) => { retries.push(line); },
  }, "boot");
  const lines = await quiet(async () => {
    await delivery.tick();
    while (!delivery.due) f.clock.at += 1000;
    await delivery.tick();
  });
  expect(retries).toEqual([expect.stringMatching(/^SUPERVISOR_RETRY lead pane hc:t1 does not exist; attempt 1/)]);
  const made = f.calls.find((call) => call[0] === "hc" && call[2] === "run") ?? [];
  expect(made.slice(0, 8)).toEqual(["hc", "--json", "run", "--bg", "--no-parent", "--no-notify", "--cwd", "/repo"]);
  expect(made.slice(8)).toEqual(["--label", "dori.lead=1", "--name", "dori-lead", "--", expect.any(String)]);
  expect(persisted).toEqual(["hc:t2"]);
  expect(lines).toContain("LEAD_PANE_RECREATED hc:t1 -> hc:t2");
  const [launched] = launchedSessions(f);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(f.calls.find((call) => isLaunch(call))?.[3]).toBe("t2");
  expect(f.prompt()).toContain(TAKE_FIRST);
  expect(lines).toContain(`LEAD_RESTARTED hc:t2 ${launched}`);
  expect(restartSession(f)).toBeUndefined();
  expect(delivery.due).toBe(true);
  expect(taken(f)).toEqual(["inbound:1\tINBOUND hello"]);
});

test("a starting restart is never typed into a pane whose foreground is an agent, and launches once a plain shell is back", async () => {
  const f = fixture();
  // The issue's case: the journal is past "stopping" (a recreated pane or a hung retry) and the owner started omo by hand.
  writeJournal(f.state.dir, ({ events: [{ id: "x", line: "INBOUND x" }], restart: { session: "22222222-2222-4222-8222-222222222222", events: [{ id: "x", line: "INBOUND x" }], offset: 0, phase: "starting" } }));
  // "stopping" already logged the cold batch before the launch.
  writeFileSync(join(f.state.dir, "lead-events.log"), `${JSON.stringify({ id: "x", line: "INBOUND x" })}\n`);
  await expect(new Supervisor(f.deps).flush()).rejects.toThrow("LEAD_PANE_BUSY hc:t1: foreground is not a plain shell (omo)");
  expect(restartStarts(f)).toHaveLength(0);
  expect(restartSession(f).phase).toBe("starting");
  f.noAgent();
  await quiet(() => new Supervisor(f.deps).flush());
  expect(launchedSessions(f)).toEqual(["22222222-2222-4222-8222-222222222222"]);
  expect(restartSession(f)).toBeUndefined();
});

test("a submitted launch that never confirms is abandoned after the limit: screen saved, pane replaced, fresh session", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.setConfirm(false);
  f.hang(1); // the launch never initialises: no holder file, no session jsonl
  const deps = { ...f.deps, run: f.deps.run, config: { ...f.deps.config } };
  // One supervisor process: the recreated pane id lives in its deps (and in config through persistLeadPane).
  const supervisor = new Supervisor(deps);
  supervisor.enqueue("stuck", "INBOUND stuck");
  const lines = await quiet(async () => {
    for (let i = 1; i < UNCONFIRMED_LIMIT; i++) {
      await expect(supervisor.flush()).rejects.toThrow("STARTUP_UNCONFIRMED");
      expect(restartSession(f)).toMatchObject({ phase: "submitted", unconfirmed: i });
    }
    await expect(supervisor.flush()).rejects.toThrow("lead pane recreated as hc:t2");
  });
  const [launched] = launchedSessions(f);
  const pending = restartSession(f);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(pending).toMatchObject({ phase: "starting", unconfirmed: 0, events: [{ id: "stuck", line: "INBOUND stuck" }] });
  expect(pending.session).not.toBe(launched);
  // the never-confirmed process was stopped by its exact session, then the screen was read before the pane closed
  expect(f.calls.filter((call) => call[0] === "kill" && call[2] === "201")).toHaveLength(1);
  const read = f.calls.findIndex((call) => call.join(" ") === "hc --json read t1 --lines 80");
  const killed = f.calls.findIndex((call) => call[0] === "kill" && call[2] === "201");
  const closed = f.calls.findIndex((call) => call.join(" ") === "hc --json kill t1");
  expect(read).toBeGreaterThanOrEqual(0);
  expect(killed).toBeGreaterThan(read);
  expect(closed).toBeGreaterThan(killed);
  const saved = readdirSync(f.state.dir).filter((name) => name.startsWith("lead-pane-hc_t1-"));
  expect(saved).toHaveLength(1);
  expect(readFileSync(join(f.state.dir, saved[0] ?? ""), "utf8")).toBe("❯ ");
  expect(lines).toContain(`LEAD_PANE_SCREEN_SAVED hc:t1 ${join(f.state.dir, saved[0] ?? "")}`);
  expect(lines).toContain("LEAD_PANE_RECREATED hc:t1 -> hc:t2");
  expect(existsSync(join(f.state.dir, `lead-${launched}.md`))).toBe(false);
  // the next backoff retry launches the fresh session into the new pane
  f.setConfirm(true);
  await quiet(() => supervisor.flush());
  expect(launchedSessions(f)).toEqual([launched, pending.session]);
  expect(f.calls.filter((call) => isLaunch(call)).at(-1)?.[3]).toBe("t2");
  expect(restartSession(f)).toBeUndefined();
});

test("argv-less foreground entries never crash, and a pane held by a process the supervisor did not start is left open while the lead moves to a new pane", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.hang(1);
  let foreign = false;
  // After the launch the old terminal runs something else (the owner's own omo); hc shows its foreground without argv.
  const run: Runner = async (argv, options) => {
    if (argv[0] === "hc" && argv[2] === "get" && argv[3] === "t1" && foreign) {
      f.calls.push([...argv]);
      return { code: 0, err: "", out: JSON.stringify({ address: "t1", state: "live", cwd: "/repo", created_ms: 1, pid: 10, status: null, foreground: { pid: 300, name: "node" } }) };
    }
    const out = await f.deps.run(argv, options);
    if (isLaunch(argv)) foreign = true;
    return out;
  };
  const deps = { ...f.deps, run, config: { ...f.deps.config } };
  const supervisor = new Supervisor(deps);
  supervisor.enqueue("owner", "INBOUND owner");
  const lines = await quiet(async () => {
    for (let i = 1; i <= UNCONFIRMED_LIMIT; i++) {
      await expect(supervisor.flush()).rejects.toThrow(i < UNCONFIRMED_LIMIT ? "STARTUP_UNCONFIRMED" : "lead pane recreated as hc:t2");
    }
  });
  expect(lines).toContain("LEAD_PANE_LEFT hc:t1: its foreground is not the supervisor's; left open, nothing in it stopped");
  expect(lines).toContain("LEAD_PANE_RECREATED hc:t1 -> hc:t2");
  expect(f.calls.some((call) => call[0] === "hc" && call[2] === "kill")).toBe(false);
  expect(f.calls.some((call) => call[0] === "kill" && (call[2] === "300" || call[2] === "301"))).toBe(false);
  const pending = restartSession(f);
  expect(pending.phase).toBe("starting");
  expect(pending.session).not.toBe(launchedSessions(f)[0]);
  // the fresh session launches into the new pane's shell, never into the process left in the old one
  f.noAgent();
  await quiet(() => supervisor.flush());
  expect(launchedSessions(f)).toEqual([expect.any(String), pending.session]);
  expect(f.calls.filter((call) => isLaunch(call)).map((call) => call[3])).toEqual(["t1", "t2"]);
  expect(restartSession(f)).toBeUndefined();
});

test("an old lead that never leaves its pane is moved to a new pane after the limit: screen saved, only its own tree killed, owner told once", async () => {
  const f = fixture();
  // A stuck lead whose terminal broke mid-draw: SIGKILL is sent but the process stays in the pane's foreground.
  writeJournal(f.state.dir, { events: [{ id: "x", line: "INBOUND x" }], restart: { session: "22222222-2222-4222-8222-222222222222", events: [{ id: "x", line: "INBOUND x" }], offset: 0, phase: "stopping", force: true } });
  f.world.screen = "0;276;0c11;rgb:1e1e/1e1e/2e2e\\0;276;0c11;rgb:1e1e/1e1e/2e2e";
  let stuck = true;
  const run: Runner = async (argv, options) => {
    if (argv[0] === "kill" && argv[2] === "101" && stuck) { f.calls.push([...argv]); return { code: 0, out: "", err: "" }; }
    // killing the old terminal ends what the kill could not
    if (argv[0] === "hc" && argv[2] === "kill" && argv[3] === "t1") { stuck = false; f.noAgent(); }
    return f.deps.run(argv, options);
  };
  const posted: string[] = [];
  const supervisor = new Supervisor({ ...f.deps, run, config: { ...f.deps.config } }, { announce: async (text) => { posted.push(text); } });
  const lines = await quiet(async () => {
    for (let i = 1; i < UNCONFIRMED_LIMIT; i++) {
      await expect(supervisor.flush()).rejects.toThrow("old lead has not exited");
      expect(restartSession(f)).toMatchObject({ phase: "stopping", unconfirmed: i });
    }
    await expect(supervisor.flush()).rejects.toThrow("LEAD_PANE_REPLACED");
    expect(restartSession(f)).toMatchObject({ phase: "starting", unconfirmed: 0 });
    // the next retry starts a fresh lead in the new pane
    await supervisor.flush();
  });
  const saved = readdirSync(f.state.dir).filter((name) => name.startsWith("lead-pane-hc_t1-"));
  expect(saved).toHaveLength(1);
  expect(readFileSync(join(f.state.dir, saved[0] ?? ""), "utf8")).toBe(f.world.screen);
  const read = f.calls.findIndex((call) => call.join(" ") === "hc --json read t1 --lines 80");
  const created = f.calls.findIndex((call) => call[0] === "hc" && call[2] === "run");
  const closed = f.calls.findIndex((call) => call.join(" ") === "hc --json kill t1");
  expect(read).toBeGreaterThanOrEqual(0);
  expect(created).toBeGreaterThan(read);
  expect(closed).toBeGreaterThan(created);
  // only the lead's own tree (process, child, detached session-owned monitor): never the shell or another agent
  expect(new Set(f.calls.filter((call) => call[0] === "kill" && call[1] === "-KILL").map((call) => call[2]))).toEqual(new Set(["101", "102", "103"]));
  expect(f.calls.filter((call) => isLaunch(call)).map((call) => call[3])).toEqual(["t2"]);
  expect(lines).toContain(`LEAD_RESTARTED hc:t2 22222222-2222-4222-8222-222222222222`);
  expect(restartSession(f)).toBeUndefined();
  await supervisor.announcementsSettled();
  expect(posted.filter((text) => text.includes("hc:t2"))).toHaveLength(1);
  expect(posted.find((text) => text.includes("hc:t2"))).toContain(join(f.state.dir, saved[0] ?? ""));
});

test("what an old occupant left above the launch line (its own words, a broken terminal's escape replies) cannot block readiness; a startup error after it still does", async () => {
  for (const [after, ready] of [["❯ ", true], ["Error: No API key found for anthropic", false]] as const) {
    const f = fixture();
    f.cold();
    f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
    const run: Runner = async (argv, options) => {
      const out = await f.deps.run(argv, options);
      if (isLaunch(argv)) f.world.screen = `the previous lead: the quota cache hit its rate limit\n0;276;0c11;rgb:1e1e/1e1e/2e2e\n$ ${argv[5]}\n${after}`;
      return out;
    };
    const supervisor = new Supervisor({ ...f.deps, run });
    supervisor.enqueue("x", "INBOUND x");
    const flushed = quiet(() => supervisor.flush());
    if (ready) {
      const lines = await flushed;
      expect(lines).toContain(`LEAD_RESTARTED hc:t1 ${launchedSessions(f)[0]}`);
    } else await expect(flushed).rejects.toThrow("STARTUP_UNCONFIRMED");
  }
});

test("an unconfirmed session that did initialise is never killed or relaunched past the limit", async () => {
  const f = fixture();
  f.cold();
  f.noAgent(); // Exercise process-launch confirmation rather than the reusable-process path.
  f.setConfirm(false); // e.g. blocked on a dialog: hc never reports it ready, but omo wrote its holder file
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("blocked", "INBOUND blocked");
  await quiet(async () => {
    for (let i = 1; i <= UNCONFIRMED_LIMIT + 1; i++) await expect(supervisor.flush()).rejects.toThrow("STARTUP_UNCONFIRMED");
  });
  const [launched] = launchedSessions(f);
  expect(launchedSessions(f)).toHaveLength(1);
  expect(restartSession(f)).toMatchObject({ session: launched, phase: "submitted", unconfirmed: UNCONFIRMED_LIMIT + 1 });
  expect(f.calls.some((call) => (call[0] === "kill" && call[2] === "201") || (call[0] === "hc" && (call[2] === "kill" || call[2] === "run")))).toBe(false);
});

/**
 * The fixture as a Windows host: `ps` and `kill` are not found (code 127), Win32_Process lists the lead (pid 101 under
 * shell 10, a quoted backslash `omo.exe` path with --session-id), its child 102 and an orphan 103 in CRLF lines, and
 * `taskkill` of the lead ends it in the fixture's pane. With `failing`, every taskkill exits with that code instead.
 */
const windowsHost = (f: ReturnType<typeof fixture>, failing?: number) => {
  const calls: string[][] = [];
  let leadAlive = true;
  const run: Runner = async (argv, options) => {
    calls.push([...argv]);
    if (argv[0] === "ps" || argv[0] === "kill") return { code: 127, out: "", err: `Executable not found in $PATH: "${argv[0]}"` };
    if (argv[0] === "powershell.exe" && argv.at(-1)?.startsWith("Get-CimInstance Win32_Process")) {
      const lead = leadAlive
        ? `101 10 "C:\\Users\\owner\\AppData\\Local\\omo\\omo.exe" --session-id ${f.session()}\r\n102 101 tail -F events\r\n`
        : "";
      return { code: 0, err: "", out: `${lead}103 1 tail -F orphan\r\n10 1 C:\\Windows\\System32\\cmd.exe\r\n` };
    }
    if (argv[0] === "taskkill") {
      if (failing !== undefined) return { code: failing, out: "", err: "ERROR: Access is denied." };
      if (argv[2] === "101" && leadAlive) { leadAlive = false; f.noAgent(); }
      return { code: 0, out: "", err: "" };
    }
    return f.deps.run(argv, options);
  };
  return { calls, deps: { ...f.deps, run, platform: "win32" } };
};

test("on Windows a lead stop ends the lead's own tree with taskkill and never runs ps or kill", async () => {
  const f = fixture();
  const host = windowsHost(f);
  expect(await stopLead(host.deps, true)).toBe(true);
  expect(host.calls.filter((call) => call[0] === "taskkill")).toEqual([
    ["taskkill", "/PID", "102", "/T", "/F"],
    ["taskkill", "/PID", "101", "/T", "/F"],
  ]);
  expect(host.calls.some((call) => call[0] === "ps" || call[0] === "kill" || call.includes("ps"))).toBe(false);
});

test("on Windows a taskkill failure other than not-found stops the restart as an owned lead process it cannot stop", async () => {
  const f = fixture();
  await expect(stopLead(windowsHost(f, 1).deps, true)).rejects.toThrow("cannot stop owned lead process 102");
  // A pid taskkill no longer finds (an earlier /T took it) is not a failure.
  const gone = fixture();
  const host = windowsHost(gone, 128);
  gone.noAgent();
  expect(await stopLead(host.deps, true)).toBe(true);
});

test("a foreground process group other than the shell is not a plain shell", () => {
  expect(plainShell({ shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10, argv: ["/usr/bin/zsh"] }] })).toBe(true);
  expect(plainShell({ shell_pid: 10, foreground_process_group_id: 300, foreground_processes: [{ pid: 10, argv: ["/usr/bin/zsh"] }] })).toBe(false);
  expect(plainShell({ foreground_processes: [] })).toBe(false);
});
