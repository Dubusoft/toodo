import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Runner } from "../src/run.ts";
import { Supervisor } from "../src/supervise.ts";
import { SOFT_RELEASE_GRACE_MS, SOFT_SESSION_SETTLE_MS } from "../src/lead-soft-restart.ts";
import { requestLeadRestart } from "../src/lead-restart.ts";
import { withState, writeJournal } from "./fakes.ts";
import { readWakes, SQLITE_FILE, SqliteStore } from "../src/store.ts";
import { POINTER_PREFIX } from "../src/supervise-push.ts";
import { TransientSuperviseError } from "../src/supervise-journal.ts";
import { launchDrift } from "../src/lead-process.ts";
import { cleanups, fixture, isLaunch, isTyped, restartStarts, TAKE_FIRST, taken, restartSession, quiet } from "./supervise-fixture.ts";

test.each(["idle", "done"])("an %s cold lead switches session, model and thinking without relaunching omo", async (status) => {
  // Given a reusable process; even its own environment and its shell must survive cleanup.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } });
  f.cold();
  f.pane.agent_status = status;
  const old = f.session();
  const base = f.deps.run;
  const run: Runner = async (argv, options) => {
    if (argv[0] === "ps" && argv[1] === "eww") return { code: 0, out: `PI_SESSION_ID=${["101", "10"].includes(argv.at(-1) ?? "") ? old : "other"}`, err: "" };
    return base(argv, options);
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("soft", "INBOUND soft");
  // When the cold delivery restarts it.
  const lines = await quiet(() => supervisor.flush());
  // Then the four submissions are ordered and all confirmation uses the actual new id.
  const texts = f.calls.filter((call) => isTyped(call) && !call[5]?.startsWith(POINTER_PREFIX)).map((call) => call[5]);
  expect(texts.slice(0, 3)).toEqual(["/new", "/model test/other", "/thinking high"]);
  expect(texts).toHaveLength(4);
  // The prompt itself is typed, on one line; no prompt file exists for the new lead to miss.
  expect(texts[3]).toStartWith("Dori mode. ");
  expect(texts[3]).toContain(TAKE_FIRST);
  expect(texts[3]).not.toContain("\n");
  expect(f.calls.some((call) => isTyped(call) && /lead-[0-9a-f-]{36}\.md/.test(call[5] ?? ""))).toBe(false);
  expect(readdirSync(f.state.dir).filter((name) => /^lead-.*\.md$/.test(name))).toEqual([]);
  expect(f.session()).not.toBe(old);
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
  expect(f.calls.filter((call) => call[0] === "kill")).toEqual([]);
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
  expect(lines).toContain(`LEAD_RESTARTED hc:t1 ${f.session()}`);
  expect(readWakes(f.state.dir, 0).at(-1)?.session).toBe(f.session());
  // argv still names the old session: a later event must nevertheless reach the new, warm session.
  supervisor.enqueue("after", "INBOUND after");
  await supervisor.flush();
  expect(restartStarts(f)).toHaveLength(1);
});

test.each(["request", "context cap", "stale cache"])("a restart due to %s relaunches a lead in a different cwd", async (trigger) => {
  const f = fixture({}, { pwd: "/old repo", cwd: "/old repo" });
  const supervisor = new Supervisor(f.deps);
  if (trigger === "request") requestLeadRestart(f.deps.config, f.clock.now());
  else {
    if (trigger === "context cap") appendFileSync(f.file, `${JSON.stringify({ message: { usage: { totalTokens: 1_000_000 } } })}\n`);
    else f.cold();
    supervisor.enqueue("moved", "INBOUND moved");
  }
  const lines = await quiet(() => supervisor.flush());
  expect(restartStarts(f).map((call) => isLaunch(call) ? call[5]?.split(" && ")[0] : call[5])).toEqual(["cd /repo"]);
  expect(lines.filter((line) => line.startsWith("LEAD_CWD_MOVED "))).toEqual([
    expect.stringContaining("hc:t1 lead runs in /old repo, leadCwd is /repo"),
  ]);
  expect(lines).toContain(`LEAD_RESTARTED hc:t1 ${f.session()}`);
});

test.each(["renamed alias", "retargeted alias", "unchanged alias"])("lead restart respects cwd for a %s", async (scenario) => {
  const state = withState();
  cleanups.push(state.done);
  const physical = join(state.dir, "physical");
  const old = join(state.dir, "lead");
  const next = join(state.dir, "new-lead");
  mkdirSync(physical);
  mkdirSync(next);
  const physicalCwd = realpathSync(physical);
  symlinkSync(scenario === "retargeted alias" ? next : physical, old);
  const leadCwd = scenario === "renamed alias" ? physical : old;
  const f = fixture({ leadCwd }, { paneCwd: old, pwd: old, cwd: physicalCwd });
  const supervisor = new Supervisor(f.deps);
  requestLeadRestart(f.deps.config, f.clock.now());
  const lines = await quiet(() => supervisor.flush());
  const moved = scenario !== "unchanged alias";
  expect(restartStarts(f).map((call) => isLaunch(call) ? call[5]?.split(" && ")[0] : call[5])).toEqual([moved ? `cd ${leadCwd}` : "/new"]);
  expect(lines.filter((line) => line.startsWith("LEAD_CWD_MOVED "))).toHaveLength(moved ? 1 : 0);
  expect(lines).toContain(`LEAD_RESTARTED hc:t1 ${f.session()}`);
});

/** `launch` with the word after `flag` replaced, when it has that flag. */
const withValue = (launch: readonly string[], flag: string, value: string): string[] => launch.map((word, i) => launch[i - 1] === flag ? value : word);

test("an idle lead launched with other --exclude-tools gets a process restart", async () => {
  // Given a lead launched by an older build that still excluded ask_user_question.
  const f = fixture({}, {
    cmd: (launch) => {
      const at = launch.indexOf("--exclude-tools");
      if (at >= 0) return withValue(launch, "--exclude-tools", `${launch[at + 1]},ask_user_question`).join(" ");
      const prompt = launch.findLastIndex((word) => word.startsWith("@"));
      return [...launch.slice(0, prompt), "--exclude-tools", "ask_user_question", ...launch.slice(prompt)].join(" ");
    },
  });
  const supervisor = new Supervisor(f.deps);
  requestLeadRestart(f.deps.config, f.clock.now());
  const lines = await quiet(() => supervisor.flush());
  // Then /new, which keeps argv, is not used: the process is relaunched.
  expect(restartStarts(f).map((call) => isLaunch(call) ? call[5]?.split(" && ")[0] : call[5])).toEqual(["cd /repo"]);
  expect(lines.filter((line) => line.startsWith("LEAD_ARGV_CHANGED "))).toEqual([
    expect.stringMatching(/^LEAD_ARGV_CHANGED hc:t1 lead was launched with different arguments \(.*ask_user_question.*\); process restart instead of a soft restart$/),
  ]);
  expect(lines).toContain(`LEAD_RESTARTED hc:t1 ${f.session()}`);
});

test("an idle lead differing only in model, thinking and prompt still gets a soft restart", async () => {
  // The session id and directory are what identify the running lead, so they stay; launchDrift's own test covers them.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } }, {
    cmd: (launch) => {
      let running = withValue(launch, "--model", "old/model");
      running = withValue(running, "--thinking", "low");
      return running.map((word) => word.startsWith("@") ? "@/tmp/old prompt.md" : word).join(" ");
    },
  });
  const supervisor = new Supervisor(f.deps);
  requestLeadRestart(f.deps.config, f.clock.now());
  const lines = await quiet(() => supervisor.flush());
  expect(restartStarts(f).map((call) => call[5])).toEqual(["/new"]);
  expect(lines.some((line) => line.startsWith("LEAD_ARGV_CHANGED "))).toBe(false);
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
});

test("launchDrift compares only what a soft restart keeps", () => {
  const expected = ["omo", "--permission-preset", "full-access", "--session-id", "new", "--session-dir", "/s/new dir", "--no-skills", "--exclude-tools", "a,b", "--model", "x/y", "--thinking", "high", "@/tmp/new prompt.md"];
  const same = "bun /opt/senpi/dist/bundle/cli.js --permission-preset full-access --session-id old --session-dir /s/old --no-skills --exclude-tools a,b --model=p/q @/tmp/p.md";
  expect(launchDrift(same, expected)).toEqual([]);
  // omo adds its own --senpi-* flags to the process it runs.
  expect(launchDrift(same.replace(" --permission-preset", " --senpi-osc7577-token-fd=6 --permission-preset"), expected)).toEqual([]);
  expect(launchDrift(same.replace("a,b", "a,b,ask_user_question"), expected)).toEqual(["missing a,b", "extra a,b,ask_user_question"]);
  expect(launchDrift(same.replace(" --no-skills", ""), expected)).toEqual(["missing --no-skills"]);
  expect(launchDrift(same.replace("--no-skills --exclude-tools a,b", "--exclude-tools a,b --no-skills"), expected)).toEqual(["argument order"]);
  // A command the supervisor did not launch is never compared.
  expect(launchDrift("omo --resume", expected)).toEqual([]);
});

test("a soft restart without a new session file falls back to a process launch", async () => {
  // Given a live idle process that accepts commands but never persists the prompt.
  const f = fixture();
  f.cold();
  f.softEvidence(false);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("fallback", "INBOUND fallback");
  const before = f.clock.now();
  // When its evidence deadline expires.
  const lines = await quiet(() => supervisor.flush());
  // Then the same batch is launched once through the hard path.
  expect(f.clock.now() - before).toBeGreaterThanOrEqual(20_000);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(f.calls.filter((call) => call[0] === "kill").map((call) => call[2])).toContain("101");
  expect(lines.filter((line) => line.startsWith("LEAD_SOFT_RESTART_FAILED "))).toHaveLength(1);
  expect(lines.some((line) => line.endsWith("; falling back to a process restart"))).toBe(true);
  expect(f.log()).toEqual([{ id: "fallback", line: "INBOUND fallback" }]);
  expect(restartSession(f)).toBeUndefined();
});

test("a soft restart types nothing after /new until the new session has started", async () => {
  // Given omo back at its editor right after /new while the new session is still starting for three seconds.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } });
  f.cold();
  f.startDelay(3_000);
  const base = f.deps.run;
  const sends: [string, number, number | undefined][] = [];
  const run: Runner = async (argv, options) => {
    if (argv[0] === "ps" && argv[1] === "eww") return { code: 0, out: "PI_SESSION_ID=other", err: "" };
    if (isTyped(argv) && argv[5] !== "/new" && !argv[5]?.startsWith(POINTER_PREFIX)) sends.push([argv[5] ?? "", f.clock.now(), f.startedAt()]);
    return base(argv, options);
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("soft-start", "INBOUND soft");
  // When the cold delivery restarts it in place.
  const lines = await quiet(() => supervisor.flush());
  // Then /model, /thinking and the prompt are typed only once the new session has started and settled.
  expect(sends.map(([text]) => text.split(" ")[0])).toEqual(["/model", "/thinking", "Dori"]);
  for (const [, at, started] of sends) expect(at - (started ?? Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(SOFT_SESSION_SETTLE_MS);
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
});

test("a /new session that never starts falls back to a process launch without typing more", async () => {
  // Given omo that accepts /new but never starts the new session.
  const f = fixture({ leadModel: { model: "test/soft", thinking: "high" } });
  f.cold();
  f.startDelay(Number.POSITIVE_INFINITY);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("soft-stall", "INBOUND stall");
  // When its start deadline expires.
  const lines = await quiet(() => supervisor.flush());
  // Then no further command is typed into it and the batch is launched once through the hard path.
  expect(f.calls.filter((call) => isTyped(call) && /^\/(model|thinking) |^Dori mode\. /.test(call[5] ?? ""))).toEqual([]);
  expect(lines.filter((line) => line.startsWith("LEAD_SOFT_RESTART_FAILED new session did not start after /new"))).toHaveLength(1);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(f.log()).toEqual([{ id: "soft-stall", line: "INBOUND stall" }]);
});

test.each([
  ["a bare model the session already runs", { model: "soft", thinking: "high" }, undefined, ["/thinking high"]],
  ["a bare model the session does not run", { model: "other", thinking: "high" }, "test/default", ["/model test/other", "/thinking high"]],
  ["the qualified model the session already runs", { model: "test/soft", thinking: "high" }, undefined, ["/thinking high"]],
] as const)("a soft restart compares and types %s as provider/model", async (_name, leadModel, defaultModel, commands) => {
  // Given a lead model from the config, journal or lead-restart, while the /new session runs test/soft.
  const f = fixture({ leadModel, ...(defaultModel ? { defaultModel } : {}) });
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("soft-model", "INBOUND model");
  // When the cold delivery restarts it in place.
  const lines = await quiet(() => supervisor.flush());
  // Then only a differing value is typed, and a model always with its provider.
  const texts = f.calls.filter((call) => isTyped(call) && !call[5]?.startsWith(POINTER_PREFIX)).map((call) => call[5]);
  expect(texts.slice(1, -1)).toEqual([...commands]);
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
});

test("a soft restart waits out the agent release gap while omo switches to the /new session", async () => {
  // Given omo whose pane shows no agent from one second after /new until three seconds after it.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } });
  f.cold();
  f.releaseAfterNew(1_000, 2_000);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("soft-gap", "INBOUND gap");
  // When the cold delivery restarts it in place.
  const lines = await quiet(() => supervisor.flush());
  // Then the same process is reused: nothing is killed or launched.
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
  expect(lines.some((line) => line.startsWith("LEAD_SOFT_RESTART_FAILED "))).toBe(false);
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
  expect(f.calls.filter((call) => call[0] === "kill").map((call) => call[2])).not.toContain("101");
});

test.each([["dead", 1_000, Infinity, true], ["missing past the grace", 1_000, 60_000, false]] as const)("a lead %s after /new falls back to one process launch", async (_name, delay, gap, dead) => {
  // Given omo that exits after /new, or whose agent never comes back.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } });
  f.cold();
  f.releaseAfterNew(delay, gap, dead);
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("soft-dead", "INBOUND dead");
  const before = f.clock.now();
  // When the cold delivery restarts it.
  const lines = await quiet(() => supervisor.flush());
  // Then a dead process fails the soft path at once, a missing agent only after the grace, and one launch follows.
  const failed = lines.filter((line) => line.startsWith("LEAD_SOFT_RESTART_FAILED "));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toContain("reused lead is not live");
  if (dead) expect(f.clock.now() - before).toBeLessThan(SOFT_RELEASE_GRACE_MS);
  else expect(f.clock.now() - before).toBeGreaterThanOrEqual(SOFT_RELEASE_GRACE_MS);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(f.log()).toEqual([{ id: "soft-dead", line: "INBOUND dead" }]);
  expect(restartSession(f)).toBeUndefined();
});

test("a soft fallback preserves the journaled offset and records each batch event once", async () => {
  // Given a soft entry whose log grows after its offset was journaled.
  const f = fixture();
  f.cold();
  const base = f.deps.run;
  let offset: number | undefined;
  const run: Runner = async (argv, options) => {
    if (isTyped(argv) && argv[5] === "/new") {
      offset = restartSession(f).offset;
      appendFileSync(join(f.state.dir, "lead-events.log"), `${JSON.stringify({ id: "later", line: "INBOUND later" })}\n`);
      return { code: 1, out: "", err: "send failed" };
    }
    return base(argv, options);
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("first", "INBOUND first");
  supervisor.enqueue("second", "INBOUND second");
  // When the first command fails and a hard launch takes over.
  await quiet(() => supervisor.flush());
  // Then neither batch recording nor the soft-entry tail offset is repeated.
  expect(f.log()).toEqual([
    { id: "first", line: "INBOUND first" }, { id: "second", line: "INBOUND second" }, { id: "later", line: "INBOUND later" },
  ]);
  expect(offset).toBeGreaterThan(0);
  expect(f.prompt()).toContain(`tail -c +${(offset ?? 0) + 1} -F`);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
});

test.each([false, true])("a live omo blocks hard launch after soft failure, recovery=%s", async (recovery) => {
  // Given a soft failure before /new, or its recovered intent, and kills that have not taken effect.
  const f = fixture();
  f.cold();
  const event = { id: "guarded", line: "INBOUND guarded" };
  if (recovery) {
    const log = `${JSON.stringify(event)}\n`;
    writeFileSync(join(f.state.dir, "lead-events.log"), log);
    writeJournal(f.state.dir, {
      events: [event], restart: { session: randomUUID(), events: [event], offset: Buffer.byteLength(log), phase: "soft-failed" },
    });
  }
  const old = f.session();
  const base = f.deps.run;
  const kills: string[][] = [];
  const run: Runner = async (argv, options) => {
    if (argv[0] === "kill") {
      kills.push([...argv]);
      return { code: 0, out: "", err: "" };
    }
    // hc types and submits in one call: a failed send of /new reaches nothing.
    return isTyped(argv) && argv[5] === "/new" ? { code: 1, out: "", err: "send failed before /new" } : base(argv, options);
  };
  const deps = { ...f.deps, run };
  const supervisor = new Supervisor(deps);
  if (!recovery) supervisor.enqueue(event.id, event.line);
  // When forced cleanup still reports omo in the foreground.
  await expect(quiet(() => supervisor.flush())).rejects.toBeInstanceOf(TransientSuperviseError);
  // Then launch was not typed, and the same transaction remains retryable with its events.
  expect(kills.some((call) => call[2] === "101")).toBe(true);
  expect(f.session()).toBe(old);
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
  expect(restartSession(f)).toMatchObject({ phase: "soft-failed", events: [event] });
  expect(f.log()).toEqual([event]);
  // Once the shell actually returns, recovery can admit exactly one launch.
  f.noAgent();
  await quiet(() => new Supervisor(deps).flush());
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(restartSession(f)).toBeUndefined();
  expect(f.log()).toEqual([event]);
});

test("a soft restart ignores existing quota lines during commands and quota text after the prompt", async () => {
  // Given normal output mentioning quota before /new and after the startup prompt.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } });
  f.cold();
  f.world.screen = "Discussion of quota and rate limit handling\n❯ ";
  f.onWait(async () => { f.world.screen = "Startup prompt read: quota and rate limit handling\n❯ "; });
  const base = f.deps.run;
  const run: Runner = async (argv, options) => argv[0] === "ps" && argv[1] === "eww"
    ? { code: 0, out: "PI_SESSION_ID=other", err: "" } : base(argv, options);
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("soft-quota-text", "INBOUND soft");
  // When the new session persists the prompt pointer.
  const lines = await quiet(() => supervisor.flush());
  // Then live session evidence succeeds without killing or relaunching omo.
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
  expect(lines.some((line) => line.startsWith("LEAD_SOFT_RESTART_FAILED "))).toBe(false);
  expect(f.calls.filter((call) => call[0] === "kill")).toEqual([]);
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
  expect(f.calls.filter((call) => isTyped(call)).map((call) => call[5]).slice(0, 3)).toEqual([
    "/new", "/model test/other", "/thinking high",
  ]);
});

test("a soft command whose first Enter only accepts the autocomplete is entered again before the next command", async () => {
  // Given omo's editor: typed text shows on the prompt line, and a command with an argument opens an autocomplete
  // whose first Enter accepts the selection without submitting.
  const f = fixture({ leadModel: { model: "test/other", thinking: "high" } });
  f.cold();
  f.world.screen = "❯ ";
  const base = f.deps.run;
  let editor = "";
  let popup = false;
  const submitted: string[] = [];
  const run: Runner = async (argv, options) => {
    if (argv[0] === "ps" && argv[1] === "eww") return { code: 0, out: "PI_SESSION_ID=other", err: "" };
    // hc pastes the text and presses Enter in one `send`; `keys` presses Enter again.
    if (isTyped(argv)) {
      editor += argv[5] ?? "";
      popup = editor.startsWith("/") && editor.includes(" ");
    }
    if (isTyped(argv) || (argv[0] === "hc" && argv[2] === "keys")) {
      if (popup) {
        popup = false;
        f.pane.revision++;
        f.world.screen = `❯ ${editor}`;
        f.calls.push([...argv]);
        return { code: 0, out: "", err: "" };
      }
      submitted.push(editor);
      editor = "";
    }
    const result = await base(argv, options);
    f.world.screen = `❯ ${editor}`;
    return result;
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("soft-popup", "INBOUND soft");
  // When the cold delivery restarts it in place.
  const lines = await quiet(() => supervisor.flush());
  // Then each command is submitted on its own line and the soft restart succeeds.
  expect(submitted.slice(0, 3)).toEqual(["/new", "/model test/other", "/thinking high"]);
  expect(submitted[3]).toStartWith("Dori mode. ");
  expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${f.session()}`);
  expect(f.calls.filter((call) => isLaunch(call))).toEqual([]);
});

test.each([false, true])("soft evidence only accepts prompt files modified at or after soft entry, stale=%s", async (stalePrompt) => {
  // Given a historical jsonl that cannot be read as a regular file.
  const f = fixture();
  f.cold();
  const stale = join(dirname(f.file), `${randomUUID()}.jsonl`);
  mkdirSync(stale);
  utimesSync(stale, (f.clock.now() - 1) / 1000, (f.clock.now() - 1) / 1000);
  const startedAt = f.clock.now();
  let promptWritten = false;
  if (stalePrompt) f.onWait(async () => {
    if (promptWritten) return;
    promptWritten = true;
    const file = join(dirname(f.file), `${f.session()}.jsonl`);
    utimesSync(file, (startedAt - 1) / 1000, (startedAt - 1) / 1000);
  });
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("mtime", "INBOUND mtime");
  // When the prompt file's mtime is either just before or exactly at soft entry.
  const lines = await quiet(() => supervisor.flush());
  // Then only current evidence confirms; stale evidence exhausts the bounded deadline.
  expect(lines.some((line) => line.startsWith("LEAD_SOFT_RESTARTED "))).toBe(!stalePrompt);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(stalePrompt ? 1 : 0);
  if (stalePrompt) expect(f.clock.now() - startedAt).toBeGreaterThanOrEqual(20_000);
  expect(f.clock.now() - startedAt).toBeLessThan(30_000);
});

test.each([false, true])("a missing held-session jsonl is skipped during restart, force=%s", async (force) => {
  // Given a scanned holder whose jsonl cannot be statted because its target disappeared.
  const f = fixture();
  f.cold();
  const missing = randomUUID();
  const dir = dirname(f.file);
  mkdirSync(join(dir, "session-holders", missing), { recursive: true });
  writeFileSync(join(dir, "session-holders", missing, "101.json"), "{}");
  symlinkSync(join(dir, "removed-session"), join(dir, `${missing}.jsonl`));
  writeJournal(f.state.dir, {
    events: [], restart: { session: randomUUID(), events: [], offset: 0, phase: "stopping", force },
  });
  // When sessionFile (soft) or stopLead (hard) resolves the current session.
  await quiet(() => new Supervisor(f.deps).flush());
  // Then the absent file does not abort either restart path.
  expect(restartSession(f)).toBeUndefined();
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(force ? 1 : 0);
  if (!force) expect(f.calls.some((call) => isTyped(call) && call[5] === "/new")).toBe(true);
});

// hc types and submits in one `send`, so a failed Enter is a failed send.
test.each(["send", "busy", "screen"])("a soft %s failure forces a single hard fallback", async (failure) => {
  const f = fixture();
  f.cold();
  f.onWait(async () => { f.world.screen = "❯ "; });
  const base = f.deps.run;
  let failed = false;
  const run: Runner = async (argv, options) => {
    if (!failed && isTyped(argv)) {
      failed = true;
      if (failure === "send") return { code: 1, out: "", err: "send failed" };
      const result = await base(argv, options);
      if (failure === "busy") f.pane.agent_status = "working";
      if (failure === "screen") f.world.screen = "Cannot find module";
      return result;
    }
    return base(argv, options);
  };
  const supervisor = new Supervisor({ ...f.deps, run });
  supervisor.enqueue("toodo:chat:22", "INBOUND 11 22 owner retry");
  // When the step fails.
  const lines = await quiet(() => supervisor.flush());
  // Then a busy reused process is still stopped and the hard launch receives the batch exactly once.
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(f.calls.some((call) => call[0] === "kill" && call[2] === "101")).toBe(true);
  expect(lines.filter((line) => line.startsWith("LEAD_SOFT_RESTART_FAILED "))).toHaveLength(1);
  expect(taken(f)).toEqual(["toodo:chat:22\tINBOUND 11 22 owner retry"]);
});

test("recovering soft intent without evidence falls back without another new command", async () => {
  // Given intent persisted before any soft submission completed.
  const f = fixture();
  writeJournal(f.state.dir, { events: [], restart: { session: randomUUID(), events: [], offset: 0, phase: `soft:${f.session()}` } });
  // When the supervisor recovers.
  await quiet(() => new Supervisor(f.deps).flush());
  // Then no interactive command is replayed.
  expect(f.calls.some((call) => call[5] === "/new")).toBe(false);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(f.calls.some((call) => call[0] === "kill" && call[2] === "101")).toBe(true);
});

test("a journaled forced restart bypasses the soft path even for an idle lead", async () => {
  // Given a forced lifecycle transaction, not an ordinary owner restart request.
  const f = fixture();
  writeJournal(f.state.dir, { events: [], restart: { session: randomUUID(), events: [], offset: 0, phase: "stopping", force: true } });
  // When it is recovered.
  await quiet(() => new Supervisor(f.deps).flush());
  // Then only the process path is used.
  expect(f.calls.some((call) => call[5] === "/new")).toBe(false);
  expect(f.calls.filter((call) => isLaunch(call))).toHaveLength(1);
  expect(f.calls.some((call) => call[0] === "kill" && call[2] === "101")).toBe(true);
});

test.each([false, true])("recovering a soft restart, ready=%s, never resends the prompt", async (ready) => {
  // Given durable intent and evidence written before the supervisor crashed.
  const f = fixture();
  const old = f.session();
  const planned = randomUUID();
  const actual = randomUUID();
  const path = join(f.state.dir, `lead-${planned}.md`);
  writeFileSync(path, "startup");
  writeFileSync(join(dirname(f.file), `${actual}.jsonl`), `${JSON.stringify({ type: "message", message: { role: "user", content: path } })}\n`);
  utimesSync(join(dirname(f.file), `${actual}.jsonl`), 0, 0);
  const initial = { events: [], restart: { session: ready ? actual : planned, events: [], offset: 0, phase: ready ? `soft-ready:${planned}` as const : `soft:${old}` as const } };
  const seeded = new SqliteStore(join(f.state.dir, SQLITE_FILE), { create: true });
  try { seeded.save(initial, "normal"); } finally { seeded.close(); }
  // When recovery runs, only confirmation and cleanup are allowed.
  const lines = await quiet(() => new Supervisor(f.deps).flush());
  // Then it confirms the existing session without typing anything again.
  expect(f.calls.some((call) => isTyped(call) || isLaunch(call))).toBe(false);
  expect(lines).toContain(`LEAD_RESTARTED hc:t1 ${actual}`);
  if (!ready) expect(lines).toContain(`LEAD_SOFT_RESTARTED hc:t1 ${actual}`);
  expect(readWakes(f.state.dir, 0).at(-1)?.session).toBe(actual);
  expect(existsSync(path)).toBe(false);
  const saved = new SqliteStore(join(f.state.dir, SQLITE_FILE));
  try { expect(saved.read(false).restart).toBeUndefined(); } finally { saved.close(); }
});
