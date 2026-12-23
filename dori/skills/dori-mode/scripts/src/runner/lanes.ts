import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Proc } from "../lane-memory.ts";
import {
  answerSteps, ASK_SCREEN_LINES, askingLine, questionKey, REPORTED_QUESTION, reviewShown, sandboxOutsidePrompt, screenQuestion, type ScreenAnswer,
} from "../ask-user.ts";
import { listPanes, paneAlive, readScreen, sendGuarded, sendVerified, type Pane } from "../panes.ts";
import type { Clock, Runner } from "../run.ts";
import { agentArgv, argvModel, laneLaunchPrompt, manualAgentArgv, omoBridgeArgv, omoCommandIndex, laneSecretPaths, powershellLaunchLine, quote, removeLegacyLaneMcp, unsandboxedRules } from "./lane-launch.ts";
import { LANE_DAG_ENV, laneDagFile } from "../lane-dag.ts";
import { installOmoDagBridge } from "../omo-dag-bridge.ts";
import { ensureRunnerSubdir, RUNNER_PATHS, writeRunnerFile } from "./fs-safety.ts";
import { pause, resume, resumeArgv, startupPoll } from "./lane-control.ts";
import { LAUNCH_ENV_SECRETS, SECRET_ENV_LOAD } from "./lane-cli.ts";
import { LANE_WITHHELD_ENV } from "./local-child.ts";
import { GITHUB_APP_ENV, GITHUB_TOKEN_NAMES, githubAppMode, laneGitConfigEnv } from "./lane-secret-exec.ts";
import { checkCwd, effectiveWorktreeRoot, laneCwd, laneRoot, rejectionText, resolveGrants, runnerPaths, runtimeDirOption, type RunnerPolicy } from "./policy.ts";
import { infoOf, sessionRuntime } from "../runtime/index.ts";
import { omoSessionsDir } from "../config.ts";
import { findSessionFile, procTable, resolveSession, type Proc as PsProc } from "../session-id.ts";
import { laneTree, reapLaneTree } from "./lane-reap.ts";
import type { OmoAnswer, OmoQuestion, OmoResponse, OmoWatch } from "./omo-watch.ts";
import {
  DECISION_OPTIONS_MIN, LANE_QUESTION_TOOL_DOC, serializeDecisionText, serializeQuestionsText, toolQuestionChoices, toolQuestionItems,
} from "./decision-text.ts";
import type { RunnerClient } from "./client.ts";
import { SESSION_RESOLUTION_TIMEOUT_MS } from "./queries.ts";
import { omoSendKey, omoThreadSend } from "./omo-send.ts";
import { hcPaneAbsent } from "../runtime/hc.ts";
import { addInput, captureOutput, laneFilePaths, prepareInput, removeLaneTree, validateBriefFiles, type FileReaders } from "./lane-files.ts";
import { checkLaneFilesBody, LaneFileError, treeDigest } from "../lane-file-contract.ts";
import { laneProcessAlive, turnStop } from "./observe.ts";
import { STARTUP_GRACE_MS } from "./serve.ts";
import type {
  CommandResults, InventoryLane, LaneDeadReason, LaneStatus, PauseStep, RunnerEventBodies, RunnerEventType, StartupVerdict, SupervisorCommandBodies,
  TurnEvidence, LaneBriefFiles, LaneFileRun, LaneOutputFiles,
} from "./protocol.ts";

export { LANE_SOCKET, type LaneRequest, type LaneSocketLanes, serveLaneSocket } from "./lane-socket.ts";

/**
 * The lanes a runner starts and owns on its host (design 3.3, 3.4, 9.1 P3b; runner-audit design 2.3, 4).
 *
 * `lane.start` opens an hc terminal labelled with the lane key, writes the
 * brief to `<runnerDir>/briefs/<key>.md` (not /tmp), issues the lane a fresh 32-byte token, writes it to
 * `briefs/<key>.<gen>.token` (0600, one file per launch generation) and runs the agent of the requested profile from the runner's policy with
 * `DO_NOT_TRACK=1`, `DORI_LANE_KEY`, `DORI_LANE_DAG` (the DAG bridge's file; an omo lane also loads the bridge) and
 * `DORI_LANE_TOKEN_FILE` (and `DORI_HEAVY_SLOTS` / `DORI_HEAVY_MAX_LOAD` when given, and
 * `LANE_SANDBOX_REPOS` / `LANE_SANDBOX_WORKTREES` when the policy has a repos or worktree root) in front of it,
 * so the token itself is never on a command line (shell history, process listings). Only the token's sha256 is kept,
 * in `lanes.json` (0600) with the lane's pane, tab and cwd; that file is the hello inventory. The agent runs inside
 * the hc terminal, not as a child of the runner, so a runner restart does not end it. After the agent is admitted the
 * startup poll (lane-control.ts) judges whether it came up.
 *
 * `lane.adopt` takes an existing pane as a lane and issues it a token file; `lane.notify` stores the status the
 * supervisor holds for the lane (`notice`), which the lane reads with `dori lane status` over the lane socket
 * (lane-socket.ts). `lane.close` and `lane.stop` read the lane's process tree below the pane's shell, close the pane
 * and, once the pane list no longer shows it, stop what is left of that tree (TERM, then KILL after a grace; omo's RPC
 * host supervisor runs in its own process group and outlives the pane otherwise, lane-reap.ts), delete the brief and
 * the token file, forget the token, and delete the lane's sandbox TMPDIR (`laneSandboxRoot/<key>`).
 * `askTick` reads each owned lane's pane for an on-screen
 * question (the same `screenQuestion` the supervisor's ask-user sweep uses) and publishes one `lane.asking` per distinct question,
 * except that it answers a sandboxed lane's `external_directory` permission prompt itself (`sandboxOutsidePrompt`).
 *
 * Turn evidence (read-only): each pass and each `lane.observe` notes whether an owned lane's turn runs. A live lane
 * seen stopped after a running turn (or stopped for the first time after its startup window) gets one new
 * `turnStop` record for its generation: how the turn ended, what holds the lane, and whether a continuation is
 * pending (observe.ts `turnStop`). The same stop is never recorded twice, across runner restarts too (lanes.json);
 * `lane.observe` answers an idle lane's last stop, so the supervisor can tell an aborted turn from an owner pause or
 * an intended end before it recovers anything. Nothing is typed into the pane for it.
 */

export const LANES_FILE = "lanes.json";

type Publish = <T extends RunnerEventType>(type: T, body: RunnerEventBodies[T]) => void;

/** The lane's status as the supervisor last pushed it (`lane.notify`), answered to the lane's `dori lane status`. */
export type LaneNotice = {
  readonly status: string;
  readonly objection?: { readonly at: string; readonly reasons: readonly string[] };
  readonly claim?: { readonly at: string; readonly evidence: string };
};

export type LaneRecord = {
  readonly sandbox?: boolean;
  /** POSIX env and wrapper before the agent argv; absent in records written before pane run support. */
  readonly sandboxPrefix?: string;
  readonly fileRun?: LaneFileRun;
  readonly fileRevision?: number;
  readonly fileDigest?: string;
  readonly key: string;
  readonly pane: string;
  /** Always "" for an hc terminal (no tabs); kept because the hello inventory and lane events carry it. */
  readonly tab: string;
  readonly cwd: string;
  readonly tokenHash: string;
  readonly profile: string;
  readonly mode: string;
  readonly model: string;
  readonly startedAt: number;
  /** The hc server instance the lane was opened on; another instance's same address is another terminal. */
  readonly hcInstance: string;
  readonly terminalId?: string;
  /** The pid of the pane's shell at launch; seeds the memory sampler's lane attribution. Absent when hc did not report it. */
  readonly shellPid?: number;
  /** The last screen prompt key, prefixed with `tool:` while the socket question owns the wait. */
  readonly lastAsk?: string;
  /** Session, call and item fingerprints already queued as reports, retained through tool expiry and runner restart. */
  readonly reportedQuestions?: readonly string[];
  /** Opening keywords of the start (absent: the mode's default), reused by a relaunch. */
  readonly keywords?: string;
  readonly heavySlots?: number;
  readonly heavyMaxLoad?: number;
  /** The runner-config `grants` names of the start, resolved again against the current policy by a relaunch. */
  readonly grants?: readonly string[];
  /** The status the supervisor last pushed with `lane.notify`. */
  readonly notice?: LaneNotice;
  /** A pane the runner took over with `lane.adopt` rather than started; it has no brief or profile to relaunch from. */
  readonly adopted?: true;
  /** The launch generation: its token is in `briefs/<key>.<gen>.token`. Absent (adopted, or an older runner's record): `briefs/<key>.token`. */
  readonly gen?: number;
  /** A turn was seen running since `turnStop` was recorded. */
  readonly turnRunning?: true;
  /** The last stopped turn of this generation; a launch starts a record without it. */
  readonly turnStop?: TurnEvidence;
  /**
   * The owner started the lane from the web app (`lane.start` `webManual`): its agent opened with no prompt or session
   * and waits for the owner. Kept by a relaunch; the runner never types, pauses, resumes or answers into such a lane.
   */
  readonly webManual?: true;
};

export type RunnerLanesDeps = {
  readonly fileReaders?: Partial<FileReaders>;
  readonly remote?: boolean;
  readonly procs?: () => Promise<readonly Proc[]>;
  readonly runnerDir: string;
  /** The lane sandbox TMPDIR root (`cleanupPaths(...).laneSandbox`): `lane.close` deletes `<root>/<key>` once the pane is gone. */
  readonly laneSandboxRoot?: string;
  readonly run: Runner;
  readonly clock: Clock;
  readonly policy: RunnerPolicy;
  readonly publish: Publish;
  readonly token?: () => string;
  /** The startup verdict of a just-admitted agent (default: lane-control.ts `startupPoll`). */
  readonly startup?: (pane: string) => Promise<StartupVerdict>;
  /** Removes a stale lane `.omo/mcp.json` in the lane's cwd before the agent starts (default: `removeLegacyLaneMcp`). */
  readonly legacyMcp?: (cwd: string) => Promise<boolean>;
  /** Resolves a pane's directory for the allowedRoots check (default `fs.realpathSync`). */
  readonly realpath?: (path: string) => string;
  /** Runs before each start without holding it up: on macOS the BrowserSkill window check (browser-window.ts). */
  readonly browserCheck?: (key: string) => Promise<void>;
  /** This host's OS (default `process.platform`): on win32 a lane's terminal runs Windows PowerShell, which gets `powershellLaunchLine`. */
  readonly platform?: NodeJS.Platform;
  /** Whether omo lane messages require `omo thread send` (default on; see `laneSendRpc`). */
  readonly sendRpc?: boolean;
  /** omo's sessions directory, where `send` finds a lane's session by its start time (default `omoSessionsDir()`). */
  readonly sessionsDir?: string;
  /**
   * Answers open question call `call` of omo session `session` (the OmoWatch the activity pass samples); without it a
   * `send` with an answer steers the text.
   */
  readonly respond?: (session: string, call: string, answer: OmoAnswer) => Promise<OmoResponse>;
  /** Where `send` logs how it delivered an answer (default `console.log`). */
  readonly log?: (line: string) => void;
};

/**
 * The owner's answer to a lane's question tool call that a `lane.send` carries: the call's questions and the labels.
 */
export type LaneQuestionAnswer = { readonly questions: readonly string[]; readonly answers: OmoAnswer["answers"] };

/** Whether omo lane sends use thread RPC: on unless `DORI_LANE_SEND_RPC` is `off`. */
export const laneSendRpc = (env: Readonly<Record<string, string | undefined>>): boolean => env.DORI_LANE_SEND_RPC !== "off";

export type Effect<T extends keyof CommandResults> = { readonly detail: string; readonly result: CommandResults[T] };

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
/**
 * The waits of `answer`: before each step after the first (omo drew what a key opened within 200 ms in every measured
 * case), and before each read-back of the screen until the prompt is gone; about four seconds in all.
 */
const ANSWER_STEP_MS = 250;
const ANSWER_CHECK_MS = [250, 250, 500, 1000, 2000] as const;
/** The agent profile of a review lane: always sandboxed, launched with `LANE_SANDBOX_PROFILE=review` (lane-sandbox.sh). */
export const REVIEW_PROFILE = "review";

/** Whether a lane of `profile` (with its recorded `sandbox` flag) runs in the lane sandbox; a review lane always does. */
export const sandboxedLane = (profile: string, sandbox?: boolean): boolean =>
  sandbox === true || profile === "sandboxed" || profile === REVIEW_PROFILE;

/** What a launch needs; a relaunch takes it from the record. */
type LaunchInput = {
  readonly sandbox?: boolean;
  readonly fileRun?: LaneFileRun;
  readonly mayStart?: (value: boolean) => void;
  readonly key: string; readonly cwd: string; readonly profile: string; readonly mode: string; readonly model: string;
  readonly keywords?: string; readonly session?: string;
  readonly heavySlots?: number; readonly heavyMaxLoad?: number;
  readonly grants?: readonly string[];
  readonly webManual?: true;
};
type LaunchOptions = Pick<LaunchInput, "keywords" | "session" | "heavySlots" | "heavyMaxLoad" | "grants">;
/** The optional `LaunchInput` fields a start body or a lane record carries, each set only when present (no explicit undefined). */
const launchOptions = (o: { [K in keyof LaunchOptions]?: LaunchOptions[K] | undefined }): LaunchOptions => ({
  ...(o.keywords !== undefined ? { keywords: o.keywords } : {}), ...(o.session !== undefined ? { session: o.session } : {}),
  ...(o.heavySlots !== undefined ? { heavySlots: o.heavySlots } : {}), ...(o.heavyMaxLoad !== undefined ? { heavyMaxLoad: o.heavyMaxLoad } : {}),
  ...(o.grants?.length ? { grants: o.grants } : {}),
});
/** Whether any of `args` names (by basename) one of `programs`. */
const runsProgram = (args: readonly string[], programs: ReadonlySet<string>): boolean => args.some((arg) => programs.has(basename(arg)));
/**
 * The programs an agent argv's leading command chain names: its `NAME=value` assignments dropped, then every part before the
 * first flag (the `env`/wrapper/agent words the launch line `exec`s through), by basename and minus shells.
 */
const chainPrograms = (argv: readonly string[]): ReadonlySet<string> => {
  const words = argv.filter((arg) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg));
  const flag = words.findIndex((arg) => arg.startsWith("-"));
  return new Set((flag < 0 ? words : words.slice(0, flag)).map((arg) => basename(arg)).filter((name) => !SHELL_PROGRAM.test(name)));
};
/** A login or plain shell as a process's program name: the shell a lane's terminal opens with, before the launch line `exec`s. */
const SHELL_PROGRAM = /^-?(?:sh|bash|zsh|dash|ksh|mksh|fish|csh|tcsh)$/;
/** The shell variable a web-manual launch line holds the secret env loader's output in, until it is evaluated. */
const SECRET_ENV_VAR = "__dori_secret_env";

/** `RUNNER_WEB_MANUAL <key> ...`: what the runner answers an automated `send`, `pause` or `resume` of a web-manual lane. */
const webManualRefusal = (key: string, what: string): string => `RUNNER_WEB_MANUAL ${key} is driven by its owner from the web app; ${what} refused`;

/** `model`: the model the agent argv names (a profile may pin its own over the requested one). */
type Launched = { readonly pane: string; readonly resumed: boolean; readonly startup: StartupVerdict; readonly cwd: string; readonly model?: string };

/** One question's report: DECISION v2 from the lane question tool, or the bare question when it has too few options. */
const questionReport = (question: OmoQuestion): string =>
  question.options.length < DECISION_OPTIONS_MIN ? question.question : serializeDecisionText(toolQuestionChoices(question));

/**
 * The one report of a question tool call with several questions (QUESTIONS v1), or undefined when the call has one
 * question or cannot be one form (toolQuestionItems): then each question is reported on its own.
 */
const callReport = (questions: readonly OmoQuestion[]): string | undefined => {
  const items = toolQuestionItems(questions);
  return items && serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items });
};

/** Pin working sessions for questions even without an activity subscriber. Only sending lines needs hub opt-in. */
export const laneActivityPass = (deps: {
  readonly watch: Pick<OmoWatch, "activity" | "release" | "questions">;
  readonly client: Pick<RunnerClient, "activity" | "connected">;
  readonly lanes: Pick<RunnerLanes, "records" | "activitySessions" | "sampleQuestions">;
  readonly now: () => number;
  readonly signal: AbortSignal;
}) => {
  const sessions = new Map<string, { readonly id: string; readonly tokenHash: string }>();
  const sent = new Map<string, string>();
  let sender: RunnerClient["activity"];
  let checkAt = -Infinity;
  let resolving = false;
  const drop = (key: string, id: string) => {
    sessions.delete(key);
    sent.delete(key);
    deps.lanes.sampleQuestions(key);
    deps.watch.release(id);
  };
  const sample = (record: LaneRecord, id: string) => {
    const item = deps.watch.activity(id);
    deps.lanes.sampleQuestions(record.key, { id, record, calls: deps.watch.questions(id) });
    return item;
  };
  return async () => {
    const send = deps.client.activity;
    if (send !== sender) sent.clear();
    sender = send;
    const records = deps.lanes.records();
    const working = (record: LaneRecord) => (record.notice?.status ?? "working") === "working";
    for (const [key, { id, tokenHash }] of sessions) {
      const record = records[key];
      if (!record || !working(record) || record.tokenHash !== tokenHash) {
        drop(key, id);
        continue;
      }
      const item = sample(record, id);
      if (!send || !item) continue;
      const line = JSON.stringify([item.doing, item.text, item.step]);
      if (sent.get(key) !== line && send({ key, ...item })) sent.set(key, line);
    }
    if (resolving) return;
    const active = Object.values(records).filter(working);
    if (!active.length || (deps.now() < checkAt && active.every(({ key }) => sessions.has(key)))) return;
    resolving = true;
    try {
      const found = await deps.lanes.activitySessions(active);
      if (deps.signal.aborted) return;
      checkAt = deps.now() + 10_000;
      const current = deps.lanes.records();
      for (const { key, tokenHash } of active) {
        const record = current[key];
        if (!record || record.tokenHash !== tokenHash || !working(record)) continue;
        const id = found.get(key);
        const previous = sessions.get(key)?.id;
        if (previous === id) continue;
        if (previous) drop(key, previous);
        if (id) {
          sessions.set(key, { id, tokenHash });
          sample(record, id);
        }
      }
    } finally {
      resolving = false;
    }
  };
};

type QuestionSample = {
  readonly id: string;
  readonly record: LaneRecord;
  readonly calls: ReturnType<OmoWatch["questions"]>;
};

export class RunnerLanes {
  private readonly questionSamples = new Map<string, QuestionSample>();

  constructor(private readonly deps: RunnerLanesDeps) {}

  /** Keep the live map between samples: a screen read or a nudge can race the next activity tick. */
  sampleQuestions(key: string, sample?: QuestionSample): void {
    if (!sample) {
      this.questionSamples.delete(key);
      return;
    }
    this.questionSamples.set(key, sample);
    const { record, calls, id } = sample;
    if (!calls.size || record.webManual) return;
    const reported = new Set(record.reportedQuestions);
    const publish = (text: string, fingerprints: readonly string[]) => {
      this.deps.publish("lane.report", { key, kind: "question", text });
      for (const fingerprint of fingerprints) reported.add(fingerprint);
      this.update(key, (r) => ({ ...r, reportedQuestions: [...reported] }));
    };
    for (const [call, questions] of calls) {
      // Fingerprints stay per question, so a call an older runner reported question by question is not reported again.
      const fingerprints = questions.map((_, index) => hash(JSON.stringify([id, call, index])));
      const whole = callReport(questions);
      if (whole !== undefined) {
        if (!fingerprints.some((f) => reported.has(f))) publish(whole, fingerprints);
        continue;
      }
      for (const [index, question] of questions.entries()) {
        const fingerprint = fingerprints[index] as string;
        if (!reported.has(fingerprint)) publish(questionReport(question), [fingerprint]);
      }
    }
    if (!record.lastAsk) this.markToolAsk(key);
  }

  private markToolAsk(key: string, seen = ""): void {
    this.deps.publish("lane.asking", { key, text: REPORTED_QUESTION });
    this.update(key, (r) => ({ ...r, lastAsk: `tool:${seen}` }));
  }

  private toolAsking(record: LaneRecord): boolean {
    const sample = this.questionSamples.get(record.key);
    return !record.webManual && sample !== undefined && sample.record.tokenHash === record.tokenHash && sample.calls.size > 0;
  }

  /**
   * `unsandboxedRules` for this host, spelled with its path module: an unsandboxed lane gets the sandbox's read scope,
   * everything but the secrets the sandbox hides (`laneSecretPaths` under the home, each name of the Toodo root and the
   * runner dir). omo cannot tell writes from reads outside the cwd, and nothing else bounds an unsandboxed lane's
   * processes anyway. Like the sandbox, it denies secrets that exist at launch (globs are always kept), which keeps the
   * Windows launch line short. The fallback, for a secret that cannot be written as a rule, is what a sandboxed lane
   * may also write: its own `cwd` (named, not left to omo's working directory), the runner directory (its brief,
   * attachments, output and the lane-mode dori), the repos and worktree roots, the temp directory and omo's own ~/.omo.
   */
  private outsideRules(cwd: string): string {
    const paths = runnerPaths();
    const { policy, runnerDir } = this.deps;
    const secrets = laneSecretPaths({ home: homedir(), roots: laneRoot().names, runnerDir }, paths.join)
      .filter((path) => /[*?]/.test(path) || existsSync(path));
    const dirs = [cwd, runnerDir, policy.reposRoot ?? policy.sandboxReposRoot, effectiveWorktreeRoot(policy), tmpdir(), paths.join(homedir(), ".omo")];
    return unsandboxedRules(secrets, dirs.filter((dir): dir is string => dir !== undefined), paths.join);
  }

  /** The running hc server's identity (stored in a record's `hcInstance`). */
  private instance(): Promise<string | undefined> {
    return sessionRuntime(this.deps.run).instance();
  }

  /**
   * The lane's live pane, or undefined when it is gone: another hc instance, not listed, or another terminal at that
   * address. `knownInstance` is the hc server's, when the caller already read it.
   */
  async currentPane(record: LaneRecord, panes?: readonly Pane[], knownInstance?: string): Promise<Pane | undefined> {
    const instance = knownInstance ?? await this.instance();
    if (!instance || record.hcInstance !== instance) return undefined;
    const pane = (panes ?? await sessionRuntime(this.deps.run).listPanes()).find((p) => p.pane_id === record.pane);
    return pane && (!record.terminalId || record.terminalId === pane.terminal_id) ? pane : undefined;
  }

  private async requirePane(record: LaneRecord): Promise<void> {
    if (!await this.currentPane(record)) throw new Error(`RUNNER_LANE_ABSENT ${record.key} pane ${record.pane} is gone`);
  }

  private get file(): string { return join(this.deps.runnerDir, LANES_FILE); }

  records(): Record<string, LaneRecord> {
    return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, LaneRecord>) : {};
  }

  /** Resolve only owned terminals. A reused pane address must never expose another lane's conversation. */
  async activitySessions(records: readonly LaneRecord[]): Promise<Map<string, string>> {
    const run: Runner = (argv, opts) => this.deps.run(argv, { ...opts, timeoutMs: SESSION_RESOLUTION_TIMEOUT_MS });
    const runtime = sessionRuntime(run);
    const [panes, instance, table] = await Promise.all([runtime.listPanes(), runtime.instance(), procTable(run)]);
    const found = new Map<string, string>();
    await Promise.all(records.map(async (record) => {
      if (!instance || !await this.currentPane(record, panes, instance)) return;
      const id = await this.laneSession(record, run, table);
      if (id) found.set(record.key, id);
    }));
    return found;
  }

  private save(records: Record<string, LaneRecord>): void {
    writeRunnerFile(this.file, `${JSON.stringify(records, null, 2)}\n`);
  }

  briefPath(key: string): string {
    return join(this.deps.runnerDir, RUNNER_PATHS.briefs, `${key}.md`);
  }

  /**
   * The lane's current token file, next to its brief in the owner-only briefs directory: each launch generation has its
   * own (`<key>.<gen>.token`), so a session from before a relaunch, which keeps re-reading its old DORI_LANE_TOKEN_FILE,
   * finds no token once that file is deleted. An adopted lane (never relaunched) keeps the stable `<key>.token`.
   */
  tokenPath(key: string): string {
    return this.tokenFileOf(key, this.records()[key]?.gen);
  }

  private tokenFileOf(key: string, gen: number | undefined): string {
    return join(this.deps.runnerDir, RUNNER_PATHS.briefs, gen === undefined ? `${key}.token` : `${key}.${gen}.token`);
  }

  private newToken(): string {
    return (this.deps.token ?? (() => randomBytes(32).toString("base64url")))();
  }

  /** Deletes the lane's brief and both token files (generation `gen` and the stable adopted one), and its file trees when `trees`. */
  private forgetLaneFiles(key: string, gen: number | undefined, trees: boolean): void {
    rmSync(this.briefPath(key), { force: true });
    rmSync(this.tokenFileOf(key, gen), { force: true });
    rmSync(this.tokenFileOf(key, undefined), { force: true });
    if (!trees) return;
    const paths = laneFilePaths(this.deps.runnerDir, key);
    for (const path of [paths.input, paths.output, paths.stage]) removeLaneTree(this.deps.runnerDir, path);
  }

  /** Throws `RUNNER_CMD_REJECTED <rule>` when a pane directory found on this host is not under the policy's allowedRoots. */
  private checkPaneCwd(cwd: string): void {
    const refused = checkCwd(this.deps.policy, cwd, this.deps.realpath ?? realpathSync);
    if (refused) throw new Error(`${rejectionText(refused.rule)} ${refused.detail}`);
  }

  /**
   * Runs the policy's `sandboxCheck` (when set) before a sandboxed start writes or opens anything: a wrapper that cannot
   * sandbox on this host (no bwrap, user namespaces off) would otherwise run the agent unsandboxed or not at all.
   * Throws `RUNNER_CMD_REJECTED sandbox-unavailable <stderr>`, the shape checkPaneCwd uses, so the lead sees the rule.
   */
  private async checkSandbox(key: string): Promise<void> {
    const argv = this.deps.policy.sandboxCheck;
    if (!argv?.length) throw new LaneFileError("LANE_FILES_SANDBOX_CHECK_MISSING", key,
      `no sandboxCheck argv is configured; add "sandboxCheck": [<wrapper>, "--check"] to ${JSON.stringify(join(this.deps.runnerDir, "runner-config.json"))} using the sandbox wrapper argv, then retry`);
    let why: string | undefined;
    let marker = false;
    try {
      const ran = await this.deps.run(argv, { timeoutMs: 30_000 });
      if (ran.code !== 0) why = ran.err.trim() || ran.out.trim() || `${argv.join(" ")} exited ${ran.code}`;
      marker = ran.out.split(/\r?\n/).includes("DORI_LANE_FILES=1");
    } catch (e) { why = `${argv.join(" ")}: ${e instanceof Error ? e.message : String(e)}`; }
    if (why !== undefined) throw new Error(`${rejectionText("sandbox-unavailable")} ${why}`);
    if (!marker) throw new LaneFileError("LANE_FILES_SANDBOX_OLD", key,
      "sandboxCheck succeeded without DORI_LANE_FILES=1; run dori runner update and refresh the maintained lane-sandbox wrapper, or update the configured custom wrapper to grant own-key .files read-only and .out read-write and print DORI_LANE_FILES=1 after its successful --check; then retry");
  }

  inventory(): InventoryLane[] {
    return Object.values(this.records()).map((r) => ({ key: r.key, pane: r.pane, tab: r.tab }));
  }

  /** Whether `token` is the one issued to lane `key`, compared in constant time. */
  tokenFor(key: string, token: string): boolean {
    const record = this.records()[key];
    if (!record) return false;
    const want = Buffer.from(record.tokenHash, "hex");
    const got = Buffer.from(hash(token), "hex");
    return want.length === got.length && timingSafeEqual(want, got);
  }

  /** The status the supervisor last pushed for lane `key` (`lane.notify`), if any. */
  notice(key: string): LaneNotice | undefined {
    return this.records()[key]?.notice;
  }

  /** The key of the lane whose record holds `pane` (adopt refuses a pane another lane holds). */
  keyForPane(pane: string): string | undefined {
    return Object.values(this.records()).find((r) => r.pane === pane)?.key;
  }

  /** The working directory recorded for lane `key`, if the runner owns it. */
  cwdOf(key: string): string | undefined {
    return this.records()[key]?.cwd;
  }

  reportFiles(key: string): LaneOutputFiles | undefined {
    const record = this.record(key);
    if (!record.fileRun) return undefined;
    const tree = captureOutput(this.deps.runnerDir, key, record.fileRun, this.deps.remote, this.deps.fileReaders);
    const sha256 = treeDigest(tree);
    const revision = record.fileDigest === sha256 ? record.fileRevision! : (record.fileRevision ?? 0) + 1;
    if (!Number.isSafeInteger(revision) || revision < 1) throw new LaneFileError("LANE_FILES_INVALID", key, "invalid file payload (revision); regenerate the brief or report and retry");
    try { this.update(key, (r) => ({ ...r, fileRevision: revision, fileDigest: sha256 })); }
    catch { throw new LaneFileError("LANE_REPORT_STORE_FAILED", key, "the complete report was not stored by the runner; fix runner disk space and permissions, then claim done again"); }
    return { run: record.fileRun, revision, sha256, tree };
  }

  async start(body: SupervisorCommandBodies["lane.start"]): Promise<Effect<"lane.start">> {
    if (this.records()[body.key]) throw new Error(`RUNNER_LANE_EXISTS ${body.key}`);
    if (!body.files) throw new LaneFileError("LANE_FILES_INPUT_REQUIRED", body.key, "this start needs a fresh lead brief and attachment scan; launch the lane again from the lead");
    validateBriefFiles(body.key, body.briefText, body.files);
    checkLaneFilesBody(body.key, body);
    // policy.ts checkCommand fills a missing cwd (the lane's own laneCwd) at dispatch; a body without one never got checked.
    const cwd = body.cwd;
    if (cwd === undefined) throw new Error(`${rejectionText("cwd-missing")} ${body.key}`);
    if (cwd === laneCwd(this.deps.runnerDir, body.key)) {
      ensureRunnerSubdir(this.deps.runnerDir, RUNNER_PATHS.lanes);
      ensureRunnerSubdir(this.deps.runnerDir, join(RUNNER_PATHS.lanes, body.key));
    }
    if (body.sandbox || body.agentProfile === REVIEW_PROFILE) await this.checkSandbox(body.key);
    void this.deps.browserCheck?.(body.key);
    let mayStart = false;
    try {
      prepareInput(this.deps.runnerDir, body.key, body.briefText, body.files, false, body.conversation);
      const launched = await this.launch({
        sandbox: body.sandbox,
        fileRun: body.files.run, mayStart: (value) => { mayStart = value; },
        key: body.key, cwd, profile: body.agentProfile, mode: body.mode, model: body.model,
        ...launchOptions(body),
        ...(body.webManual === true ? { webManual: true as const } : {}),
      });
      return { detail: `started pane=${launched.pane}`, result: {
        pane: launched.pane, tab: "", startup: launched.startup, cwd: launched.cwd, ...(launched.model ? { model: launched.model } : {}),
      } };
    } catch (error) {
      if (!mayStart && !this.records()[body.key]) this.forgetLaneFiles(body.key, 1, true);
      throw error;
    }
  }

  /** Opens the lane's hc terminal and runs its agent there; publishes `lane.started`. */
  private async launch(input: LaunchInput): Promise<Launched> {
    const { key, cwd } = input;
    const hcInstance = await this.instance();
    if (!hcInstance) throw new Error("RUNNER_HC_INSTANCE_UNKNOWN cannot identify the hc server");
    const brief = this.briefPath(key);
    const keywords = input.keywords ?? (input.mode === "mass-ulw" ? "mass-ulw" : "ulw");
    const prompt = laneLaunchPrompt(keywords, brief, key);
    const agentValues = { prompt, model: input.model, brief };
    // Grants resolve before a terminal opens: a name the table no longer has, or a path it may not name, starts nothing.
    const granted = input.grants?.length
      ? resolveGrants(this.deps.policy, input.grants, {
        home: homedir(), root: laneRoot(), ...runtimeDirOption(), realpath: this.deps.realpath ?? realpathSync, isCheckout: (path) => existsSync(join(path, ".git")),
      })
      : undefined;
    const outside = sandboxedLane(input.profile, input.sandbox) ? undefined : this.outsideRules(cwd);
    // A web-manual lane opens with no prompt and resumes no session, whatever the start or record carries. An omo lane
    // also loads the DAG bridge, which writes its workflow runs to the lane's DAG file (DORI_LANE_DAG).
    const argv = omoBridgeArgv(input.webManual
      ? manualAgentArgv(this.deps.policy, input.profile, { model: input.model, brief })
      : agentArgv(this.deps.policy, input.profile, agentValues, input.session, outside), installOmoDagBridge(this.deps.runnerDir));
    const resumed = !input.webManual && input.session !== undefined && resumeArgv(this.deps.policy.agents[input.profile] ?? [], input.session) !== undefined;
    const runtime = sessionRuntime(this.deps.run);
    const { pane, terminalId, shellPid } = await runtime.open({ key, cwd });
    await (this.deps.legacyMcp ?? removeLegacyLaneMcp)(cwd);
    const token = this.newToken();
    ensureRunnerSubdir(this.deps.runnerDir, RUNNER_PATHS.briefs);
    const previous = this.records()[key];
    const gen = (previous?.gen ?? 0) + 1;
    const tokenFile = this.tokenFileOf(key, gen);
    writeRunnerFile(tokenFile, token);
    let command: string;
    let sandboxPrefix: string | undefined;
    try {
      ({ command, sandboxPrefix } = this.buildLaunchCommand(input, argv, tokenFile, granted));
    } catch (e) {
      // A refused launch line (a review lane or an unsafe argv on Windows) starts nothing.
      rmSync(tokenFile, { force: true });
      await runtime.close(pane);
      throw e;
    }
    input.mayStart?.(true);
    const ran = await runtime.run(pane, command);
    if (ran.code !== 0) {
      input.mayStart?.(false);
      rmSync(tokenFile, { force: true });
      await runtime.close(pane);
      throw new Error(`hc send failed: ${(ran.err || ran.out).trim()}`);
    }
    this.save({
      ...this.records(),
      [key]: {
        key, pane, tab: "", cwd, tokenHash: hash(token), profile: input.profile, mode: input.mode, model: input.model, startedAt: this.deps.clock.now(), gen,
        ...(input.fileRun ? { fileRun: input.fileRun } : {}),
        ...(input.sandbox !== undefined ? { sandbox: input.sandbox } : {}),
        ...(sandboxPrefix !== undefined ? { sandboxPrefix } : {}),
        hcInstance, ...(terminalId ? { terminalId } : {}), ...(shellPid ? { shellPid } : {}),
        ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
        ...(input.heavySlots !== undefined ? { heavySlots: input.heavySlots } : {}), ...(input.heavyMaxLoad !== undefined ? { heavyMaxLoad: input.heavyMaxLoad } : {}),
        ...(input.grants?.length ? { grants: input.grants } : {}),
        ...(input.webManual ? { webManual: true as const } : {}),
      },
    });
    // The replaced generation's token is forgotten (its hash went with the old record) and its file deleted.
    if (previous) rmSync(this.tokenFileOf(key, previous.gen), { force: true });
    this.deps.publish("lane.started", { key, pane, tab: "", session: "", ...(input.fileRun ? { fileRun: input.fileRun } : {}) });
    // What the last failed web-manual process probe saw, appended to an unconfirmed verdict so the owner sees why.
    let probed = "";
    const polled = await (this.deps.startup?.(pane) ?? (input.webManual
      ? startupPoll({ run: this.deps.run, clock: this.deps.clock }, pane, (run) => this.manualProcess(run, pane, key, argv, shellPid, (seen) => { probed = seen; }), true)
      : startupPoll(
        { run: this.deps.run, clock: this.deps.clock }, pane,
        !resumed && argv.includes(prompt) ? (run) => laneProcessAlive(run, pane, key) : undefined,
      )));
    const startup = polled.verdict === "unconfirmed" && probed ? { ...polled, detail: `${polled.detail}; process probe saw: ${probed}` } : polled;
    const model = argvModel(argv);
    return { pane, resumed, startup, cwd, ...(model ? { model } : {}) };
  }

  /**
   * Positive proof that a web-manual lane's own process runs in `pane`, by the first of three proofs: the lane's agent
   * process as `laneProcessAlive` finds it (its environment, where readable); hc's foreground entry for the terminal's
   * root process (the shell the launch line was typed into) running one of the programs of the launched `argv` (the
   * wrapper, the agent); or the OS process table (`ps`) showing the root process running one of them. Only the line's
   * `exec` turns that shell into them. The agent's argv names no brief, so the argv match `laneProcessAlive` uses cannot
   * see it, and hc omits the foreground entry of an idle agent after the exec (it reads the shell as sitting at a prompt),
   * hence the `ps` proof; `shellPid` is the pid `runtime.open` reported, used when hc's process info names none.
   * A probe that proves nothing tells `seen` what hc and `ps` answered.
   */
  private async manualProcess(
    run: Runner, pane: string, key: string, argv: readonly string[], shellPid?: number, seen?: (what: string) => void,
  ): Promise<boolean> {
    if (await laneProcessAlive(run, pane, key, this.deps.procs)) return true;
    const programs = chainPrograms(argv);
    const read = await sessionRuntime(run).processInfo(pane);
    const info = infoOf(read);
    const root = info?.shell_pid === undefined ? undefined : info.foreground_processes?.find((p) => p.pid === info.shell_pid);
    if (runsProgram(root?.argv ?? [], programs)) return true;
    const hc = "error" in read ? `hc process info failed (${read.error})`
      : `hc root pid ${info?.shell_pid ?? "none"} runs ${root?.argv?.join(" ") || "no foreground entry"}`;
    const looked = `looking for ${[...programs].join(", ") || "no program"}`;
    const pid = info?.shell_pid ?? shellPid;
    if (pid === undefined) {
      seen?.(`${hc}; no pid for ps; ${looked}`);
      return false;
    }
    const ps = await run(["ps", "-o", "args=", "-p", String(pid)]);
    if (ps.code === 0 && runsProgram(ps.out.split(/\s+/), programs)) return true;
    const answer = (ps.out || ps.err).trim().slice(0, 160) || "no output";
    seen?.(`${hc}; ps -p ${pid} exited ${ps.code}${ps.timedOut ? " (timed out)" : ""}: ${answer}; ${looked}`);
    return false;
  }

  /**
   * Builds the launch line and the sandbox wrapper argv for commands running with the same lane permissions: on a
   * Windows host (no lane sandbox) the PowerShell line, which refuses a review lane (it runs only sandboxed); else the
   * POSIX line. A web-manual lane runs only sandboxed on POSIX: its line checks the secret env loader's exit status
   * before evaluating its assignments (a failed loader ends the terminal) and `exec`s the agent argv, so the agent's exit
   * closes the terminal rather than leaving the owner a shell outside the lane's agent. When the runner's environment
   * names withheld variables (LANE_WITHHELD_ENV, set by the supervisor for its local runner), the POSIX line unsets
   * them first: hc may give the terminal the environment of its core, which the lead started with the env file's
   * secrets.
   * The agent, its sandbox wrapper and anything typed into the shell later all run without them. Outside App mode the
   * PowerShell line is left as it was and unsets nothing.
   *
   * App mode (GITHUB_APP_ENV in the runner's environment: set by the supervisor for its local runner, learned from the
   * supervisor's grants by a remote one) changes both lines: they unset every GitHub token name (GITHUB_TOKEN_NAMES,
   * withheld or inherited) and the withheld GH_TOKEN and GITHUB_TOKEN too, and set GITHUB_APP_ENV, which the lane's
   * `dori secret` and the sandbox wrappers read. A lane that may push (not a review lane) also gets laneGitConfigEnv:
   * git push over https asks this lane's `dori git-credential` for a short-lived push token on each use.
   */
  private buildLaunchCommand(
    input: LaunchInput, argv: readonly string[], tokenFile: string, granted: ReturnType<typeof resolveGrants> | undefined,
  ): { readonly command: string; readonly sandboxPrefix: string | undefined } {
    const { key } = input;
    const review = input.profile === REVIEW_PROFILE;
    if (input.webManual && (review || !sandboxedLane(input.profile, input.sandbox))) {
      throw new Error(`RUNNER_LANE_MANUAL_UNSANDBOXED ${key}: a web-manual lane runs only in the lane sandbox`);
    }
    if (input.webManual && (this.deps.platform ?? process.platform) === "win32") {
      throw new Error(`RUNNER_LANE_MANUAL_UNSUPPORTED ${key}: a Windows runner has no lane sandbox for a web-manual lane`);
    }
    // The lane's `dori`: the runner bundle's own on a remote runner, the host's on the local one.
    const cli = quote(this.deps.remote ? join(this.deps.runnerDir, "bin", "dori") : "dori");
    const app = githubAppMode(process.env);
    const appEnv: readonly (readonly [string, string])[] = app ? [[GITHUB_APP_ENV, "1"], ...(review ? [] : laneGitConfigEnv(cli))] : [];
    if ((this.deps.platform ?? process.platform) === "win32") {
      if (review) throw new Error(`RUNNER_LANE_REVIEW_UNSANDBOXED ${key}: a review lane runs only in the lane sandbox, which a Windows runner does not have`);
      return {
        command: powershellLaunchLine([
          ["DO_NOT_TRACK", "1"], ["DORI_LANE_KEY", key], [LANE_DAG_ENV, laneDagFile(key)], ["DORI_LANE_TOKEN_FILE", tokenFile],
          ...(input.fileRun ? [["DORI_LANE_OUT", laneFilePaths(this.deps.runnerDir, key).output] as const] : []),
          ...(input.heavySlots !== undefined ? [["DORI_HEAVY_SLOTS", String(input.heavySlots)] as const] : []),
          ...(input.heavyMaxLoad !== undefined ? [["DORI_HEAVY_MAX_LOAD", String(input.heavyMaxLoad)] as const] : []),
          ...appEnv,
        ], argv, input.cwd, app ? GITHUB_TOKEN_NAMES : []),
        sandboxPrefix: undefined,
      };
    }
    const { policy } = this.deps;
    const reposRoot = policy.reposRoot ?? policy.sandboxReposRoot;
    const worktreeRoot = effectiveWorktreeRoot(policy);
    const env = [
      // omo 5.1.84+ asks a first-run telemetry consent question on screen; a lane cannot answer it (and a sandboxed
      // lane may not keep the answer), so every lane starts opted out and never stops at that dialog.
      "DO_NOT_TRACK=1",
      `DORI_LANE_KEY=${quote(key)}`, `${LANE_DAG_ENV}=${quote(laneDagFile(key))}`, `DORI_LANE_TOKEN_FILE=${quote(tokenFile)}`,
      ...(input.fileRun ? [`DORI_LANE_OUT=${quote(laneFilePaths(this.deps.runnerDir, key).output)}`] : []),
      ...(input.heavySlots !== undefined ? [`DORI_HEAVY_SLOTS=${input.heavySlots}`] : []),
      ...(input.heavyMaxLoad !== undefined ? [`DORI_HEAVY_MAX_LOAD=${input.heavyMaxLoad}`] : []),
      // A review lane writes no worktree, repo or grant: it gets the review profile and none of the rw roots below.
      ...(review ? [`LANE_SANDBOX_PROFILE=${REVIEW_PROFILE}`] : []),
      // Where a lane started without --cwd makes its worktree; the macOS lane-sandbox makes them writable.
      ...(!review && reposRoot !== undefined ? [`LANE_SANDBOX_REPOS=${quote(reposRoot)}`] : []),
      ...(!review && worktreeRoot !== undefined ? [`LANE_SANDBOX_WORKTREES=${quote(worktreeRoot)}`] : []),
      // The lane's runner-config grants: the wrapper binds these on top of its own, under its hide list.
      ...(!review && granted?.write.length ? [`LANE_SANDBOX_RW=${quote(granted.write.join(":"))}`] : []),
      ...(granted?.read.length ? [`LANE_SANDBOX_RO=${quote(granted.read.join(":"))}`] : []),
      ...appEnv.map(([name, value]) => `${name}=${quote(value)}`),
    ];
    const wrapper = this.deps.policy.sandboxCheck?.slice(0, -1) ?? [];
    // A sandboxed lane gets the wrapper its start was checked with even when its profile names it another way
    // (a bare `lane-sandbox`, a `~` path) or puts something before it. An unsandboxed lane gets it only when
    // its argv runs behind that wrapper.
    const sandboxPrefix = wrapper.length > 0 && (sandboxedLane(input.profile, input.sandbox) || wrapper.every((part, at) => argv[at] === part))
      ? ["env", ...env, ...wrapper.map(quote)].join(" ")
      : undefined;
    // Only the value of each assignment is quoted, so /bin/sh still reads KEY=value as an assignment.
    // The load marker prefixes only the one secret env call, so the agent's environment never carries it.
    const loader = `${SECRET_ENV_LOAD}=1 ${cli} secret env`;
    const withheld = (process.env[LANE_WITHHELD_ENV] ?? "").split(",")
      .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && (app || !(LAUNCH_ENV_SECRETS as readonly string[]).includes(name)));
    const unsetNames = app ? [...new Set([...withheld, ...GITHUB_TOKEN_NAMES])] : withheld;
    const unset = unsetNames.length > 0 ? `unset ${unsetNames.join(" ")}; ` : "";
    const command = unset + (input.webManual
      ? `export ${env.join(" ")}; ${SECRET_ENV_VAR}="$(${loader})" || exit 1; eval "$${SECRET_ENV_VAR}"; unset ${SECRET_ENV_VAR}; exec ${argv.map(quote).join(" ")}`
      : `export ${env.join(" ")}; eval "$(${loader})"; ${argv.map(quote).join(" ")}`);
    return { command, sandboxPrefix };
  }

  private record(key: string): LaneRecord {
    const record = this.records()[key];
    if (!record) throw new Error(`RUNNER_LANE_UNKNOWN ${key}`);
    return record;
  }

  private update(key: string, change: (record: LaneRecord) => LaneRecord): void {
    const records = this.records();
    const current = records[key];
    if (current) this.save({ ...records, [key]: change(current) });
  }

  /**
   * Takes the existing hc terminal `pane` of this host as lane `key`: hc must list it (`RUNNER_LANE_PANE_MISSING`) and it
   * must belong to no other lane. Issues a token into `briefs/<key>.token`;
   * the lane has no token variable, so the lane CLI reads that file by key.
   *
   * A lane this runner already records is taken over again (`readopt`) when the record names the same `pane` and hc
   * still lists that terminal: the supervisor may have lost a lane whose start it saw fail, while the runner kept it.
   * A record in any other pane is `RUNNER_LANE_EXISTS`.
   */
  async adopt(body: SupervisorCommandBodies["lane.adopt"]): Promise<Effect<"lane.adopt">> {
    const existing = this.records()[body.key];
    if (existing) return this.readopt(existing, body.pane);
    const owner = this.keyForPane(body.pane);
    if (owner) throw new Error(`RUNNER_LANE_TARGET_BUSY pane ${body.pane} is already lane ${owner}`);
    const hcInstance = await this.instance();
    if (!hcInstance) throw new Error("RUNNER_HC_INSTANCE_UNKNOWN cannot identify the hc server");
    const info = (await sessionRuntime(this.deps.run).listPanes()).find((p) => p.pane_id === body.pane);
    if (!info) throw new Error(`RUNNER_LANE_PANE_MISSING pane ${body.pane} is not an hc terminal on this host`);
    // The pane's own directory is where the lane works, whatever body.cwd (already checked at dispatch) says.
    const paneCwd = info.cwd;
    if (paneCwd === undefined && body.cwd === undefined) throw new Error(`${rejectionText("cwd-missing")} pane ${body.pane} reports no directory`);
    for (const dir of [body.cwd, paneCwd]) if (dir !== undefined) this.checkPaneCwd(dir);
    const cwd = body.cwd ?? paneCwd ?? "";
    const token = this.newToken();
    ensureRunnerSubdir(this.deps.runnerDir, RUNNER_PATHS.briefs);
    const tokenFile = this.tokenPath(body.key);
    writeRunnerFile(tokenFile, token);
    this.save({
      ...this.records(),
      [body.key]: { key: body.key, pane: body.pane, tab: "", cwd, tokenHash: hash(token), profile: "", mode: body.mode, model: body.model, startedAt: this.deps.clock.now(), adopted: true, hcInstance, ...(info.terminal_id ? { terminalId: info.terminal_id } : {}) },
    });
    this.deps.publish("lane.started", { key: body.key, pane: body.pane, tab: "", session: "" });
    return { detail: `adopted pane=${body.pane}`, result: { pane: body.pane, tab: "", tokenFile } };
  }

  /**
   * Takes over lane `record` again in its own live `pane`: the record stays as it is (a started lane is not marked
   * adopted, so it can still be recovered from its brief) and `lane.started` goes out for it, as `recover` does for a
   * live lane. Its token is kept, since the running agent holds it; only a token file that is gone gets a fresh token
   * at the same path, as the lane could not authenticate without one anyway.
   */
  private async readopt(record: LaneRecord, pane: string): Promise<Effect<"lane.adopt">> {
    if (record.pane !== pane) throw new Error(`RUNNER_LANE_EXISTS ${record.key} in pane ${record.pane}`);
    if (!await this.currentPane(record)) throw new Error(`RUNNER_LANE_EXISTS ${record.key}; its pane ${record.pane} is gone`);
    const tokenFile = this.tokenPath(record.key);
    let detail = `re-adopted pane=${record.pane}`;
    if (!existsSync(tokenFile)) {
      const token = this.newToken();
      ensureRunnerSubdir(this.deps.runnerDir, RUNNER_PATHS.briefs);
      writeRunnerFile(tokenFile, token);
      this.update(record.key, (r) => ({ ...r, tokenHash: hash(token) }));
      detail += "; token reissued";
    }
    this.deps.publish("lane.started", { key: record.key, pane: record.pane, tab: record.tab, session: "", ...(record.fileRun ? { fileRun: record.fileRun } : {}) });
    return { detail, result: { pane: record.pane, tab: record.tab, tokenFile } };
  }

  /** Stores the status the supervisor holds for the lane, answered to the lane's `dori lane status`. */
  async notify(body: SupervisorCommandBodies["lane.notify"]): Promise<Effect<"lane.notify">> {
    this.record(body.key);
    const notice: LaneNotice = { status: body.status, ...(body.objection ? { objection: body.objection } : {}), ...(body.claim ? { claim: body.claim } : {}) };
    this.update(body.key, (r) => ({ ...r, notice }));
    return { detail: `noted ${body.status}`, result: {} };
  }

  /** Adds lead files to a running lane's briefs/<key>.files (`dori attach`); only a lane started with lane files has one. */
  async attach(body: SupervisorCommandBodies["lane.attach"]): Promise<Effect<"lane.attach">> {
    const record = this.record(body.key);
    if (!record.fileRun) throw new LaneFileError("LANE_ATTACH_UNMANAGED", body.key, "this lane was not started with lane files (adopted or started by an older dori); relaunch it from the lead to attach files");
    checkLaneFilesBody(body.key, body);
    const dir = addInput(this.deps.runnerDir, body.key, body.tree);
    return { detail: `attached files=${body.tree.files.length} dir=${dir}`, result: { dir } };
  }

  /**
   * Closes the lane's terminal and reads the pane list back (`gone`); only once the pane is gone are its brief and token
   * file deleted and its token forgotten. A pane still listed keeps the lane's record.
   */
  async close(key: string): Promise<Effect<"lane.close">> {
    const record = this.record(key);
    const current = await this.currentPane(record);
    const closed: "pane" | "none" = current ? "pane" : "none";
    // The lane's process tree is only known by parentage while its TUI lives, so it is read before the pane closes.
    const tree = current ? await laneTree(this.deps.run, record.pane).catch(() => []) : [];
    if (current) await sessionRuntime(this.deps.run).close(record.pane);
    let gone = !current;
    try {
      if (record.webManual) gone = await hcPaneAbsent(this.deps.run, record.pane);
      else if (current) gone = !(await sessionRuntime(this.deps.run).listPanes()).some((p) => p.pane_id === record.pane);
    }
    catch { gone = false; }
    // A pane still listed (or a list that cannot be read) may still run the agent: its record and token stay, so it can
    // still report and a later close can reach it.
    if (!gone) return { detail: `close left pane=${record.pane} listed; lane kept`, result: { closed, gone } };
    this.forgetLaneFiles(key, record.gen, record.fileRun !== undefined);
    const { [key]: _gone, ...rest } = this.records();
    this.save(rest);
    const reaped = await this.reap(tree);
    const sandbox = await this.removeSandbox(key);
    const detail = [current ? `closed pane=${record.pane}` : "closed none", reaped, sandbox].filter(Boolean).join("; ");
    return { detail, result: { closed, gone } };
  }

  /** Stops what is left of a closed lane's process tree (lane-reap.ts); a failure is reported, never thrown. */
  private async reap(tree: readonly PsProc[]): Promise<string | undefined> {
    try {
      const n = await reapLaneTree(this.deps.run, this.deps.clock, tree);
      return n > 0 ? `reaped ${n} leftover process${n === 1 ? "" : "es"}` : undefined;
    } catch (e) {
      return `leftover processes not reaped: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /** Deletes the lane's sandbox TMPDIR; a failure is reported, never thrown. Only a plain single-segment key is touched. */
  private async removeSandbox(key: string): Promise<string | undefined> {
    const root = this.deps.laneSandboxRoot;
    if (!root || !/^[^/\\]+$/.test(key) || key === "." || key === ".." || key === "_check") return undefined;
    const dir = join(root, key);
    try {
      const existed = existsSync(dir);
      await rm(dir, { recursive: true, force: true });
      return existed ? "sandbox removed" : undefined;
    } catch (e) {
      return `sandbox not removed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private requiresRpc(record: LaneRecord): boolean {
    const argv = this.deps.policy.agents[record.profile];
    // An adopted lane or a removed profile cannot prove that typing is safe.
    return this.deps.sendRpc !== false && (!argv?.length || omoCommandIndex(argv) >= 0);
  }

  /**
   * The omo session of a lane whose pane is current: the agent's below the pane's shell (session-id.ts resolveSession).
   * Windows has no `ps` to list that tree, so there it is the newest session file in omo's directory for the lane's cwd
   * written since this launch, as the Conversation tab finds it (queries.ts queryLaneConversation); a file of an
   * earlier launch is never taken. "" when none is found.
   */
  private async laneSession(record: LaneRecord, run: Runner, table: readonly PsProc[]): Promise<string> {
    const sessionsDir = this.deps.sessionsDir ?? omoSessionsDir();
    const hit = await resolveSession(record.pane, record.cwd, table, { run, sessionsDir });
    if (hit.id || (this.deps.platform ?? process.platform) !== "win32") return hit.id;
    return findSessionFile(sessionsDir, { key: record.key, cwd: record.cwd, since: record.startedAt })?.id ?? "";
  }

  private async sendRpc(record: LaneRecord, text: string, messageId?: string, refuseWhileAsking?: boolean) {
    const { run } = this.deps;
    const session = await this.laneSession(record, run, await procTable(run));
    // A question can start while the process table and session files are being read.
    if (refuseWhileAsking && this.toolAsking(record)) return { kind: "asking" as const };
    return session
      ? omoThreadSend(run, { session, cwd: record.cwd, text, key: omoSendKey(record.key, text, messageId) })
      : { kind: "unavailable" as const, reason: "no omo session" };
  }

  /**
   * Omo lanes use thread RPC only: a missing session or failed RPC returns RUNNER_LANE_RPC_ONLY so queued
   * messages can retry with the same key. Only other agents or `sendRpc` off allow guarded or verified typing.
   * `rpcOnly` forbids even those exceptions. `refuseWhileAsking` blocks both paths during a question. An `answer` first
   * closes the lane's open question call in omo (answerQuestion); only when that fails does the text go either path.
   */
  async send(
    key: string, text: string, verify: boolean,
    opts: {
      readonly mode?: "verified" | "guarded"; readonly refuseWhileAsking?: boolean; readonly rpcOnly?: boolean; readonly messageId?: string;
      readonly answer?: LaneQuestionAnswer;
    } = {},
  ): Promise<Effect<"lane.send">> {
    const record = this.record(key);
    if (record.webManual) return { detail: "refused web-manual", result: { delivery: "failed", refusal: webManualRefusal(key, "typing") } };
    const asking = (): Effect<"lane.send"> => ({
      detail: "refused asking", result: { delivery: "failed", refusal: `RUNNER_LANE_ASKING ${key} shows a question prompt; not typed` },
    });
    if (opts.refuseWhileAsking && (record.lastAsk || this.toolAsking(record))) return asking();
    if (opts.answer && await this.answerQuestion(record, text, opts.answer)) {
      return { detail: "answered in omo", result: { delivery: "delivered" } };
    }
    await this.requirePane(record);
    if (opts.rpcOnly || this.requiresRpc(record)) {
      const sent = this.deps.sendRpc === false ? undefined : await this.sendRpc(record, text, opts.messageId, opts.refuseWhileAsking);
      if (sent?.kind === "asking") return asking();
      if (sent?.kind === "delivered") return { detail: `sent rpc ${sent.delivery}${sent.deduplicated ? " deduplicated" : ""}`, result: { delivery: "delivered" } };
      const why = sent ? `rpc unavailable: ${sent.reason}` : "rpc off on this runner";
      const next = sent ? "check the lane's omo session and retry over RPC" : "enable DORI_LANE_SEND_RPC on the runner and retry";
      return { detail: `refused rpc-only; ${why}`, result: { delivery: "failed", refusal: `RUNNER_LANE_RPC_ONLY ${key} not typed: ${why}; ${next}` } };
    }
    if (opts.refuseWhileAsking && this.toolAsking(record)) return asking();
    let refusal: string | undefined;
    const delivery = opts.mode === "guarded"
      ? await sendGuarded(this.deps.run, record.pane, text)
      : await sendVerified(this.deps.run, this.deps.clock, record.pane, text, verify, (why) => { refusal = why; });
    if (delivery === "failed") throw new Error(`RUNNER_LANE_SEND_FAILED ${key}${refusal ? `: ${refusal}` : ""}`);
    return { detail: `sent ${delivery}`, result: { delivery } };
  }

  /**
   * Closes the lane's open question call that asks exactly `answer.questions` (same texts, same order) in the session
   * the activity pass last sampled for this launch, with the chosen labels and `text` as the comment. False, logged,
   * when no call matches, there is no omo watch, or omo refused the answer or could not be reached: the caller steers.
   */
  private async answerQuestion(record: LaneRecord, text: string, answer: LaneQuestionAnswer): Promise<boolean> {
    const log = this.deps.log ?? console.log;
    const sample = this.questionSamples.get(record.key);
    const asks = (questions: readonly OmoQuestion[]) => questions.length === answer.questions.length
      && questions.every((q, i) => q.question === answer.questions[i]);
    const call = sample?.record.tokenHash === record.tokenHash
      ? [...sample.calls].find(([, questions]) => asks(questions))?.[0] : undefined;
    if (!sample || call === undefined || !this.deps.respond) {
      log(`LANE_QUESTION_ANSWER_STEERED ${record.key} -: ${this.deps.respond ? "no open question call matches" : "no omo watch"}`);
      return false;
    }
    const result = await this.deps.respond(sample.id, call, { answers: answer.answers, comment: text });
    if (result.ok) log(`LANE_QUESTION_ANSWERED ${record.key} ${call}: closed in omo`);
    else log(`LANE_QUESTION_ANSWER_STEERED ${record.key} ${call}: omo answer failed (${result.reason})`);
    return result.ok;
  }

  /** `lane.pause` on the lane's pane (lane-control.ts `pause`). */
  async pause(key: string, step: PauseStep = "both"): Promise<Effect<"lane.pause">> {
    if (this.record(key).webManual) throw new Error(webManualRefusal(key, "pause"));
    await this.requirePane(this.record(key));
    const result = await pause({ run: this.deps.run, clock: this.deps.clock }, this.record(key).pane, step);
    return { detail: `paused ${step} goal=${result.goal ?? "-"} working=${result.working ?? "-"} stopped=${result.stopped ?? "-"}`, result };
  }

  /** `lane.resume` on the lane's pane (lane-control.ts `resume`). */
  async resume(key: string, cmdId?: string): Promise<Effect<"lane.resume">> {
    const record = this.record(key);
    if (record.webManual) throw new Error(webManualRefusal(key, "resume"));
    await this.requirePane(record);
    const release = this.requiresRpc(record)
      ? async (text: string) => (await this.sendRpc(record, text, cmdId)).kind === "delivered"
      : undefined;
    const result = await resume({ run: this.deps.run, clock: this.deps.clock }, record.pane, release);
    return { detail: `resumed goal=${result.goal}`, result };
  }

  /**
   * `lane.answer`: answers the prompt the lane's screen shows now with the prompt's keys (ask-user.ts `answerSteps`).
   * omo offers no structured answer for these prompts, so the runner reads the screen again first and presses nothing
   * unless a prompt shows and, when `question` names one, it is that prompt. A web-manual lane is its owner's to answer
   * at the terminal. Once the prompt is gone the lane forgets it (`lastAsk`), so `send` takes text again and the
   * lane's next prompt (a batch's next question) is published again.
   */
  async answer(key: string, body: { readonly question?: string; readonly option?: number; readonly text?: string }): Promise<Effect<"lane.answer">> {
    const record = this.record(key);
    const refuse = (outcome: "stale" | "invalid" | "failed", detail: string): Effect<"lane.answer"> =>
      ({ detail: `answer ${outcome}: ${detail}`, result: { outcome, detail } });
    if (record.webManual) return refuse("invalid", webManualRefusal(key, "answering"));
    if ((body.option === undefined) === (body.text === undefined)) return refuse("invalid", "give exactly one of an option and a text");
    // A text is typed into the prompt's one-line field, where a line break would submit it early.
    const text = body.text?.replace(/\s+/g, " ").trim();
    if (text === "") return refuse("invalid", "the text is empty");
    const answer: ScreenAnswer = text === undefined ? { option: body.option ?? 0 } : { text };
    await this.requirePane(record);
    const { run, clock } = this.deps;
    const read = () => readScreen(run, record.pane, ASK_SCREEN_LINES).catch(() => "");
    const q = screenQuestion(await read());
    if (!q) return refuse("stale", "the lane's screen shows no prompt");
    const asked = questionKey(q);
    if (body.question !== undefined && body.question !== asked) return refuse("stale", "the lane's screen shows another prompt");
    const steps = answerSteps(q, answer);
    if (typeof steps === "string") return refuse("invalid", steps);
    const runtime = sessionRuntime(run);
    for (const [i, step] of steps.entries()) {
      if (i > 0) await clock.sleep(ANSWER_STEP_MS);
      if ("keys" in step) {
        const [first, ...more] = step.keys;
        if (first !== undefined && !(await runtime.key(record.pane, first, ...more))) return refuse("failed", `the pane refused the keys ${step.keys.join(" ")}`);
      } else if (!(await runtime.sendText(record.pane, step.text, { force: true }))) {
        // hc refuses a plain send while the terminal is blocked on the prompt; `force` types into its own-answer field.
        return refuse("failed", "the pane refused the text");
      }
    }
    let submitted = false;
    for (const wait of ANSWER_CHECK_MS) {
      await clock.sleep(wait);
      const screen = await read();
      if (!screen.trim()) continue;
      // A batch's last answer and an own answer stop on the review page, which Enter submits; pressed once only.
      if (reviewShown(screen)) {
        if (!submitted && await runtime.key(record.pane, "enter")) submitted = true;
        continue;
      }
      const now = screenQuestion(screen);
      if (now && questionKey(now) === asked) continue;
      // As askTick forgets a prompt that left the screen: a published one is cleared for the supervisor too.
      if (this.toolAsking(record)) {
        this.markToolAsk(key);
        return { detail: "answered prompt", result: { outcome: "answered" } };
      }
      const lastAsk = this.record(key).lastAsk;
      if (lastAsk && !lastAsk.startsWith("auto:")) this.deps.publish("lane.progress", { key, askingCleared: true });
      this.update(key, ({ lastAsk: _was, ...rest }) => rest);
      return { detail: `answered ${"option" in answer ? `option ${answer.option + 1}` : "with text"}`, result: { outcome: "answered" } };
    }
    return refuse("failed", "the prompt still shows after the keys");
  }

  /** A fresh pane's agent reads unknown until it first reports its state: a lane this young is still starting. */
  private starting(record: { readonly startedAt: number }): boolean {
    return this.deps.clock.now() - record.startedAt < STARTUP_GRACE_MS;
  }

  /** Whether the lane's agent process still runs in `pane` though hc no longer detects it (observe.ts `laneProcessAlive`). */
  private processAlive(key: string, pane: Pane | undefined): Promise<boolean> {
    return pane ? laneProcessAlive(this.deps.run, pane.pane_id, key, this.deps.procs) : Promise.resolve(false);
  }

  async observe(key: string): Promise<Effect<"lane.observe">> {
    const record = this.record(key);
    const pane = await this.currentPane(record);
    // The same alive test as serve.ts observeHost, so the runner and the supervisor call one pane the same: hc's
    // agent status, and the lane's agent process when hc misses it.
    let status: LaneStatus = !pane ? "missing" : !paneAlive(pane) ? "dead" : pane.agent_status === "working" ? "working" : "idle";
    if (status === "dead" && await this.processAlive(key, pane)) status = "idle";
    const reason: LaneDeadReason | undefined = !pane ? "pane-missing" : undefined;
    // A dead agent is answered but published only by the serve loop, which holds it back through the startup and dead
    // grace windows (serve.ts serveRunner); a one-off read here would skip them.
    if (status !== "dead") this.deps.publish("lane.state", { key, status, pane: record.pane, ...(reason ? { reason } : {}) });
    if (!pane) throw new Error(`RUNNER_LANE_ABSENT ${key} pane ${record.pane} is gone`);
    await this.noteTurn(record, pane);
    const turn = status === "idle" ? this.records()[key]?.turnStop : undefined;
    return { detail: `observed ${status}`, result: { status, ...(turn ? { turn } : {}) } };
  }

  /**
   * Notes the lane's turn: a working pane marks a turn running; a stopped live pane after a running turn (or with no
   * stop recorded yet, once past its startup window) records the next stop from its screen (`screen`, else read here).
   * An unreadable or empty screen records nothing, so the next pass tries again.
   */
  private async noteTurn(record: LaneRecord, pane: Pane, screen?: string): Promise<void> {
    if (!paneAlive(pane)) return;
    if (pane.agent_status === "working") {
      if (!record.turnRunning) this.update(record.key, (r) => ({ ...r, turnRunning: true }));
      return;
    }
    if ((record.turnStop && !record.turnRunning) || this.starting(record)) return;
    const text = screen ?? await readScreen(this.deps.run, record.pane, ASK_SCREEN_LINES).catch(() => "");
    const asking = this.toolAsking(record);
    if (!text.trim() && !asking) return;
    const evidence: TurnEvidence = {
      gen: record.gen ?? 0, stop: (record.turnStop?.stop ?? 0) + 1, at: this.deps.clock.now(),
      ...turnStop(text, asking || screenQuestion(text) !== null),
    };
    this.update(record.key, ({ turnRunning: _ran, ...rest }) => ({ ...rest, turnStop: evidence }));
  }

  /**
   * Starts the lane again from its brief when its pane or agent is gone (`paneAlive`); a live lane is left alone. The old
   * record stays until the relaunch has a new pane, so a failed relaunch throws and a later recover can retry it. A live
   * lane publishes `lane.started` for its current record, which completes the supervisor's pending recovery. `session`
   * resumes that agent session when the profile allows (`resumed` says whether it did); a web-manual lane keeps its mark
   * and relaunches idle, with no prompt and no session.
   */
  async recover(key: string, session?: string, briefText?: string, files?: LaneBriefFiles, conversation?: "c"): Promise<Effect<"lane.recover">> {
    const record = this.record(key);
    if ((briefText === undefined) !== (files === undefined)) throw new LaneFileError("LANE_FILES_INVALID", key, "invalid file payload (recover-pair); regenerate the brief or report and retry");
    const pane = await this.currentPane(record);
    // A pane still in its startup window whose agent has not reported yet is starting, not dead: closing its terminal would
    // kill the launch in progress, so it is left alone like a live one. So is a pane whose agent process still runs.
    const alive = paneAlive(pane) || await this.processAlive(key, pane);
    if (alive || (pane && this.starting(record))) {
      this.deps.publish("lane.started", { key, pane: record.pane, tab: record.tab, session: "", ...(record.fileRun ? { fileRun: record.fileRun } : {}) });
      return { detail: `${alive ? "alive" : "starting"} pane=${record.pane}`, result: { pane: record.pane, tab: record.tab, relaunched: false, resumed: false } };
    }
    if (record.adopted) throw new Error(`RUNNER_LANE_ADOPTED ${key} was adopted, not started here; it has no brief or profile to relaunch from`);
    if (briefText === undefined || files === undefined) throw new LaneFileError("LANE_FILES_RECOVER_INPUT_REQUIRED", key, "recovery needs a fresh lead brief and attachment scan; recover the lane again from the lead");
    validateBriefFiles(key, briefText, files);
    if (sandboxedLane(record.profile, record.sandbox)) await this.checkSandbox(key);
    prepareInput(this.deps.runnerDir, key, briefText, files, true, conversation);
    // The dead terminal (its shell left behind) is removed before the relaunch opens a new one.
    if (pane) await sessionRuntime(this.deps.run).close(record.pane);
    const launched = await this.launch({
      sandbox: record.sandbox,
      fileRun: files.run,
      key, cwd: record.cwd, profile: record.profile, mode: record.mode, model: record.model,
      ...(record.webManual ? { ...launchOptions({ ...record, keywords: undefined }), webManual: true as const } : launchOptions({ ...record, session })),
    });
    // The relaunch replaced the record; a notice the supervisor pushed stays with the lane.
    if (record.notice) this.update(key, (r) => ({ ...r, notice: record.notice as LaneNotice }));
    return {
      detail: `started pane=${launched.pane}`,
      result: { pane: launched.pane, tab: "", relaunched: true, resumed: launched.resumed, startup: launched.startup, ...(launched.model ? { model: launched.model } : {}) },
    };
  }

  /**
   * One pass over the owned lanes: a question prompt on a lane's screen not published yet goes out as `lane.asking`
   * and is remembered in the record (`lastAsk`); a lane whose prompt is gone clears it, so its next question goes out
   * again. An empty or failed screen read changes nothing. Returns the keys published. Each change is written to the
   * lane's current record: the pass awaits screen reads, and a lane started or closed meanwhile must stay so.
   *
   * A sandboxed lane's `external_directory` prompt with "Allow once" selected is answered with Enter instead of
   * published: the sandbox, not the prompt, refuses the path, and the agent goes on with that error. It is remembered as
   * answered (`auto:` key), so the same prompt still showing on the next pass (the answer did not take) goes out as
   * `lane.asking` after all. An unsandboxed lane's prompt is always published: nothing else bounds what Allow reaches.
   * A web-manual lane's prompt is never answered: its owner answers at the terminal.
   */
  async askTick(panes?: readonly Pane[], instance?: string): Promise<string[]> {
    const asked: string[] = [];
    for (const initial of Object.values(this.records())) {
      const pane = await this.currentPane(initial, panes, instance);
      if (!pane) continue;
      const screen = await readScreen(this.deps.run, initial.pane, ASK_SCREEN_LINES).catch(() => "");
      await this.noteTurn(initial, pane, screen);
      if (!screen.trim()) continue;
      const record = this.records()[initial.key];
      if (!record || record.tokenHash !== initial.tokenHash) continue;
      const q = screenQuestion(screen);
      const seen = q ? questionKey(q) : undefined;
      // The mirror has no replay. Keep a reported dialog or widget quiet across a restart until it leaves the
      // screen. Selection lists (including permission prompts) still need their usual answer.
      const tool = record.lastAsk?.startsWith("tool:");
      if (q?.selected === undefined && (this.toolAsking(record)
        || (seen && (record.lastAsk === "tool:" || record.lastAsk === `tool:${seen}`)))) {
        if (!tool) this.markToolAsk(record.key, seen);
        else if (seen && record.lastAsk !== `tool:${seen}`) {
          this.update(record.key, (r) => ({ ...r, lastAsk: `tool:${seen}` }));
        }
        continue;
      }
      if (seen === record.lastAsk) continue;
      const published = record.lastAsk && !record.lastAsk.startsWith("auto:");
      if (q && seen && !record.webManual && record.lastAsk !== `auto:${seen}` && sandboxedLane(record.profile, record.sandbox) && sandboxOutsidePrompt(q)
        && await sessionRuntime(this.deps.run).key(record.pane, "enter").catch(() => false)) {
        if (published) this.deps.publish("lane.progress", { key: record.key, askingCleared: true });
        this.update(record.key, (r) => ({ ...r, lastAsk: `auto:${seen}` }));
        continue;
      }
      if (q) { this.deps.publish("lane.asking", { key: record.key, text: askingLine(record.key, q) }); asked.push(record.key); }
      else if (published) this.deps.publish("lane.progress", { key: record.key, askingCleared: true });
      this.update(record.key, ({ lastAsk: _was, ...rest }) => (seen ? { ...rest, lastAsk: seen } : rest));
    }
    return asked;
  }
}
