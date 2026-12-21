import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { resolveToodoHome } from "../../../../../../server/src/home/root.ts";
import { acquireSlot, pidAlive } from "../heavy-slot.ts";
import { watchSimulators } from "../heavy-simulators.ts";
import { sampleLoad1 } from "../host-guard.ts";
import { applyInterviewAnswer, interviewForm, interviewQuestion, interviewSummary, parseDecisionDoc, parseInterviewAnswer } from "./decision-doc.ts";
import { decisionChoicesProblem, inputRequestProblem, serializeDecisionText, serializeInterviewText, serializeRequestText } from "./decision-text.ts";
import { isReportKind } from "./report-kinds.ts";
import { bannedTermsIn } from "../owner-post.ts";
import { githubAppMode, isGitHubTokenName, laneSecretExec, SECRET_NAMES_ENV, type ExecGrant } from "./lane-secret-exec.ts";
import { realClock, run as realRun, type Clock, type Runner } from "../run.ts";
import { SECRET_NAME } from "../secret-name.ts";
import { realUnicode, shellQuote } from "../line-text.ts";
import type { Connector, Transport } from "./transport.ts";
import { GITHUB_OP_BODY_MAX, GITHUB_OP_UNAVAILABLE, parseGitHubOpRequest, parseGitHubOpResult } from "./github-op.ts";

/**
 * The `dori` a lane runs on a worker machine (design 3.4): the runner bundle in lane mode, set by `DORI_LANE_KEY`. It
 * takes only `report` (and `report ack <id>`), `claim-done`, `lane status`, `heavy`, `secret names|env|exec|run`
 * (run alias `host <op>`), the read-only `toodo get|search|guidelines`, `pr create|status` and the git credential
 * helper `git-credential`, and only for the lane's own
 * key; any other subcommand exits 2 with `DORI_CLI_LANE_ONLY <cmd>`. A report goes to the runner's lane socket with the lane's token, read from
 * the file `DORI_LANE_TOKEN_FILE` names (or, for a lane an older runner started, `DORI_LANE_TOKEN` itself), so the
 * runner accepts it only from the lane it started. `heavy` uses the host's `<root>/heavy/slot.N` directories (heavyDirOf),
 * the same ones `dori heavy` on the host takes, so every footer on a machine shares one slot count.
 */

/** The flags a lane's `dori report` and `dori claim-done` take. */
export const LANE_REPORT_OPTIONS = {
  text: { type: "string" }, evidence: { type: "string" },
  option: { type: "string", multiple: true }, recommend: { type: "string" }, reason: { type: "string" }, waiting: { type: "string" }, nonblocking: { type: "boolean" },
  file: { type: "string" }, secret: { type: "string" }, doc: { type: "string" }, answer: { type: "string" },
  to: { type: "string" }, token: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

export const LANE_CLI_COMMANDS = ["report", "claim-done", "lane", "heavy", "secret", "host", "toodo", "pr", "git-credential"] as const;

/** The flags of `dori pr create|status`. */
export const LANE_PR_OPTIONS = {
  repo: { type: "string" }, head: { type: "string" }, base: { type: "string" }, title: { type: "string" }, "body-file": { type: "string" },
} as const satisfies ParseArgsOptionsConfig;

/**
 * The variable only the launch line sets, as a prefix of its one `eval "$(DORI_SECRET_ENV_LOAD=1 dori secret env)"` and
 * never exported, so the agent and its shells do not inherit it. Without it `secret env` prints the stored names and no
 * value: an agent shell's stdout is a pipe the TTY check cannot see, and its output lands in the session transcript.
 * Even then it exports only LAUNCH_ENV_SECRETS.
 */
export const SECRET_ENV_LOAD = "DORI_SECRET_ENV_LOAD";

/**
 * The only stored values the launch line puts into the agent's environment: gh and git push https://... read them there.
 * Every other secret reaches a process only through `secret exec`, so no shell command (env, printenv, echo) can print it.
 * In App mode (lane-secret-exec.ts GITHUB_APP_ENV) not even these: git push gets its token from `dori git-credential`.
 */
export const LAUNCH_ENV_SECRETS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

/** How long a request keeps retrying a missing or refusing lane socket (a supervisor/runner restart), and how often. */
export const LANE_SOCKET_RETRY_MS = 60_000;
export const LANE_SOCKET_RETRY_STEP_MS = 1_000;

export type LaneCliDeps = {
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
  /** Writes an interview document back (`report <key> interview --answer`); default writeFileSync. */
  readonly writeFile?: (path: string, text: string) => void;
  /** The runner directory holding `briefs/<key>.token`; default the Toodo root's `runner/`. */
  readonly runnerDir?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: string;
  /** Reads all of stdin (`git-credential get`'s attributes); default Bun.stdin. */
  readonly readStdin?: () => Promise<string>;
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

/** Connects, retrying a missing or refusing socket every second for up to 60 s on the injected clock. */
const connectWithRetry = async (connect: Connector, clock: Clock): Promise<Transport> => {
  const started = clock.now();
  for (;;) {
    try {
      return await connect();
    } catch (error) {
      if (!retryable(error)) throw error;
      if (clock.now() - started >= LANE_SOCKET_RETRY_MS) {
        throw new Error(`RUNNER_LANE_SOCKET_UNAVAILABLE the lane socket did not accept a connection for ${LANE_SOCKET_RETRY_MS / 1000} s`);
      }
      await clock.sleep(LANE_SOCKET_RETRY_STEP_MS);
    }
  }
};

const request = async (connect: Connector, body: object, clock: Clock = realClock): Promise<Reply> => {
  const link = await connectWithRetry(connect, clock);
  try {
    const reply = new Promise<string>((resolve, reject) => {
      link.onLine(resolve);
      link.onClose(() => reject(new Error("RUNNER_LANE_SOCKET_CLOSED the runner closed the lane socket without an answer")));
    });
    // The socket carries newline-ended lines; without the newline the runner never sees the request.
    link.send(`${JSON.stringify(body)}\n`);
    return JSON.parse(await reply) as Reply;
  } finally {
    link.close("done");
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
    const reply = await request(deps.connect, { kind: "secret", key, token, ...(exec ? { exec: true, ...(command ? { command } : {}) } : {}) }, deps.clock);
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

const LANE_ONLY_TEXT = "inside a lane dori takes only report, claim-done, report ack, lane status and heavy, plus secret names|env|exec|run (run alias host <op>), toodo get|search|guidelines, pr create|status and git-credential";
const SECRET_EXEC_USAGE = "usage: dori secret exec -- <command> [<arg> ...]";

const TOODO_USAGE = "usage: dori toodo get [<task id>] | dori toodo search <query> | dori toodo guidelines (read-only: Toodo writes go through dori report)";

const REPORT_USAGE = "usage: dori report <key> <progress|blocked|milestone|done> --text \"...\" [--evidence \"...\"] | dori report <key> reply --to <message id> --token <token> --text \"<answer>\" | dori report <key> blocked --to <message id> --token <token> --text \"<why the lead should answer>\" | dori report <key> question --text \"<question>\" --option \"<A>\" --option \"<B>\" --recommend N --reason \"<why>\" [--waiting \"<what is paused>\"] [--doc \"<document and item>\"] | dori report <key> request --text \"<what you need from the owner>\" --reason \"<why>\" [--secret NAME | --file <path>] [--waiting \"<what is paused>\"] [--nonblocking] | dori report <key> interview --doc <path> [--answer dN=K]";
const PR_USAGE = "usage: dori pr create --repo <owner/repo> --head <branch> [--base <base>] --title \"<title>\" [--body-file <path>] | dori pr status --repo <owner/repo> --head <branch>";
const CLAIM_DONE_USAGE = "usage: dori claim-done <key> --evidence \"<merge SHA, ...>\"";

/** What `--help` (or `-h`) prints for each lane command. */
const LANE_HELP: Record<(typeof LANE_CLI_COMMANDS)[number], string> = {
  report: [
    REPORT_USAGE,
    "  question needs 2-9 --option values, --recommend N (1-based, in range) and --reason; --waiting names what is paused",
    "  (a question always waits for the owner's answer); --doc names the document and item it decides (such as",
    "  plan.md §9 D3), shown on the card. An open-ended blocker without choices is: blocked --text ...",
    "  request asks the owner for input only they can give (a one-time code such as 2FA, login or device codes, a file or a value)",
    "  in its own thread; the owner replies there. A long-lived secret (password, API key, token) is never asked for in the chat",
    "  or a file: --secret NAME names it, the owner enters it in Toodo Settings > Dori > Details > Work secret keys under NAME,",
    "  and the lane uses it only through dori secret exec -- <command>; a request naming one without --secret is refused.",
    "  --file <path> is only for a non-secret file the owner gives, and cannot go with --secret",
    "  interview asks the owner a document's decisions (2 or more items in its decision section: a heading",
    "  naming 결정, then per item a heading `### D1. <question>` with numbered options, `추천: N`, `근거: ...` and optional",
    "  `배경:`, `영향:`, `의존: D1`). It opens one form for 2 or more undecided items, or a card for exactly one.",
    "  Record the reply with --answer dN=@TOKEN (form) or --answer dN=K (card). The last answer posts the summary.",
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
    "  only GH_TOKEN and GITHUB_TOKEN are in this lane's environment (the launch line loaded them; gh and git push read them):",
    "  never print them. Run anything needing another secret as dori secret exec -- <command>; dori secret names lists the",
    "  stored names, one per line, and prints no value",
    "  dori secret env lists the stored names on stderr and prints no value (values go only to the launch line)",
    "  when the supervisor has GitHub App access, no GitHub token (GH_TOKEN, GITHUB_TOKEN or the enterprise ones) is given",
    "  to the lane at all: git push over https gets a short-lived token from dori git-credential, and dori pr create|status",
    "  open and read the PR",
    "  production deploys and host work use dori secret run <op> or dori host <op>",
  ].join("\n"),
  host: [
    "usage: dori host <op>",
    "  same as dori secret run <op>: the supervisor host runs the registered command config secretCommands.<op> (a sandbox",
    "  probe, systemctl --user daemon-reload) outside the lane and prints its redacted output, exiting with its code.",
    "  On a worker, an op in its runner-config hostCommands runs on that worker host instead.",
    "  A refused op lists the ops this lane may run.",
  ].join("\n"),
  pr: [
    PR_USAGE,
    "  The supervisor opens or reads the PR with the GitHub App, so no token is needed in the lane. Only the repo and branch",
    "  of the lane's Done signal pr <owner/repo> <branch> are allowed, and the base is always the configured merge base",
    "  (--base, when given, must name it). create returns the open PR from that branch instead of opening a second one.",
    `  --body-file holds the PR body (at most ${GITHUB_OP_BODY_MAX / 1024} KiB). Both print a JSON receipt: create`,
    "  {repo, number, url, head, headSha, base}, status {repo, number, url, state, headSha, checks} with checks one of",
    "  pending, passing, failing or none. unavailable means the supervisor has no GitHub App access: use gh instead.",
  ].join("\n"),
  "git-credential": [
    "usage: dori git-credential get|store|erase (git runs it as a credential helper; it reads git's attributes on stdin)",
    "  get answers https://github.com/<owner>/<repo> with a short-lived push token for the lane's own repository (the one",
    "  its Done signal pr <owner/repo> <branch> names), asked from the supervisor on each use. git must send the path:",
    "  credential.https://github.com.useHttpPath=true. Anything else prints nothing, so git tries its next helper.",
  ].join("\n"),
  toodo: [
    TOODO_USAGE,
    "  get without an id shows this lane's own task (description, criteria, notes, refs) with its dependencies and related tasks",
    "  search looks through the titles, descriptions and refs of the tasks in the lane task's workspace",
    "  guidelines lists that workspace's rules and memories",
    "  A lane reads its own task, the tasks it depends on or is related to, and its workspace; anything else is refused.",
  ].join("\n"),
};

/** git's credential attributes: `key=value` lines up to the first empty line (git-credential(1), its I/O format). */
export const credentialAttributes = (input: string): Map<string, string> => {
  const attributes = new Map<string, string>();
  for (const line of input.split("\n")) {
    const text = line.replace(/\r$/, "");
    if (!text) break;
    const at = text.indexOf("=");
    if (at > 0) attributes.set(text.slice(0, at), text.slice(at + 1));
  }
  return attributes;
};

/** The `owner/repo` a credential `get` is for, when it is https://github.com with a repository path; else undefined. */
export const credentialRepo = (attributes: ReadonlyMap<string, string>): string | undefined => {
  if (attributes.get("protocol") !== "https" || attributes.get("host")?.toLowerCase() !== "github.com") return undefined;
  const path = attributes.get("path")?.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  return path && /^[^/]+\/[^/]+$/.test(path) ? path : undefined;
};

/**
 * `dori git-credential <action>`, git's credential helper for a lane (git config credential.helper). `get` for
 * https://github.com/<owner>/<repo> asks the supervisor for a short-lived `push` token of that repository, which it
 * hands out only when it is the lane's own (its pr Done signal), and prints `username=x-access-token`, the password and
 * its expiry. `store` and `erase`, any other request, and any refusal print nothing and exit 0, so git goes on to its
 * next helper (the lane's legacy GH_TOKEN path while the supervisor has no App access). The token is never logged.
 */
const gitCredential = async (deps: LaneCliDeps, own: string, args: readonly string[], clock: Clock): Promise<number> => {
  if (args[0] !== "get" || args.length !== 1) return 0;
  const input = await (deps.readStdin ?? (() => Bun.stdin.text()))().catch(() => "");
  const repo = credentialRepo(credentialAttributes(input));
  const checked = repo === undefined ? undefined : parseGitHubOpRequest({ op: "push-credential", key: own, repo });
  if (!checked?.ok) return 0;
  const token = laneToken(deps, own);
  if (!token) { deps.err("dori git-credential: RUNNER_LANE_AUTH_FAILED no lane token"); return 0; }
  let reply: Reply;
  try { reply = await request(deps.connect, { kind: "github", op: "push-credential", repo: checked.request.repo, key: own, token }, clock); } catch (error) {
    deps.err(`dori git-credential: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
  if (!reply.ok) {
    if (reply.code !== GITHUB_OP_UNAVAILABLE) deps.err(`dori git-credential: ${`${reply.code ?? "RUNNER_LANE_REFUSED"} ${reply.detail ?? ""}`.trim()}`);
    return 0;
  }
  const credential = parseGitHubOpResult("push-credential", reply.result);
  if (!credential || !("token" in credential) || /[\r\n]/.test(credential.token)) return 0;
  deps.out("username=x-access-token");
  deps.out(`password=${credential.token}`);
  deps.out(`password_expiry_utc=${Math.floor(credential.expiresAt / 1000)}`);
  return 0;
};

/** `text` as one single-quoted POSIX shell word. */
export const laneCliMain = async (args: readonly string[], deps: LaneCliDeps): Promise<number> => {
  const [sub = "", ...rest] = args;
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
  const clock = deps.clock ?? realClock;
  const withoutOk = ({ ok: _ok, ...others }: Reply): object => others;
  /** One authenticated request for the lane's own key; `done` prints on success. */
  const send = async (verb: object, done: (reply: Reply) => void): Promise<number> => {
    const token = laneToken(deps, own);
    if (!token) { deps.err("RUNNER_LANE_AUTH_FAILED no lane token: DORI_LANE_TOKEN_FILE unreadable or empty, no DORI_LANE_TOKEN, and no briefs/<key>.token"); return 1; }
    let reply: Reply;
    try { reply = await request(deps.connect, { ...verb, key: own, token }, clock); } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      deps.err(detail);
      return 1;
    }
    if (!reply.ok) { deps.err(`${reply.code ?? "RUNNER_LANE_REFUSED"} ${reply.detail ?? ""}`.trim()); return 1; }
    done(reply);
    return 0;
  };
  if ((sub === "secret" && rest[0] === "run") || sub === "host") {
    const [op, ...extra] = sub === "host" ? rest : rest.slice(1);
    if (!op || extra.length || !/^[a-z][a-z0-9-]{0,63}$/.test(op)) { deps.err(sub === "host" ? "usage: dori host <op>" : "usage: dori secret run <op>"); return 2; }
    let result: Reply = { ok: true };
    const code = await send({ kind: "secret-run", op }, (reply) => { result = reply; });
    if (code !== 0) return code;
    const write = deps.write ?? ((stream, text) => { (stream === "stdout" ? process.stdout : process.stderr).write(text); });
    if (typeof result.stdout === "string" && result.stdout) write("stdout", result.stdout);
    if (typeof result.stderr === "string" && result.stderr) write("stderr", result.stderr);
    if (result.truncated === true) deps.err(`dori: ${op} output was truncated at 64 KiB per stream`);
    return typeof result.exitCode === "number" && Number.isInteger(result.exitCode) ? result.exitCode : 1;
  }
  if (sub === "pr") {
    const parsed = (() => {
      try { return parseArgs({ args: [...rest], allowPositionals: true, options: LANE_PR_OPTIONS }); } catch { return undefined; }
    })();
    if (!parsed) { deps.err(PR_USAGE); return 2; }
    const [action, ...extra] = parsed.positionals;
    const { repo, head, base, title, "body-file": bodyFile } = parsed.values;
    const create = action === "create";
    if ((!create && action !== "status") || extra.length || (!create && (base !== undefined || title !== undefined || bodyFile !== undefined))) {
      deps.err(PR_USAGE);
      return 2;
    }
    let body: string | undefined;
    if (bodyFile !== undefined) {
      try { body = (deps.readFile ?? ((p: string) => readFileSync(p, "utf8")))(bodyFile); } catch {
        deps.err(`dori pr create: cannot read --body-file ${bodyFile}`);
        return 2;
      }
      if (Buffer.byteLength(body, "utf8") > GITHUB_OP_BODY_MAX) {
        deps.err(`dori pr create: --body-file ${bodyFile} is over ${GITHUB_OP_BODY_MAX / 1024} KiB; shorten the PR body`);
        return 2;
      }
    }
    const checked = parseGitHubOpRequest({
      op: create ? "pr-create" : "pr-status", key: own, repo, head,
      ...(base !== undefined ? { base } : {}), ...(title !== undefined ? { title } : {}), ...(body !== undefined ? { body } : {}),
    });
    if (!checked.ok) { deps.err(`${PR_USAGE}\n  ${checked.detail}`); return 2; }
    const { key: _key, ...request } = checked.request;
    return send({ kind: "github", ...request }, (reply) => { deps.out(JSON.stringify(reply.result)); });
  }
  if (sub === "git-credential") return gitCredential(deps, own, rest, clock);
  if (sub === "toodo") {
    const [op, ...args] = rest;
    const query = args.join(" ").trim();
    let verb: object | undefined;
    if (op === "guidelines" && !args.length) verb = { op };
    else if (op === "get" && args.length <= 1) {
      const id = args[0] === undefined ? undefined : Number(args[0].replace(/^#/, ""));
      if (id === undefined || (Number.isSafeInteger(id) && id >= 0)) verb = id === undefined ? { op } : { op, id };
    } else if (op === "search" && query) verb = { op, query };
    if (!verb) { deps.err(TOODO_USAGE); return 2; }
    let reply: Reply = { ok: true };
    const code = await send({ kind: "toodo", ...verb }, (r) => { reply = r; });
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
    // App mode: the runner withholds GitHub tokens already; the lane CLI never shows or exports one either.
    const app = githubAppMode(deps.env);
    const granted = (values: Readonly<Record<string, string>>): [string, string][] =>
      Object.entries(values).filter(([name]) => !app || !isGitHubTokenName(name));
    const inEnv = app
      ? "no GitHub token is in this lane's environment (git push over https gets one from dori git-credential)"
      : "GH_TOKEN and GITHUB_TOKEN are already in the lane environment";
    if (rest[0] === "names") {
      if (rest.length !== 1) { deps.err(usage); return 2; }
      const result = await checkedGrant(deps, own, false);
      if (!result.ok) { deps.err(result.message); return 1; }
      for (const [name] of granted(result.grant.values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) deps.out(name);
      return 0;
    }
    if (rest.length !== 1 || rest[0] !== "env") { deps.err(usage); return 2; }
    if (deps.stdoutIsTTY === true) {
      deps.err(`SECRET_ENV_TTY_REFUSED dori secret env prints secrets in plain text, so it refuses a terminal: ${inEnv}, run anything needing another secret as dori secret exec -- <command>, and list the names with dori secret names`);
      return 2;
    }
    const result = await checkedGrant(deps, own, false);
    if (!result.ok) { deps.err(result.message); return 1; }
    const values = granted(result.grant.values);
    const names = values.map(([name]) => name);
    if (deps.env[SECRET_ENV_LOAD] !== "1") {
      const only = app ? inEnv : "only GH_TOKEN and GITHUB_TOKEN are in this environment (never print them)";
      deps.err(`SECRET_ENV_VALUES_WITHHELD dori secret env prints values only for the lane's launch line; ${only}; run anything needing another secret as dori secret exec -- <command>. Stored names: ${names.length ? names.join(", ") : "(none)"}`);
      return 2;
    }
    const exported = values.filter(([name]) => (LAUNCH_ENV_SECRETS as readonly string[]).includes(name));
    for (const [name, value] of exported) deps.out(`export ${name}=${shellQuote(value)}`);
    deps.out(`export ${SECRET_NAMES_ENV}=${shellQuote(exported.map(([name]) => name).join(","))}`);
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
      clock, load: heavyLoad(deps.platform ?? process.platform, deps.run ?? realRun, deps.runnerDir), alive: pidAlive, pid: process.pid,
      ...(deps.platform ? { platform: deps.platform } : {}),
    }, `${own}:${label}`);
    const finish = await watchSimulators({ run: deps.run ?? realRun, dir, platform, alive: (pid) => pidAlive(pid), now: clock.now, pid: process.pid, err: deps.err }, slot);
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
  const parsed = parseArgs({ args: [...rest], allowPositionals: true, options: LANE_REPORT_OPTIONS });
  const [key, kindArg, ...extra] = parsed.positionals;
  // A request travels as a question report in the REQUEST v1 text form, so the runner protocol is unchanged.
  const isRequest = sub === "report" && kindArg === "request";
  const isInterview = sub === "report" && kindArg === "interview";
  const kind = sub === "claim-done" ? "done" : isRequest ? "question" : kindArg;
  if (!key || extra.length || (sub === "claim-done" && kindArg !== undefined) || (!isInterview && !isReportKind(kind))) {
    deps.err(sub === "claim-done" ? CLAIM_DONE_USAGE : REPORT_USAGE);
    return 2;
  }
  if (key !== own) {
    deps.err(`LANE_PERMISSION_DENIED lane ${own || "(none)"} may report only for itself, not ${key}`);
    return 1;
  }
  // A lane that shell-quotes its text with a JSON encoder (Python's json.dumps) passes each non-ASCII letter as a literal
  // \uXXXX; restore the letters here so the stored report, the task's notes and the chat read them. An interview's --doc
  // is a path and keeps its text.
  const { values } = parsed;
  for (const name of ["text", "evidence", "reason", "waiting", ...(isInterview ? [] : ["doc"] as const)] as const) {
    const value = values[name];
    if (value !== undefined) values[name] = realUnicode(value);
  }
  if (values.option) values.option = values.option.map(realUnicode);
  if (isInterview) {
    const { doc, answer, ...others } = parsed.values;
    if (!doc || Object.values(others).some((v) => v !== undefined)) { deps.err("usage: dori report <key> interview --doc <path> [--answer dN=K|dN=@TOKEN] (no other options)"); return 2; }
    // The interview's state is the document: its 결정 lines say which items are answered (decision-doc.ts).
    let text: string;
    try { text = (deps.readFile ?? ((p: string) => readFileSync(p, "utf8")))(doc); }
    catch (e) { deps.err(`INTERVIEW_REFUSED cannot read ${doc} (${e instanceof Error ? e.message : String(e)}); pass the document's path with --doc`); return 2; }
    if (answer !== undefined) {
      const parsedAnswer = parseInterviewAnswer(answer, (deps.clock ?? realClock).now());
      if (!parsedAnswer) { deps.err("usage: --answer takes dN=K for a card or dN=@TOKEN for a form"); return 2; }
      const applied = applyInterviewAnswer(text, parsedAnswer);
      if ("problem" in applied) { deps.err(`INTERVIEW_REFUSED ${applied.problem}; nothing written to ${doc}`); return 2; }
      (deps.writeFile ?? ((p: string, t: string) => writeFileSync(p, t)))(doc, applied.text);
      text = applied.text;
      deps.out(`INTERVIEW_RECORDED ${key} ${parsedAnswer.decision} ${applied.closed.map((i) => i.id).join(",")} in ${doc}`);
    }
    const items = parseDecisionDoc(text);
    if (items.problems.length) {
      deps.err(`INTERVIEW_REFUSED ${doc}: ${items.problems.join("; ")}. Fix the decision section (dori report --help shows its form), or ask a single decision with the question kind`);
      return 2;
    }
    const name = basename(doc);
    const form = interviewForm(items, doc);
    if (form) {
      if ("problem" in form) { deps.err(`INTERVIEW_REFUSED ${doc}: ${form.problem}`); return 2; }
      return send({ kind: "question", text: serializeInterviewText(form) }, () => {
        deps.out(`LANE_REPORTED ${key} question (through the runner)`);
        deps.out(`INTERVIEW_ASKED ${key} form ${form.form.items.length} items: park on the answer, then run the recording command it gives you`);
      });
    }
    const next = interviewQuestion(items, name);
    if (next) {
      const step = next.choices.interview;
      return send({ kind: "question", text: serializeDecisionText(next.choices) }, () => {
        deps.out(`LANE_REPORTED ${key} question (through the runner)`);
        deps.out(`INTERVIEW_ASKED ${key} ${next.item.id} ${step?.step ?? 0}/${step?.total ?? 0}: park on the answer, then run dori report ${key} interview --doc ${shellQuote(doc)} --answer dN=K with the decision and option it names`);
      });
    }
    const summary = interviewSummary(items, name) ?? "";
    return send({ kind: "milestone", text: summary }, () => {
      deps.out(`LANE_REPORTED ${key} milestone (through the runner)`);
      deps.out(`INTERVIEW_DONE ${key} ${name} ${items.items.length} items: the summary goes to the task thread; apply the decisions to the plan`);
    });
  }
  const text = parsed.values.text ?? (kind === "done" ? parsed.values.evidence ?? "" : "");
  if (!text) { deps.err("--text is required"); return 2; }
  const { option, recommend, reason, waiting, nonblocking, file, doc } = parsed.values;
  const secret = parsed.values.secret?.trim();
  let sentText = text;
  if (file !== undefined && !isRequest) { deps.err("usage: --file goes only with the request kind"); return 2; }
  if (secret !== undefined && !isRequest) { deps.err("usage: --secret goes only with the request kind"); return 2; }
  if (doc !== undefined && (kind !== "question" || isRequest)) { deps.err("usage: --doc goes only with the question and interview kinds"); return 2; }
  if (parsed.values.answer !== undefined) { deps.err("usage: --answer goes only with the interview kind"); return 2; }
  // A reply answers one owner message: --to names it and --token is the question's token from the steering message. A
  // blocked report with them hands that question back to the lead.
  const replyTo = parsed.values.to?.trim();
  const replyToken = parsed.values.token?.trim();
  if ((replyTo !== undefined || replyToken !== undefined) && kind !== "reply" && (kind !== "blocked" || isRequest)) {
    deps.err("usage: --to and --token go only with the reply and blocked kinds"); return 2;
  }
  if ((kind === "reply" || replyTo !== undefined || replyToken !== undefined) && (!replyTo || !replyToken)) {
    deps.err(`usage: dori report ${key} ${kind} --to <message id> --token <token> --text "..." (both --to and --token, from the owner question's steering message)`); return 2;
  }
  const answering = replyTo && replyToken ? { replyTo, replyToken } : {};
  if (isRequest) {
    if (option !== undefined || recommend !== undefined) { deps.err("usage: a request takes no --option or --recommend; to ask the owner to choose use the question kind"); return 2; }
    const asked = { need: text, reason, waiting: waiting ?? `레인 ${key} 진행`, ...(file !== undefined ? { file } : {}), ...(secret !== undefined ? { secret } : {}) };
    const problem = inputRequestProblem(asked);
    if (problem) {
      deps.err(`REPORT_REFUSED request needs --text (what is needed) and --reason; not sent (${problem})`);
      return 2;
    }
    sentText = serializeRequestText({ ...asked, reason: reason as string, blocking: !nonblocking });
  } else if (kind !== "question") {
    if (option !== undefined || recommend !== undefined || reason !== undefined || waiting !== undefined || nonblocking !== undefined) {
      deps.err("usage: --option, --recommend, --reason, --waiting and --nonblocking go only with the question and request kinds");
      return 2;
    }
  } else {
    if (nonblocking !== undefined) {
      deps.err("REPORT_REFUSED a lane question always waits for the owner's answer; drop --nonblocking and park on it (update_goal blocked), and go on only with work that does not depend on the answer");
      return 2;
    }
    const choices = { question: text, options: option ?? [], recommend, reason, waiting: waiting ?? `레인 ${key} 진행`, ...(doc !== undefined ? { doc } : {}) };
    const problem = decisionChoicesProblem(choices);
    if (problem) {
      deps.err(`REPORT_REFUSED question needs --option (2-9), --recommend N and --reason; a question without choices is not sent (${problem}). For an open-ended blocker use: dori report ${key} blocked --text ...`);
      return 2;
    }
    sentText = serializeDecisionText({ ...choices, recommend: Number((recommend as string).trim()), reason: reason as string, blocking: true });
  }
  const label = isRequest ? "request" : kind;
  // A report reaches the owner, so it must not hold a built-in owner banned term (owner-post.ts; the runner has no
  // supervisor config). blocked stays open: it is the urgent channel to the lead.
  if (kind !== "blocked") {
    const slots: [string, string | undefined][] = [["text", text], ["reason", reason], ...(option ?? []).map((o): [string, string] => ["option", o])];
    for (const [slot, value] of slots) {
      const term = value === undefined ? undefined : bannedTermsIn(value)[0];
      if (term === undefined) continue;
      deps.err(`REPORT_REFUSED ${label} --${slot} holds "${term}", a term text to the owner must not hold (ownerBannedTerms); not sent. Rewrite without it: name the work as task #N (태스크 #N), address the owner without a title, and run the same dori report command again`);
      return 2;
    }
  }
  return send({ kind, text: sentText, ...(parsed.values.evidence ? { evidence: parsed.values.evidence } : {}), ...answering }, () => { deps.out(`LANE_REPORTED ${key} ${label} (through the runner)`); });
};
