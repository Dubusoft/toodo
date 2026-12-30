import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { resolveToodoHome } from "../../../../../../server/src/home/root.ts";
import { acquireSlot, pidAlive } from "../heavy-slot.ts";
import { watchSimulators } from "../heavy-simulators.ts";
import { sampleLoad1 } from "../host-guard.ts";
import { LANE_CALL_BUDGET_MS, RUNNER_STOPPING } from "./lane-socket.ts";
import { isReportKind } from "./report-kinds.ts";
import { bannedTermsIn } from "../owner-post.ts";
import { laneSecretExec, SECRET_NAMES_ENV, type ExecGrant } from "./lane-secret-exec.ts";
import { realClock, run as realRun, type Clock, type Runner } from "../run.ts";
import { SECRET_NAME } from "../secret-name.ts";
import { oneLine, realUnicode } from "../line-text.ts";
import type { Connector, Transport } from "./transport.ts";

/**
 * The `dori` a lane runs on a worker machine (design 3.4): the runner bundle in lane mode, set by `DORI_LANE_KEY`. It
 * takes only `report` (and `report ack <id>`), `claim-done`, `lane status`, `heavy`, `secret names|env|exec|run`
 * (run alias `host <op>`) and the read-only `toodo get|search|context|document`, and only for the lane's own key; any
 * other subcommand exits 2 with `DORI_CLI_LANE_ONLY <cmd>`, a removed one with `DORI_CLI_REMOVED` and what replaces it
 * (REMOVED_COMMANDS). A report goes to the runner's lane socket with the lane's token, read from the file
 * `DORI_LANE_TOKEN_FILE` names (or, for a lane an older runner started, `DORI_LANE_TOKEN` itself), so the runner
 * accepts it only from the lane it started. `heavy` uses the host's `<root>/heavy/slot.N` directories (heavyDirOf),
 * the same ones `dori heavy` on the host takes, so every footer on a machine shares one slot count.
 */

/** The flags a lane's `dori report` and `dori claim-done` take. */
export const LANE_REPORT_OPTIONS = {
  text: { type: "string" }, evidence: { type: "string" },
  to: { type: "string" }, token: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export const LANE_CLI_COMMANDS = ["report", "claim-done", "lane", "heavy", "secret", "host", "toodo"] as const;

/**
 * The GitHub commands dori no longer has, each with the plain command that replaces it. A lane started before they were
 * removed still has them in its instructions, and its GIT_CONFIG_* variables make git ask `dori git-credential`.
 */
const REMOVED_COMMANDS: ReadonlyMap<string, string> = new Map([
  ["git", "git push or git fetch"], ["git-credential", "git push or git fetch"], ["pr", "gh pr create or gh pr view"],
]);

/**
 * What a removed command prints. Such a lane also keeps the sandbox it was started with, which hides this machine's gh
 * and git sign-ins; only a relaunch gives it the current one, and recover.ts relaunches a working lane whose agent is
 * gone.
 */
const removedNotice = (command: string, plain: string): string =>
  `DORI_CLI_REMOVED dori ${command} was removed: use plain ${plain}. If git or gh has no sign-in here, this lane still runs in the sandbox it was started with. While dori lane status says working: keep the work committed in the worktree, then stop this lane's own omo process (the ancestor of this shell), and Dori relaunches the lane with the same session in the current sandbox, usually within a few minutes. With any other status, or in a lane its owner drives in the terminal, Dori does not relaunch it: report blocked instead.`;

/**
 * The variable only the launch line sets, as a prefix of its one `eval "$(DORI_SECRET_ENV_LOAD=1 dori secret env)"` and
 * never exported, so the agent and its shells do not inherit it. Without it `secret env` prints the stored names and no
 * value: an agent shell's stdout is a pipe the TTY check cannot see, and its output lands in the session transcript.
 * Even then it exports no stored value: every secret reaches a process only through `secret exec`, so no shell command
 * (env, printenv, echo) can print it.
 */
export const SECRET_ENV_LOAD = "DORI_SECRET_ENV_LOAD";

/** How often a request tries the lane socket again, for up to `LANE_CALL_BUDGET_MS`. */
const LANE_SOCKET_RETRY_STEP_MS = 1_000;

type LaneCliDeps = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly connect: Connector;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Writes raw text (a secret command's output) to the lane's stdout or stderr; default `process.stdout`/`process.stderr`. */
  readonly write?: (stream: "stdout" | "stderr", text: string) => void;
  /** Whether `out` reaches a terminal; `secret env` then refuses rather than leave values in scrollback. Default false. */
  readonly stdoutIsTTY?: boolean;
  readonly heavyDir?: string;
  readonly clock?: Clock;
  readonly spawn?: (argv: readonly string[]) => Promise<number>;
  readonly readFile?: (path: string) => string;
  /** The runner directory holding `briefs/<key>.token`; default the Toodo root's `runner/`. */
  readonly runnerDir?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: string;
  /** Runs the Windows load sampler; default the real runner. */
  readonly run?: Runner;
};

/**
 * The lane's token: the content of `DORI_LANE_TOKEN_FILE`, else `DORI_LANE_TOKEN`, else `<runnerDir>/briefs/<key>.token`
 * (an adopted lane has no env var); undefined when none gives one.
 */
const laneToken = (deps: LaneCliDeps, key: string): string | undefined => {
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const fromFile = (path: string): string | undefined => { try { return read(path).trim() || undefined; } catch { return undefined; } };
  const file = deps.env.DORI_LANE_TOKEN_FILE;
  if (file) return fromFile(file);
  if (deps.env.DORI_LANE_TOKEN) return deps.env.DORI_LANE_TOKEN;
  return key ? fromFile(join(deps.runnerDir ?? resolveToodoHome(homedir()).runner, "briefs", `${key}.token`)) : undefined;
};

const heavyMaxLoad = (raw: string | undefined): number => {
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
};

export const heavyDirOf = (home: string = homedir()): string => join(resolveToodoHome(home).root, "heavy");

type Reply = { ok: boolean; code?: string; detail?: string; [k: string]: unknown };

/** The heavy admission load: the sampler's load1 on win32 (`loadavg()` is all zeros there), else the 1-minute load average. */
export const heavyLoad = (platform: string, run: Runner, runnerDir?: string): (() => Promise<number>) =>
  () => sampleLoad1(platform, run, runnerDir);

export const retryable = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  const text = `${typeof code === "string" ? code : ""} ${error instanceof Error ? error.message : String(error)}`;
  return /ENOENT|ECONNREFUSED|EPIPE|ECONNRESET/.test(text);
};

const CLOSED = "RUNNER_LANE_SOCKET_CLOSED the runner closed the lane socket without an answer";

/** Sends one request line and returns the reply line, or undefined when the runner closed the socket without one. */
const exchange = async (link: Transport, body: object): Promise<string | undefined> => {
  try {
    return await new Promise<string | undefined>((resolve) => {
      link.onLine(resolve);
      link.onClose(() => { resolve(undefined); });
      // A send throws only on a link that closed already. The socket carries newline-ended lines; without the newline
      // the runner never sees the request.
      try { link.send(`${JSON.stringify(body)}\n`); } catch { resolve(undefined); }
    });
  } finally {
    link.close("done");
  }
};

/**
 * Asks the runner, through its restart: a missing or refusing socket, a socket closed without an answer and a
 * `RUNNER_STOPPING` refusal are tried again every second for up to `LANE_CALL_BUDGET_MS` in all, with one line on
 * stderr when the wait starts. Without `repeatable` a request that went out unanswered is not sent again, because the
 * runner may have carried it out.
 */
const request = async (
  deps: Pick<LaneCliDeps, "connect" | "clock" | "err">, body: object, repeatable = true,
): Promise<Reply> => {
  const clock = deps.clock ?? realClock;
  const deadline = clock.now() + LANE_CALL_BUDGET_MS;
  let told = false;
  const pause = async (failure: string): Promise<void> => {
    if (clock.now() >= deadline) throw new Error(failure);
    if (!told) {
      told = true;
      deps.err("dori: the runner is not answering, probably restarting for an update; "
        + `waiting up to ${LANE_CALL_BUDGET_MS / 60_000} minutes for it, let this command run`);
    }
    await clock.sleep(LANE_SOCKET_RETRY_STEP_MS);
  };
  for (;;) {
    let link: Transport;
    try {
      link = await deps.connect();
    } catch (error) {
      if (!retryable(error)) throw error;
      const seconds = LANE_CALL_BUDGET_MS / 1000;
      await pause(`RUNNER_LANE_SOCKET_UNAVAILABLE the lane socket did not accept a connection for ${seconds} s`);
      continue;
    }
    const line = await exchange(link, body);
    if (line !== undefined) {
      const reply = JSON.parse(line) as Reply;
      if (reply?.code !== RUNNER_STOPPING) return reply;
    } else if (!repeatable) {
      throw new Error(`${CLOSED}; the command may have run, so it was not sent again: `
        + "check its effect before running it again");
    }
    await pause(CLOSED);
  }
};

type CheckedGrant = { readonly ok: true; readonly grant: ExecGrant } | { readonly ok: false; readonly message: string };

/** `command` (exec only) is the program's basename, never its arguments: the runner records it in its audit. */
const checkedGrant = async (deps: LaneCliDeps, key: string, exec: boolean, command?: string): Promise<CheckedGrant> => {
  const failed = (message: string): CheckedGrant => ({ ok: false, message: exec ? "RUNNER_SECRET_EXEC_FAILED" : message });
  const refused = (message: string): CheckedGrant => ({ ok: false, message: exec ? "RUNNER_SECRET_EXEC_REFUSED" : message });
  const token = laneToken(deps, key);
  if (!token) return refused("RUNNER_LANE_AUTH_FAILED no lane token: DORI_LANE_TOKEN_FILE unreadable or empty, no DORI_LANE_TOKEN, and no briefs/<key>.token");
  try {
    const reply = await request(deps, {
      kind: "secret", key, token, ...(exec ? { exec: true, ...(command ? { command } : {}) } : {}),
    });
    if (reply?.ok === false) {
      const message = `${reply.code ?? "RUNNER_LANE_REFUSED"} ${reply.detail ?? ""}`.trim();
      return reply.code === "RUNNER_SECRET_EXEC_FAILED" ? failed(message) : refused(message);
    }
    const malformed = "RUNNER_SECRET_FAILED the runner's grant is not a map of secret names to values";
    if (reply?.ok !== true || typeof reply.values !== "object" || reply.values === null || Array.isArray(reply.values)) return failed(malformed);
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries(reply.values)) {
      if (!SECRET_NAME.test(name) || typeof value !== "string" || value.includes("\0")) return failed(malformed);
      values[name] = value;
    }
    if (!exec) return { ok: true, grant: { values, revoked: [] } };
    // An older runner ignores `exec`; do not run without the new revocation metadata.
    if (!Array.isArray(reply.revoked) || !reply.revoked.every((name: unknown): name is string => typeof name === "string" && SECRET_NAME.test(name))) {
      return failed(malformed);
    }
    return { ok: true, grant: { values, revoked: reply.revoked } };
  } catch {
    return failed("RUNNER_SECRET_FAILED the runner's grant could not be read");
  }
};

const LANE_ONLY_TEXT = "inside a lane dori takes only report, claim-done, report ack, lane status and heavy, plus secret names|env|exec|run (run alias host <op>) and toodo get|search|context|document";
const SECRET_EXEC_USAGE = "usage: dori secret exec -- <command> [<arg> ...]";

const TOODO_USAGE = "usage: dori toodo get [<task id>] | dori toodo search <query> | dori toodo context [<task id>] | dori toodo document <document id> [<offset>] (read-only: Toodo writes go through dori report)";

/** What the lane is told when its runner predates the read `op`: this CLI only sends well-formed requests. */
const toodoOutdated = (op: string): string =>
  `RUNNER_OUTDATED the runner of this lane is older than this dori and does not serve toodo ${op}; read the task with dori toodo get <task id> until the runner restarts on the installed version`;

const REPORT_USAGE = "usage: dori report <key> <progress|blocked|milestone|done> --text \"...\" [--evidence \"...\"] | dori report <key> reply --to <message id> --token <token> --text \"<answer>\" | dori report <key> blocked --to <message id> --token <token> --text \"<why the lead should answer>\"";
const CLAIM_DONE_USAGE = "usage: dori claim-done <key> --evidence \"<merge SHA, ...>\"";

/** What `--help` (or `-h`) prints for each lane command. */
const LANE_HELP: Record<(typeof LANE_CLI_COMMANDS)[number], string> = {
  report: [
    REPORT_USAGE,
    "  Everything the owner is asked goes through omo's question tool ask_user_question, not a report; a lane without it asks",
    "  the lead with: blocked --text ...",
    "usage: dori report ack <id>",
  ].join("\n"),
  "claim-done": CLAIM_DONE_USAGE,
  lane: "usage: dori lane status [<key>]",
  heavy: "usage: dori heavy <label> -- <command ...>",
  secret: [
    "usage: dori secret run <op>",
    SECRET_EXEC_USAGE,
    "  secret exec runs the command in the lane with fresh store values and redacts its output",
    "usage: dori secret names",
    "  no secret value is in this lane's environment. Run anything needing a secret as dori secret exec -- <command>;",
    "  dori secret names lists the stored names, one per line, and prints no value",
    "  dori secret env lists the stored names on stderr and prints no value",
    "  production deploys and host work use dori secret run <op> or dori host <op>",
  ].join("\n"),
  host: [
    "usage: dori host <op>",
    "  same as dori secret run <op>: the supervisor host runs the registered command config secretCommands.<op> (a sandbox",
    "  probe, systemctl --user daemon-reload) outside the lane and prints its redacted output, exiting with its code.",
    "  On a worker, an op in its runner-config hostCommands runs on that worker host instead.",
    "  A refused op lists the ops this lane may run.",
  ].join("\n"),
  toodo: [
    TOODO_USAGE,
    "  get without an id shows this lane's own task (description, criteria, notes, refs) with its dependencies and related tasks",
    "  search finds the tasks of the lane task's workspace, best match first: search in the language the tasks are written in",
    "  context shows what still holds of a task (default: this lane's): description, criteria, conclusion, decisions in force,",
    "  open blockers, what its prerequisites concluded, and the start and id of its documents. Its cut names what was left out;",
    "  the get_task and get_task_document it names are get and document here",
    "  document shows one part of a document; while nextOffset is not null, pass it as <offset> for the next part",
    "  A lane reads its own task, the tasks it depends on or is related to, and its workspace; anything else is refused.",
  ].join("\n"),
};

export const laneCliMain = async (args: readonly string[], deps: LaneCliDeps): Promise<number> => {
  const [sub = "", ...rest] = args;
  const plain = REMOVED_COMMANDS.get(sub);
  if (plain !== undefined) {
    // git runs the helper up to three times for one push: only `get` speaks, and none of them is a failed helper.
    const helper = sub === "git-credential" && ["get", "store", "erase"].includes(rest[0] ?? "");
    if (!helper || rest[0] === "get") deps.err(removedNotice(sub, plain));
    return helper ? 0 : 2;
  }
  if (!(LANE_CLI_COMMANDS as readonly string[]).includes(sub) || (sub === "lane" && rest[0] !== "status")) {
    deps.err(`DORI_CLI_LANE_ONLY ${sub === "lane" ? `lane ${rest[0] ?? ""}`.trim() : sub || "(none)"}: ${LANE_ONLY_TEXT}`);
    return 2;
  }
  // `--help` before a `--` prints usage; after it the arguments belong to the child command.
  const sep = rest.indexOf("--");
  if ((sep >= 0 ? rest.slice(0, sep) : rest).some((arg) => arg === "--help" || arg === "-h")) {
    deps.out(LANE_HELP[sub as (typeof LANE_CLI_COMMANDS)[number]]);
    return 0;
  }
  const own = deps.env.DORI_LANE_KEY?.trim() ?? "";
  const withoutOk = ({ ok: _ok, ...others }: Reply): object => others;
  /**
   * One authenticated request for the lane's own key; `done` prints on success, and `refusal` may word a refusal.
   * See `request` for `repeatable`.
   */
  const send = async (verb: object, done: (reply: Reply) => void, repeatable = true, refusal?: (reply: Reply) => string | undefined): Promise<number> => {
    const token = laneToken(deps, own);
    if (!token) { deps.err("RUNNER_LANE_AUTH_FAILED no lane token: DORI_LANE_TOKEN_FILE unreadable or empty, no DORI_LANE_TOKEN, and no briefs/<key>.token"); return 1; }
    let reply: Reply;
    try { reply = await request(deps, { ...verb, key: own, token }, repeatable); } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      deps.err(detail);
      return 1;
    }
    if (!reply.ok) { deps.err(refusal?.(reply) ?? `${reply.code ?? "RUNNER_LANE_REFUSED"} ${reply.detail ?? ""}`.trim()); return 1; }
    done(reply);
    return 0;
  };
  /** Sends a report under an id of this invocation, so the runner stores it once however often it is sent. */
  const sendReport = (report: object, done: () => void): Promise<number> =>
    send({ ...report, requestId: randomUUID() }, done);
  if ((sub === "secret" && rest[0] === "run") || sub === "host") {
    const [op, ...extra] = sub === "host" ? rest : rest.slice(1);
    if (!op || extra.length || !/^[a-z][a-z0-9-]{0,63}$/.test(op)) { deps.err(sub === "host" ? "usage: dori host <op>" : "usage: dori secret run <op>"); return 2; }
    let result: Reply = { ok: true };
    const code = await send({ kind: "secret-run", op }, (reply) => { result = reply; }, false);
    if (code !== 0) return code;
    const write = deps.write ?? ((stream, text) => { (stream === "stdout" ? process.stdout : process.stderr).write(text); });
    if (typeof result.stdout === "string" && result.stdout) write("stdout", result.stdout);
    if (typeof result.stderr === "string" && result.stderr) write("stderr", result.stderr);
    if (result.truncated === true) deps.err(`dori: ${op} output was truncated at 64 KiB per stream`);
    return typeof result.exitCode === "number" && Number.isInteger(result.exitCode) ? result.exitCode : 1;
  }
  if (sub === "toodo") {
    const [op, ...args] = rest;
    const query = args.join(" ").trim();
    let verb: object | undefined;
    const added = op === "context" || op === "document";
    if (((op === "get" || op === "context") && args.length <= 1) || (op === "document" && (args.length === 1 || args.length === 2))) {
      const [id, offset] = args.map((arg) => Number(arg.replace(/^#/, "")));
      if ([id, offset].every((n) => n === undefined || (Number.isSafeInteger(n) && n >= 0))) verb = { op, id, offset };
    } else if (op === "search" && query) verb = { op, query };
    if (!verb) { deps.err(TOODO_USAGE); return 2; }
    let reply: Reply = { ok: true };
    const code = await send({ kind: "toodo", ...verb }, (r) => { reply = r; }, true,
      (refused) => (added && refused.code === "RUNNER_LANE_BAD_REQUEST" ? toodoOutdated(op) : undefined));
    if (code !== 0) return code;
    if (typeof reply.text === "string") deps.out(reply.text);
    if (reply.truncated === true) deps.err("dori: the Toodo answer was cut at 256 KiB");
    return 0;
  }
  if (sub === "secret") {
    if (rest[0] === "exec") {
      const [, delimiter, file, ...argv] = rest;
      if (delimiter !== "--" || !file) { deps.err(SECRET_EXEC_USAGE); return 2; }
      const result = await checkedGrant(deps, own, true, basename(file));
      if (!result.ok) { deps.err(result.message); return 1; }
      try { return await laneSecretExec([file, ...argv], deps.env, result.grant); }
      catch { deps.err("RUNNER_SECRET_EXEC_FAILED"); return 1; }
    }
    const usage = "usage: dori secret names | dori secret env | dori secret exec -- <command> | dori secret run <op>";
    if (rest[0] === "names") {
      if (rest.length !== 1) { deps.err(usage); return 2; }
      const result = await checkedGrant(deps, own, false);
      if (!result.ok) { deps.err(result.message); return 1; }
      for (const name of Object.keys(result.grant.values).sort()) deps.out(name);
      return 0;
    }
    if (rest.length !== 1 || rest[0] !== "env") { deps.err(usage); return 2; }
    if (deps.stdoutIsTTY === true) {
      deps.err(`SECRET_ENV_TTY_REFUSED dori secret env prints secrets in plain text, so it refuses a terminal: no stored secret is in this lane's environment, run anything needing one as dori secret exec -- <command>, and list the names with dori secret names`);
      return 2;
    }
    const result = await checkedGrant(deps, own, false);
    if (!result.ok) { deps.err(result.message); return 1; }
    const names = Object.keys(result.grant.values);
    if (deps.env[SECRET_ENV_LOAD] !== "1") {
      deps.err(`SECRET_ENV_VALUES_WITHHELD dori secret env prints values only for the lane's launch line; no stored secret is in this lane's environment; run anything needing one as dori secret exec -- <command>. Stored names: ${names.length ? names.join(", ") : "(none)"}`);
      return 2;
    }
    deps.out(`export ${SECRET_NAMES_ENV}=''`);
    return 0;
  }
  if (sub === "heavy") {
    const sep = rest.indexOf("--");
    const label = rest[0];
    const cmd = sep >= 0 ? rest.slice(sep + 1) : [];
    if (!label || label === "--" || !cmd.length) { deps.err("usage: dori heavy <label> -- <command ...>"); return 2; }
    const slots = Number(deps.env.DORI_HEAVY_SLOTS ?? "1");
    const dir = deps.heavyDir ?? heavyDirOf();
    const platform = deps.platform ?? process.platform;
    const slot = await acquireSlot({
      dir, slots: Number.isSafeInteger(slots) && slots > 0 ? slots : 1, maxLoad: heavyMaxLoad(deps.env.DORI_HEAVY_MAX_LOAD),
      clock: deps.clock ?? realClock, load: heavyLoad(deps.platform ?? process.platform, deps.run ?? realRun, deps.runnerDir), alive: pidAlive, pid: process.pid,
      ...(deps.platform ? { platform: deps.platform } : {}),
    }, `${own}:${label}`);
    const finish = await watchSimulators({ run: deps.run ?? realRun, dir, platform, alive: (pid) => pidAlive(pid), now: (deps.clock ?? realClock).now, pid: process.pid, err: deps.err }, slot);
    try {
      return await (deps.spawn ?? (async (argv) => Bun.spawn([...argv], { stdout: "inherit", stderr: "inherit", stdin: "inherit" }).exited))(cmd);
    } finally {
      await finish();
    }
  }
  if (sub === "lane") {
    const [, key = own, ...extra] = rest;
    if (extra.length) { deps.err("usage: dori lane status [<key>]"); return 2; }
    if (key !== own) { deps.err(`LANE_PERMISSION_DENIED lane ${own || "(none)"} may read only its own status, not ${key}`); return 1; }
    return send({ kind: "status" }, (reply) => { deps.out(JSON.stringify(withoutOk(reply))); });
  }
  if (sub === "report" && rest[0] === "ack") {
    const [, id, ...extra] = rest;
    if (!id || extra.length) { deps.err("usage: dori report ack <id>"); return 2; }
    return send({ kind: "ack", id }, () => { deps.out(`LANE_ACKED ${own} ${id}`); });
  }
  let parsed;
  try { parsed = parseArgs({ args: [...rest], allowPositionals: true, options: LANE_REPORT_OPTIONS }); }
  catch (e) {
    deps.err(sub === "claim-done" ? CLAIM_DONE_USAGE : REPORT_USAGE);
    deps.err(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const [key, kindArg, ...extra] = parsed.positionals;
  const kind = sub === "claim-done" ? "done" : kindArg;
  // The `question` kind on the wire is the runner's own: it reads the lane's question tool calls (omo-watch.ts).
  if (!key || extra.length || (sub === "claim-done" && kindArg !== undefined) || !isReportKind(kind) || kind === "question") {
    deps.err(sub === "claim-done" ? CLAIM_DONE_USAGE : REPORT_USAGE);
    return 2;
  }
  if (key !== own) {
    deps.err(`LANE_PERMISSION_DENIED lane ${own || "(none)"} may report only for itself, not ${key}`);
    return 1;
  }
  // A lane that shell-quotes its text with a JSON encoder (Python's json.dumps) passes each non-ASCII letter as a literal
  // \uXXXX; restore the letters here so the stored report, the task's notes and the chat read them.
  const { values } = parsed;
  for (const name of ["text", "evidence"] as const) {
    const value = values[name];
    if (value !== undefined) values[name] = realUnicode(value);
  }
  const text = parsed.values.text ?? (kind === "done" ? parsed.values.evidence ?? "" : "");
  if (!text) { deps.err("--text is required"); return 2; }
  // A reply answers one owner message: --to names it and --token is the question's token from the steering message. A
  // blocked report with them hands that question back to the lead.
  const replyTo = parsed.values.to?.trim();
  const replyToken = parsed.values.token?.trim();
  if ((replyTo !== undefined || replyToken !== undefined) && kind !== "reply" && kind !== "blocked") {
    deps.err("usage: --to and --token go only with the reply and blocked kinds"); return 2;
  }
  if ((kind === "reply" || replyTo !== undefined || replyToken !== undefined) && (!replyTo || !replyToken)) {
    deps.err(`usage: dori report ${key} ${kind} --to <message id> --token <token> --text "..." (both --to and --token, from the owner question's steering message)`); return 2;
  }
  const answering = replyTo && replyToken ? { replyTo, replyToken } : {};
  // A report reaches the owner, so it must not hold a built-in owner banned term (owner-post.ts; the runner has no
  // supervisor config). blocked stays open: it is the urgent channel to the lead.
  if (kind !== "blocked") {
    const term = bannedTermsIn(text)[0];
    if (term !== undefined) {
      deps.err(`REPORT_REFUSED ${kind} --text holds "${term}", a term text to the owner must not hold (ownerBannedTerms); not sent. Rewrite without it: name the work as task #N (태스크 #N), address the owner without a title, and run the same dori report command again`);
      return 2;
    }
  }
  return sendReport({ kind, text, ...(parsed.values.evidence ? { evidence: parsed.values.evidence } : {}), ...answering }, () => { deps.out(`LANE_REPORTED ${key} ${kind} (through the runner)`); });
};
