import type { Pane } from "./panes.ts";
import type { KilledProc } from "./pressure.ts";
import type { Lane, Objection } from "./registry.ts";
import type { Ran, Runner } from "./run.ts";
import { remoteRunner } from "./remote-jobs.ts";
import type { RunnerCall } from "./runner/call.ts";
import type {
  CommandResults, DurableCommandType, JsonValue, LaneInspection, LaneStatus, MachineObservation, QueryBodies, QueryResults, QueryType,
  SupervisorCommandBodies, ToolJobView, TurnEvidence, WebTerminalAttestation,
} from "./runner/protocol.ts";
import { LOCAL_RUNNER } from "./runner/serve.ts";
import { isLaneFile, isLaneOutputFiles } from "./lane-files.ts";
import { LANE_DAG_VERSION, parseLaneDag } from "./lane-dag.ts";
import { isLaneCommandRun, isLaneCommands } from "./lane-commands.ts";
import { isLaneSessionVisit, type LaneSessionVisit } from "./lane-sessions.ts";
import type { SupervisorLaneDag } from "../../../../../src/lib/supervisor-status.ts";
import {
  LANE_CONVERSATION_MAX_ENTRIES, LANE_CONVERSATION_OUTPUT_MAX, LANE_DIR_MAX_ENTRIES, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_TITLE_MAX,
  LANE_STATUS_NAMES_MAX, LANE_STATUS_TEXT_MAX, type LaneCommand, type LaneCommandRun, type LaneConversation, type LaneDir, type LaneToolOutput,
} from "../../../../../src/lib/lane-conversation.ts";
import { checkLaneFilesBody, hash } from "./lane-file-contract.ts";
import type { DecisionQuestionAnswer } from "./decision-delivery.ts";
import type { LaneBriefFiles, LaneFile, LaneFileTree, LaneOutputFiles, LaneOutputList } from "./runner/protocol.ts";
import { errText } from "./line-text.ts";

/**
 * The lane facade (design 3.3): every lane and host-pane operation the supervisor and the CLI need, each one a single
 * runner call. Reads are `q.*` queries, effects are durable commands awaited by their `cmd.result`. Supervisor modules
 * reach lanes only through this; this module reaches runners only through `RunnerCall`, and it owns the type guards
 * that turn a runner's JSON answer into `QueryResults` / `CommandResults`.
 */

export type PaneRef = { readonly machine?: string; readonly pane?: string };
export type LaneRef = Pick<Lane, "key" | "machine" | "runner" | "pane" | "tab" | "cwd" | "remoteCwd" | "mode" | "model">;
export type Delivery = "delivered" | "unconfirmed" | "failed" | "sent";
export type SendOptions = {
  readonly mode?: "verified" | "guarded"; readonly inputCheck?: boolean; readonly refuseWhileAsking?: boolean; readonly cmdId?: string;
  /**
   * The owner's answer to the lane's open question tool call, which the runner gives omo instead of steering the text
   * (the text becomes the answer's comment). runner/call.ts drops it for a runner that did not announce
   * LANE_QUESTION_RESPONSE_FEATURE, which then steers the text as before; a dismissal (`cancelled`) for one that did
   * not announce LANE_QUESTION_DISMISS_FEATURE.
   */
  readonly answer?: DecisionQuestionAnswer;
  /**
   * The owner's own words to a lane that takes no other input (registry.ts takesOwnerInput); a runner without
   * LANE_OWNER_INPUT_FEATURE is not sent them.
   */
  readonly owner?: true;
  /**
   * Called when the verified result says the runner keyed the owner's choice into the lane's on-screen question
   * (`answeredOnScreen`): the lane's question tool already returned that answer and the text was not delivered, so the
   * caller may treat the answer as confirmed by the lane. The send still returns "delivered".
   */
  readonly onAnsweredOnScreen?: () => void;
  /**
   * The text may name a command of the lane's omo, which then runs instead of a message going (`onCommand` hears what
   * became of it). runner/call.ts drops it for a runner without LANE_COMMANDS_FEATURE, which sends the text.
   */
  readonly command?: true;
  readonly onCommand?: (run: LaneCommandRun) => void;
  /** The request went out but no verdict came back. Only the same cmdId may be sent again. */
  readonly onPending?: () => void;
  /** Hears why a "failed" send failed: the runner's refusal (input line busy, no prompt, ...) or why the runner could not be reached. */
  readonly onFailed?: (detail: string) => void;
};
export type InspectWant = {
  readonly git?: boolean; readonly roots?: readonly string[]; readonly branches?: readonly string[]; readonly done?: string; readonly doneCwd?: string;
  readonly process?: boolean; readonly session?: boolean; readonly sessionsDir?: string; readonly cwd?: string;
};
export type StartInput = {
  /** Uses the runner's restricted review profile. */
  readonly review?: true;
  readonly files?: LaneBriefFiles;
  readonly key: string; readonly machine?: string; readonly briefText: string; readonly done: string; readonly thread: string; readonly cwd?: string;
  readonly sandbox: boolean; readonly mode: string; readonly model: string; readonly keywords: string; readonly session?: string;
  readonly heavySlots?: number; readonly heavyMaxLoad?: number; readonly cmdId?: string;
  /** Names in the runner's runner-config `grants` (`dori launch --grant`); sent only when non-empty. */
  readonly grants?: readonly string[];
  /**
   * The owner started the lane from the web app: sent as `webManual: true` without `keywords` or `session`, so the agent
   * opens idle; a runner older than WEB_MANUAL_PROTO is refused RUNNER_OUTDATED rather than sent an automated start.
   */
  readonly webManual?: true;
  /** A conversation lane whose runner writes the lane skill: sent only then (a runner without the feature never sees it). */
  readonly conversation?: "c";
};
export type AdoptInput = { readonly key: string; readonly machine?: string; readonly pane: string; readonly cwd?: string; readonly mode: string; readonly model: string };
export type GitOp =
  | { readonly op: "worktree-remove"; readonly root: string; readonly path: string }
  // `sha`: delete only while the branch is at that commit (the runner's compare-and-delete); absent: unconditional.
  | { readonly op: "branch-delete"; readonly root: string; readonly branch: string; readonly sha?: string }
  | { readonly op: "remote-branch-delete"; readonly root: string; readonly branch: string; readonly remote: string; readonly sha?: string }
  // fetch-branch: `git fetch <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>`; worktree-add: a detached worktree of `ref` at `path`.
  | { readonly op: "fetch-branch"; readonly root: string; readonly remote: string; readonly branch: string }
  | { readonly op: "worktree-add"; readonly root: string; readonly path: string; readonly ref: string }
  // worktree-prune: `git worktree prune` in `root`, dropping the records of worktrees whose directory is gone.
  | { readonly op: "worktree-prune"; readonly root: string }
  // leftover-remove: the directory at `path` git lists no worktree at, removed only while omo's own files are all it holds.
  | { readonly op: "leftover-remove"; readonly root: string; readonly path: string };
export type LaneNotice = { readonly status: string; readonly objection?: Objection; readonly claim?: { readonly at: string; readonly evidence: string } };

/**
 * `RUNNER_CONVERSATION_UNSUPPORTED`: the lane's runner is not connected or lacks LANE_CONVERSATION_FEATURE;
 * `RUNNER_DIR_UNSUPPORTED` likewise for LANE_DIR_FEATURE, `RUNNER_COMMANDS_UNSUPPORTED` for LANE_COMMANDS_FEATURE, and
 * `RUNNER_TOOL_OUTPUT_UNSUPPORTED` for LANE_TOOL_OUTPUT_FEATURE.
 */
type LaneOpsErrorCode =
  | "RUNNER_UNAVAILABLE" | "RUNNER_OUTDATED" | "RUNNER_CONVERSATION_UNSUPPORTED" | "RUNNER_DIR_UNSUPPORTED"
  | "RUNNER_COMMANDS_UNSUPPORTED" | "RUNNER_TOOL_OUTPUT_UNSUPPORTED" | "LANE_OP_FAILED" | "LANE_OP_AMBIGUOUS";

export class LaneOpsError extends Error {
  readonly detail: string;
  constructor(readonly code: LaneOpsErrorCode, readonly label: string, detail: string) {
    super(`${code} runner=${label} ${detail}`);
    this.name = "LaneOpsError";
    this.detail = detail;
  }
}

/**
 * Whether `LaneOps.webTerminal` failed because the lane's runner proved its terminal is gone (runner/queries.ts
 * queryWebTerminal), as its query dispatcher words a failed read. Any other failure, such as an unreachable runner or
 * a terminal it could not read, says nothing about the agent.
 */
export const webTerminalGone = (error: unknown, key: string): boolean =>
  error instanceof LaneOpsError && error.code === "LANE_OP_FAILED"
  && error.detail === `RUNNER_QUERY_FAILED q.lane.web-terminal RUNNER_WEB_TERMINAL_GONE ${key}`;

/** The runner that owns a lane: `Lane.runner`, else its machine, else the local runner. */
export const runnerOf = (lane: Pick<Lane, "runner" | "machine">): string => lane.runner ?? lane.machine ?? LOCAL_RUNNER;
export const machineRunner = (machine: string | undefined): string => machine ?? LOCAL_RUNNER;

/** Every lane and host-pane operation the supervisor and the CLI need. Supervisor modules import only this; this module imports only RunnerCall. */
export type LaneOps = {
  readonly worktreeJob: (lane: LaneRef) => Runner;
  readonly files: (lane: LaneRef) => Promise<LaneOutputFiles | undefined>;
  /**
   * The lane's workflow runs as its runner reads them (`q.lane.dag`); undefined when its DAG bridge wrote none, or its
   * runner is older than LANE_DAG_PROTO.
   */
  readonly dag: (lane: LaneRef) => Promise<SupervisorLaneDag | undefined>;
  /**
   * The newest window of the lane's omo session as its runner reads and sanitizes it (`q.lane.conversation`); throws
   * RUNNER_CONVERSATION_UNSUPPORTED when the runner is not connected or its connection did not announce
   * LANE_CONVERSATION_FEATURE, and LANE_OP_FAILED with the runner's detail when the read failed. `after`, the version
   * the reader holds, lets the runner hold the answer until the session changes; it is sent only to a runner whose
   * connection announced LANE_CONVERSATION_STREAM_FEATURE, and dropped for any other. Such a read also asks for tool
   * statuses (`toolStatus`, kept only for a connection that announced LANE_CONVERSATION_TOOL_STATUS_FEATURE), so a
   * tool entry may carry `failed`, and for running calls' output so far (`toolProgress`, kept only for a connection
   * that announced LANE_CONVERSATION_TOOL_PROGRESS_FEATURE), so a tool entry without output may carry `progress`; only
   * a live watch knows either. Every read asks for tool titles (`toolTitle`, kept only for a connection that announced
   * LANE_CONVERSATION_TOOL_TITLE_FEATURE), so a tool entry may carry `title`, and for entry times (`entryTime`, kept
   * only for a connection that announced LANE_CONVERSATION_ENTRY_TIME_FEATURE), so an entry may carry `at`, and for
   * thinking times (`thinkingTime`, kept only for a connection that announced LANE_CONVERSATION_THINKING_TIME_FEATURE),
   * so the window may hold `thinking` entries and a streaming read's answer may carry `thinking`, and for what the
   * assistant thought (`thinkingText`, kept only for a connection that announced
   * LANE_CONVERSATION_THINKING_TEXT_FEATURE), so a `thinking` entry may carry `text` and a streaming read's answer
   * `thinkingText`. A streaming read also asks for the omo session's status line (`sessionStatus`, kept only for a
   * connection that announced LANE_CONVERSATION_STATUS_FEATURE), so its answer may carry `status`, which only a live
   * watch reads, and for how long the message being written thought (`liveThought`, kept only for a connection that
   * announced LANE_CONVERSATION_LIVE_THOUGHT_FEATURE), so its answer may carry `liveThought`. Every read of a
   * connection that announced LANE_CONVERSATION_OLDER_FEATURE asks where older entries start (`olderPages`), so the
   * answer may carry `older`; `before`, such an offset, reads the page of entries before it instead, sent only to such
   * a runner (any other throws RUNNER_CONVERSATION_UNSUPPORTED) and never with `after`. `outputOnDemand`, kept only for
   * a connection that announced LANE_TOOL_OUTPUT_FEATURE, leaves what finished tool calls put out out of the entries.
   * `forkSource`, kept only for a connection that announced LANE_CONVERSATION_FORK_FEATURE, asks whether a closed
   * lane's session can be forked on that machine (`fork`). `session` reads that one of a closed lane's `sessions`.
   * `all`, kept only for a connection that announced LANE_CONVERSATION_ALL_SESSIONS_FEATURE, asks for the conversation
   * of every session the lane had open, so the answer may carry `visit` and `olderVisit`; its `visit` goes with
   * `before`, as the answer that gave both said, and any other connection throws RUNNER_CONVERSATION_UNSUPPORTED for
   * it.
   */
  readonly conversation: (
    lane: LaneRef, after?: number, before?: number, outputOnDemand?: boolean, forkSource?: boolean, session?: string,
    all?: { readonly visit?: number },
  ) => Promise<LaneConversation>;
  /**
   * The omo sessions the lane had open, oldest first (`q.lane.sessions`); none when its agent kept no list, or its
   * runner did not announce LANE_SESSIONS_FEATURE.
   */
  readonly sessions: (lane: LaneRef) => Promise<readonly LaneSessionVisit[]>;
  /**
   * The files of the lane's output folder on its machine, also once the lane closed (`q.lane.outputs`), and one of them
   * by its path there. Both throw RUNNER_OUTDATED for a runner that did not announce LANE_OUTPUTS_FEATURE.
   */
  readonly outputs: (lane: LaneRef) => Promise<LaneOutputList>;
  readonly output: (lane: LaneRef, path: string) => Promise<LaneFile>;
  /**
   * What the tool call of conversation entry `entry` put out, its message starting at `line` of the session's file
   * (`q.lane.tool-output`); throws RUNNER_TOOL_OUTPUT_UNSUPPORTED when the runner is not connected or its connection
   * did not announce LANE_TOOL_OUTPUT_FEATURE (or, with `session`, the one of the lane's sessions the entry is of,
   * LANE_CONVERSATION_ALL_SESSIONS_FEATURE), and LANE_OP_FAILED with the runner's detail when it could not answer.
   */
  readonly toolOutput: (lane: LaneRef, entry: string, line?: number, session?: string) => Promise<LaneToolOutput>;
  /**
   * Folder `path` ("" for the folder itself) of the lane's working folder as its runner lists it (`q.lane.dir`); throws
   * RUNNER_DIR_UNSUPPORTED when the runner is not connected or its connection did not announce LANE_DIR_FEATURE, and
   * LANE_OP_FAILED with the runner's detail when the listing failed or the path names no folder there.
   */
  readonly dir: (lane: LaneRef, path: string) => Promise<LaneDir>;
  /**
   * The commands the lane's omo offers now (`q.lane.commands`); throws RUNNER_COMMANDS_UNSUPPORTED when the runner is
   * not connected or its connection did not announce LANE_COMMANDS_FEATURE, and LANE_OP_FAILED with the runner's detail
   * when the lane's agent gave none.
   */
  readonly commands: (lane: LaneRef) => Promise<readonly LaneCommand[]>;
  /** What became of the command lane message `messageId` ran, once its send answered `running` (`q.lane.command-run`). */
  readonly commandRun: (lane: LaneRef, messageId: string) => Promise<LaneCommandRun>;
  // reads (q.*; throw LaneOpsError RUNNER_UNAVAILABLE / RUNNER_OUTDATED / LANE_OP_FAILED)
  readonly panes: (machine?: string) => Promise<Pane[]>;
  /** `lines` undefined: the visible screen; n: the last n lines of scrollback and screen ("recent"). */
  readonly screen: (ref: PaneRef, lines?: number) => Promise<string>;
  /** The last `lines` lines with their colors in `styled` too, read as a watch-only viewer; plain alone from a runner older than that. */
  readonly styledScreen: (ref: PaneRef, lines: number) => Promise<QueryResults["q.screen"]>;
  /** The pane's process info as JSON in `out` (`{result:{process_info}}`), code 1 and `err` when the runner could not read it: keeps the existing parsers. */
  readonly processInfo: (ref: PaneRef) => Promise<Ran>;
  /** From `panes()`; never throws. */
  readonly status: (ref: PaneRef) => Promise<{ readonly status?: string; readonly error?: string }>;
  readonly exists: (machine: string | undefined, paths: readonly string[]) => Promise<boolean[]>;
  readonly inspect: (lane: LaneRef, want: InspectWant) => Promise<LaneInspection>;
  /** `tools`: also hc's and omo's versions (a runner older than that field refuses the query). */
  readonly observeMachine: (machine?: string, opts?: { readonly tools?: boolean }) => Promise<MachineObservation>;
  /** The state and log so far of tool job `job` on that machine's runner. */
  readonly toolJobState: (machine: string, job: string) => Promise<ToolJobView>;
  /**
   * omo's category models in that machine's ~/.omo/omo.jsonc and the models omo there can run, read by its runner
   * (`q.omo.config`); a runner without `omoConfig` in its observation refuses it.
   */
  readonly omoConfig: (machine: string) => Promise<QueryResults["q.omo.config"]>;
  /**
   * A lane's generation and live hc terminal as its runner verifies them now (`q.lane.web-terminal`), for the owner's
   * web terminal writer; RUNNER_OUTDATED below WEB_MANUAL_PROTO, LANE_OP_FAILED with the runner's detail for a lane it
   * did not start (an older runner refuses every lane that is not web-manual).
   */
  readonly webTerminal: (lane: LaneRef, expectedPane?: string) => Promise<WebTerminalAttestation>;
  // effects (durable commands)
  /** Starts tool job `body.job` on that machine's runner; throws like `start` (an older runner: RUNNER_CMD_REJECTED unknown-type). */
  readonly toolJob: (machine: string, body: Omit<SupervisorCommandBodies["tool.job"], "cmdId">) => Promise<CommandResults["tool.job"]>;
  /** Sends one part of a new bundle to that machine's runner; throws like `start` (an older runner: RUNNER_CMD_REJECTED unknown-type). */
  readonly runnerUpgrade: (machine: string, body: Omit<SupervisorCommandBodies["runner.upgrade"], "cmdId">) => Promise<CommandResults["runner.upgrade"]>;
  /** Passes the owner's answer to sign-in `job` on that machine's runner. */
  readonly toolAnswer: (machine: string, job: string, value: string) => Promise<void>;
  readonly toolCancel: (machine: string, job: string) => Promise<void>;
  /**
   * Sets one omo category's model in that machine's ~/.omo/omo.jsonc through its runner (`omo.config.set`), answered
   * with the categories after the change; throws like `start` (an older runner: RUNNER_CMD_REJECTED unknown-type).
   */
  readonly omoConfigSet: (machine: string, body: Omit<SupervisorCommandBodies["omo.config.set"], "cmdId">) => Promise<CommandResults["omo.config.set"]>;
  /** Never throws: an unreachable runner and a failed result are "failed" (logged once per lane per minute); a timed-out or ambiguous result is "unconfirmed". */
  readonly send: (lane: LaneRef, text: string, opts?: SendOptions) => Promise<Delivery>;
  /**
   * Answers the prompt the lane's screen shows (`lane.answer`) with `answer`'s option (0-based) or own text, only
   * while the screen shows the prompt `answer.question` names (any prompt when absent). Throws RUNNER_OUTDATED when
   * the runner is connected but did not announce LANE_PROMPT_ANSWER_FEATURE, RUNNER_UNAVAILABLE when it is not
   * connected, and like `start` otherwise; a refusal is the result's outcome.
   */
  readonly answer: (lane: LaneRef, answer: LaneAnswerInput) => Promise<CommandResults["lane.answer"]>;
  /** `owner`: the lane's owner asks, which a web-manual lane's runner requires of a pause and a resume. */
  readonly pause: (lane: LaneRef, step?: "goal" | "stop" | "both", owner?: boolean) => Promise<CommandResults["lane.pause"]>;
  readonly resume: (lane: LaneRef, owner?: boolean) => Promise<CommandResults["lane.resume"]>;
  /** Throws LaneOpsError LANE_OP_FAILED with the runner's detail (RUNNER_CMD_REJECTED cwd-outside-roots, RUNNER_LANE_TARGET_BUSY, ...). */
  readonly start: (input: StartInput) => Promise<CommandResults["lane.start"]>;
  readonly adopt: (input: AdoptInput) => Promise<CommandResults["lane.adopt"]>;
  readonly recover: (lane: LaneRef, opts?: { readonly session?: string; readonly briefText?: string; readonly files?: LaneBriefFiles; readonly cmdId?: string; readonly conversation?: "c" }) => Promise<CommandResults["lane.recover"]>;
  /**
   * An ambiguous close throws LANE_OP_AMBIGUOUS (closeSequence maps it to its ambiguous step). `keepOutput` leaves the
   * lane's DORI_LANE_OUT directory on its runner; a runner older than the option deletes it as every close does.
   */
  readonly close: (lane: LaneRef, opts?: { readonly cmdId?: string; readonly keepOutput?: true }) => Promise<CommandResults["lane.close"]>;
  /** failed → {code: 1, err: detail}; ambiguous → {code: 2, err: "ambiguous: ..."} (the operation's read-back decides). */
  readonly git: (lane: LaneRef, op: GitOp, opts?: { readonly cmdId?: string }) => Promise<Ran>;
  /** Never throws (logged). */
  readonly notify: (lane: LaneRef, notice: LaneNotice) => Promise<void>;
  /** Adds `tree` to the running lane's briefs/<key>.files (proto 7); throws like `start`. */
  readonly attach: (lane: LaneRef, tree: LaneFileTree, opts?: { readonly owner?: true }) => Promise<CommandResults["lane.attach"]>;
  readonly kill: (machine: string | undefined, keys: readonly string[]) => Promise<KilledProc[]>;
  readonly observe: (lane: LaneRef) => Promise<LaneStatus>;
  /** An idle lane's last stopped turn as its runner recorded it (`lane.observe`); undefined when it has none to give. */
  readonly turn: (lane: LaneRef) => Promise<TurnEvidence | undefined>;
  /** Whether that machine's runner is connected now; false when that cannot be known. */
  readonly connected: (machine?: string) => Promise<boolean>;
  /** Whether that machine's runner is connected now with LANE_ANSWER_FEATURE in its hello; false when that cannot be known. */
  readonly laneAnswerSupported: (machine?: string) => Promise<boolean>;
  /**
   * Whether that machine's runner is connected now with LANE_SESSION_FORK_FEATURE in its hello, so a `lane.start` may
   * carry a closed lane's omo session; false when that cannot be known.
   */
  readonly sessionForkSupported: (machine?: string) => Promise<boolean>;
};

/**
 * What `LaneOps.answer` sends: the prompt's key (optional) and exactly one of an option and a text; `owner` as for
 * `send`.
 */
export type LaneAnswerInput = { readonly question?: string; readonly owner?: true } & ({ readonly option: number } | { readonly text: string });

/** The runner profiles `lane.start` names (the runner holds the argv): `sandboxed` wraps `default` in the lane sandbox. */
const AGENT_PROFILE = "default";
const SANDBOXED_PROFILE = "sandboxed";
const REVIEW_PROFILE = "review";

/** The runner-config agent profile a lane starts under. */
export const agentProfileOf = (lane: { readonly review?: boolean; readonly sandbox?: boolean }): string =>
  lane.review ? REVIEW_PROFILE : lane.sandbox ? SANDBOXED_PROFILE : AGENT_PROFILE;
/** A failed send is logged at most this often per lane. */
const SEND_LOG_EVERY_MS = 60_000;

// ---------------------------------------------------------------------------------------------------------------
// Type guards for the runner's JSON answers
// ---------------------------------------------------------------------------------------------------------------

type Obj = { readonly [k: string]: unknown };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const optStr = (v: unknown): boolean => v === undefined || isStr(v);
const optBool = (v: unknown): boolean => v === undefined || isBool(v);
const oneOf = <T extends string>(values: readonly T[]) => (v: unknown): v is T => isStr(v) && (values as readonly string[]).includes(v);
const listOf = (v: unknown, item: (x: unknown) => boolean): v is readonly unknown[] => Array.isArray(v) && v.every(item);

const LANE_STATUSES = oneOf<LaneStatus>(["working", "idle", "dead", "missing"]);
const GOALS = oneOf(["confirmed", "unconfirmed", "failed"]);
const CLOSED = oneOf(["tab", "pane", "none"]);
const DELIVERIES = oneOf<Delivery>(["delivered", "unconfirmed", "failed", "sent"]);
const isPane = (v: unknown): boolean => isObj(v) && isStr(v.pane_id) && isStr(v.workspace_id);
const isSignedInAccount = (v: unknown): boolean => isObj(v) && isStr(v.name) && (v.displayName === null || isStr(v.displayName))
  && (v.email === null || isStr(v.email)) && (v.plan === null || isStr(v.plan))
  && oneOf(["ready", "needs-sign-in", "limited"])(v.state) && isBool(v.environment)
  && (v.endsAt === undefined || isNum(v.endsAt));
const isProviderAccount = (v: unknown): boolean => isObj(v) && isStr(v.id) && isStr(v.name) && oneOf(["oauth", "api_key"])(v.authType)
  && isBool(v.configured) && (v.source === null || isStr(v.source)) && (v.envName === null || isStr(v.envName))
  && (v.accounts === null || isNum(v.accounts)) && (v.blocked === null || oneOf(["device-code-hidden", "browser-only"])(v.blocked))
  && (v.needsSignIn === undefined || listOf(v.needsSignIn, isStr))
  && (v.signedIn === undefined || listOf(v.signedIn, isSignedInAccount))
  && (v.canAdd === undefined || isBool(v.canAdd));
const isSignIn = (v: unknown): boolean => isObj(v) && (v.url === null || isStr(v.url)) && (v.ask === null || isStr(v.ask))
  && (v.options === null || listOf(v.options, isStr)) && isBool(v.secret);
const isOmoCategory = (v: unknown): boolean => isObj(v) && isStr(v.category) && (v.model === null || isStr(v.model))
  && (v.reasoning === null || isStr(v.reasoning)) && isNum(v.extraModels) && isBool(v.builtIn);
/** A runner's OmoConfigView (omo-config.ts). */
const isOmoConfig = (v: unknown): boolean => isObj(v) && isStr(v.where) && isBool(v.present) && (v.error === null || isStr(v.error))
  && listOf(v.categories, isOmoCategory) && listOf(v.models, isStr) && (v.modelsError === null || isStr(v.modelsError));
const isStartup = (v: unknown): boolean => isObj(v) && oneOf(["ok", "error", "unconfirmed"])(v.verdict) && isStr(v.detail);
const isCheck = (v: unknown): boolean => isObj(v) && isStr(v.signal) && isBool(v.ok) && isStr(v.detail);
const isWorktree = (v: unknown): boolean => isObj(v) && isStr(v.path) && isBool(v.exists);
const isTurn = (v: unknown): boolean => isObj(v) && isNum(v.gen) && isNum(v.stop) && isNum(v.at) && isBool(v.continuation)
  && oneOf(["finished", "aborted", "system-aborted", "provider-failed"])(v.cause)
  && oneOf(["none", "goal-paused", "session-paused", "goal-stopped", "goal-blocked", "goal-complete", "no-goal", "question"])(v.hold);

/** A runner's lane DAG, checked by the rules the runner read the bridge's file with (lane-dag.ts parseLaneDag). */
const isLaneDag = (v: unknown): boolean =>
  isObj(v) && parseLaneDag(JSON.stringify({ v: LANE_DAG_VERSION, session: "", at: v.at, runs: v.runs, tasks: v.tasks })) !== undefined;

/** Whether every key of `v` is one of `keys`. */
const onlyKeys = (v: Obj, keys: readonly string[]): boolean => Object.keys(v).every((k) => keys.includes(k));
/** What the assistant thought: at most LANE_CONVERSATION_TEXT_MAX characters. */
const isThoughtText = (v: unknown): boolean => isStr(v) && v.length <= LANE_CONVERSATION_TEXT_MAX;
/**
 * One LaneConversationEntry: a user or assistant text, or a tool call's name, title of at most
 * LANE_CONVERSATION_TITLE_MAX characters, and output (and whether it failed), or its progress of at most
 * LANE_CONVERSATION_OUTPUT_MAX characters while it has no output, or how long an assistant message thought (`ms`, a
 * finite non-negative number) and what it thought (`text` of at most LANE_CONVERSATION_TEXT_MAX characters), with no
 * other field. Any of them may carry the time its session recorded it (`at`, milliseconds since the epoch).
 */
const isConversationEntry = (v: unknown): boolean => isObj(v) && isStr(v.id) && (v.truncated === undefined || v.truncated === true)
  && (v.at === undefined || (Number.isSafeInteger(v.at) && (v.at as number) >= 0)) && (
  (oneOf(["user", "assistant"])(v.kind) && isStr(v.text) && onlyKeys(v, ["kind", "id", "text", "truncated", "at"]))
  || (v.kind === "tool" && isStr(v.name) && (v.output === null || isStr(v.output)) && (v.failed === undefined || v.failed === true)
    && (v.title === undefined || (isStr(v.title) && v.title.length <= LANE_CONVERSATION_TITLE_MAX))
    && (v.progress === undefined || (v.output === null && isStr(v.progress) && v.progress.length <= LANE_CONVERSATION_OUTPUT_MAX))
    && (v.result === undefined || (v.output === null && v.progress === undefined && oneOf(["text", "empty"])(v.result)))
    && (v.line === undefined || isCount(v.line))
    && onlyKeys(v, ["kind", "id", "at", "name", "title", "output", "result", "line", "progress", "truncated", "failed"]))
  || (v.kind === "thinking" && isNonNegative(v.ms) && (v.text === undefined || isThoughtText(v.text))
    && onlyKeys(v, ["kind", "id", "at", "ms", "text", "truncated"])));
/** One LaneTodoPhase: its name and its to-dos, with no other field. */
const isTodoPhase = (v: unknown): boolean => isObj(v) && onlyKeys(v, ["name", "tasks"]) && isStr(v.name)
  && listOf(v.tasks, (task) => isObj(task) && onlyKeys(task, ["content", "status"]) && isStr(task.content)
    && oneOf(["pending", "in_progress", "completed", "dropped"])(task.status));
/** One LaneDirEntry: a name, and `dir` for a folder, with no other field. */
const isOutputEntry = (v: unknown): boolean => isObj(v) && isStr(v.path) && Number.isSafeInteger(v.bytes) && (v.unsafe === undefined || v.unsafe === true);
const isDirEntry = (v: unknown): boolean => isObj(v) && isStr(v.name) && (v.dir === undefined || v.dir === true) && onlyKeys(v, ["name", "dir"]);
/** A finite number of at least 0. */
const isNonNegative = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
/** An integer of at least 0. */
const isCount = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;
/** A status line's text: at most LANE_STATUS_TEXT_MAX characters. */
const isStatusText = (v: unknown): boolean => isStr(v) && v.length <= LANE_STATUS_TEXT_MAX;
/** A LaneSessionJobs: a count and at most LANE_STATUS_NAMES_MAX names, with no other field. */
const isSessionJobs = (v: unknown): boolean => isObj(v) && onlyKeys(v, ["count", "names"]) && isCount(v.count)
  && listOf(v.names, isStatusText) && v.names.length <= LANE_STATUS_NAMES_MAX;
/** A LaneSessionStatus, with no other field. */
const isSessionStatus = (v: unknown): boolean => isObj(v)
  && onlyKeys(v, ["cwd", "model", "thinking", "context", "cost", "monitors", "background", "goal"])
  && [v.cwd, v.model, v.thinking].every((text) => text === undefined || isStatusText(text))
  && (v.context === undefined || (isObj(v.context) && onlyKeys(v.context, ["percent", "tokens", "window"])
    && isNonNegative(v.context.percent) && isCount(v.context.tokens) && isCount(v.context.window)))
  && (v.cost === undefined || isNonNegative(v.cost)) && isSessionJobs(v.monitors) && isSessionJobs(v.background)
  && (v.goal === undefined || oneOf(["active", "blocked", "paused", "done"])(v.goal));

const QUERY_GUARDS: { readonly [T in QueryType]: (v: unknown) => boolean } = {
  "q.lane.conversation": (v) => isObj(v)
    && onlyKeys(v, [
      "version", "live", "thinking", "liveThought", "thinkingText", "status", "entries", "more", "older", "todos", "state",
      "fork", "session", "visit", "olderVisit",
    ])
    && (v.visit === undefined || isCount(v.visit)) && (v.olderVisit === undefined || isCount(v.olderVisit))
    && optStr(v.session)
    && (v.fork === undefined || (isObj(v.fork) && onlyKeys(v.fork, ["session", "tokens"]) && isStr(v.fork.session)
      && (v.fork.tokens === undefined || isCount(v.fork.tokens))))
    && (v.todos === undefined || listOf(v.todos, isTodoPhase))
    && (v.older === undefined || isCount(v.older))
    && (v.thinking === undefined || isNonNegative(v.thinking)) && (v.liveThought === undefined || isNonNegative(v.liveThought))
    && (v.thinkingText === undefined || isThoughtText(v.thinkingText))
    && (v.status === undefined || isSessionStatus(v.status))
    && listOf(v.entries, isConversationEntry) && v.entries.length <= LANE_CONVERSATION_MAX_ENTRIES && isBool(v.more)
    && (v.state === null || isStr(v.state))
    && (v.version === undefined || (Number.isSafeInteger(v.version) && (v.version as number) >= 0))
    && (v.live === undefined || (isStr(v.live) && v.live.length <= LANE_CONVERSATION_TEXT_MAX)),
  "q.lane.sessions": (v) => isObj(v) && onlyKeys(v, ["sessions"]) && listOf(v.sessions, isLaneSessionVisit),
  "q.lane.outputs": (v) => isObj(v) && (isObj(v.list) ? isBool(v.list.more) && listOf(v.list.files, isOutputEntry) : isLaneFile(v.file)),
  "q.lane.tool-output": (v) => isObj(v) && onlyKeys(v, ["output", "truncated"]) && (v.truncated === undefined || v.truncated === true)
    && (v.output === null || (isStr(v.output) && v.output.length <= LANE_CONVERSATION_OUTPUT_MAX)),
  "q.lane.dir": (v) => isObj(v) && onlyKeys(v, ["entries", "more"]) && isBool(v.more) && listOf(v.entries, isDirEntry)
    && v.entries.length <= LANE_DIR_MAX_ENTRIES,
  "q.lane.commands": (v) => isObj(v) && onlyKeys(v, ["commands"]) && isLaneCommands(v.commands),
  "q.lane.command-run": (v) => isObj(v) && onlyKeys(v, ["run"]) && isLaneCommandRun(v.run),
  "q.lane.dag": (v) => isObj(v) && Object.keys(v).every((k) => k === "dag") && (v.dag === undefined || isLaneDag(v.dag)),
  "q.lane.files": (v) => isObj(v) && Object.keys(v).every((k) => k === "files") && (v.files === undefined || isLaneOutputFiles(v.files)),
  "q.panes": (v) => isObj(v) && listOf(v.panes, isPane),
  "q.screen": (v) => isObj(v) && isStr(v.text) && optStr(v.styled) && (v.toolQuestion === undefined || v.toolQuestion === true),
  "q.process": (v) => isObj(v) && (v.info === undefined || isObj(v.info)) && optStr(v.error),
  "q.stat": (v) => isObj(v) && listOf(v.exists, isBool),
  "q.lane.inspect": (v) => isObj(v) && LANE_STATUSES(v.status) && isStr(v.cwd) && isBool(v.cwdExists)
    && (v.pane === undefined || isPane(v.pane)) && (v.process === undefined || isObj(v.process))
    && (v.git === undefined || (isObj(v.git) && listOf(v.git.worktrees, isWorktree) && (v.git.branches === undefined || isObj(v.git.branches))))
    && (v.done === undefined || (isObj(v.done) && isStr(v.done.cwd) && isBool(v.done.fallback) && listOf(v.done.checks, isCheck)))
    && (v.session === undefined || (isObj(v.session) && isStr(v.session.id) && isStr(v.session.via))),
  "q.machine.observe": (v) => isObj(v) && isStr(v.os) && isNum(v.sampledAt) && isObj(v.sample) && listOf(v.panes, isPane)
    && (v.guard === undefined || (isObj(v.guard) && Object.values(v.guard).every(isNum)))
    && (v.profiles === undefined || listOf(v.profiles, isStr))
    && (v.tools === undefined || (isObj(v.tools) && [v.tools.hc, v.tools.omo].every((t) => t === null || isStr(t))))
    && (v.toolJobs === undefined || v.toolJobs === true)
    && (v.windowsToolJobs === undefined || v.windowsToolJobs === true)
    && (v.accounts === undefined || v.accounts === null || listOf(v.accounts, isProviderAccount))
    && (v.omoConfig === undefined || v.omoConfig === true),
  "q.tool.job": (v) => isObj(v) && oneOf(["running", "succeeded", "failed", "cancelled"])(v.state) && isStr(v.log)
    && (v.exitCode === null || isNum(v.exitCode)) && (v.version === null || isStr(v.version))
    && (v.signIn === null || isSignIn(v.signIn)),
  "q.omo.config": isOmoConfig,
  "q.lane.web-terminal": (v) => isObj(v) && Object.keys(v).every((k) => k === "gen" || k === "pane" || k === "terminalId")
    && Number.isSafeInteger(v.gen) && (v.gen as number) >= 0 && isStr(v.pane) && v.pane !== "" && isStr(v.terminalId) && v.terminalId !== "",
};

export const RESULT_GUARDS: { readonly [T in DurableCommandType]: (v: unknown) => boolean } = {
  "lane.start": (v) => isObj(v) && isStr(v.pane) && isStr(v.tab) && isStartup(v.startup) && optStr(v.model),
  "lane.adopt": (v) => isObj(v) && isStr(v.pane) && isStr(v.tab) && isStr(v.tokenFile),
  "lane.stop": (v) => isObj(v) && CLOSED(v.closed) && isBool(v.gone),
  "lane.close": (v) => isObj(v) && CLOSED(v.closed) && isBool(v.gone),
  "lane.pause": (v) => isObj(v) && (v.goal === undefined || GOALS(v.goal)) && optBool(v.working) && optBool(v.stopped),
  "lane.resume": (v) => isObj(v) && GOALS(v.goal),
  "lane.recover": (v) => isObj(v) && isStr(v.pane) && isStr(v.tab) && isBool(v.relaunched) && isBool(v.resumed) && (v.startup === undefined || isStartup(v.startup)) && optStr(v.model),
  "lane.send": (v) => isObj(v) && DELIVERIES(v.delivery) && optStr(v.refusal) && (v.answeredOnScreen === undefined || v.answeredOnScreen === true)
    && (v.command === undefined || isLaneCommandRun(v.command)),
  "lane.answer": (v) => isObj(v) && isStr(v.outcome) && ["answered", "stale", "invalid", "failed"].includes(v.outcome) && optStr(v.detail),
  "lane.notify": (v) => v === undefined || isObj(v),
  "lane.attach": (v) => isObj(v) && isStr(v.dir),
  "lane.git": (v) => isObj(v) && isNum(v.code) && isStr(v.out) && isStr(v.err),
  "lane.observe": (v) => isObj(v) && LANE_STATUSES(v.status) && (v.turn === undefined || isTurn(v.turn)),
  "guard.kill": (v) => isObj(v) && listOf(v.killed, (k) => isObj(k) && isNum(k.pid) && isStr(k.comm) && isNum(k.rssKb) && optStr(k.lane)),
  "wait.check": (v) => isObj(v) && isBool(v.met) && optStr(v.error),
  "job.run": (v) => isObj(v) && isNum(v.exitCode) && isBool(v.timedOut) && isStr(v.output) && isStr(v.err),
  "tool.job": (v) => isObj(v) && isStr(v.command),
  "tool.answer": (v) => v === undefined || isObj(v),
  "tool.cancel": (v) => v === undefined || isObj(v),
  "omo.config.set": isOmoConfig,
  "runner.upgrade": (v) => isObj(v) && isNum(v.received) && isBool(v.installed),
};

/** A RunnerUnavailable from call.ts (or rebuilt by the CLI relay): matched by shape, not class identity. */
const asUnavailable = (e: unknown): { readonly label: string; readonly why: string; readonly message: string } | undefined =>
  e instanceof Error && (e as { code?: unknown }).code === "RUNNER_UNAVAILABLE" && isStr((e as { label?: unknown }).label) && isStr((e as { why?: unknown }).why)
    ? (e as Error & { label: string; why: string }) : undefined;

/** Any error of a runner call as a LaneOpsError: an outdated runner is RUNNER_OUTDATED, a missing or silent one RUNNER_UNAVAILABLE. */
const toOpsError = (e: unknown, label: string): LaneOpsError => {
  if (e instanceof LaneOpsError) return e;
  const down = asUnavailable(e);
  if (down) {
    const prefix = `RUNNER_UNAVAILABLE runner=${down.label} `;
    const detail = down.message.startsWith(prefix) ? down.message.slice(prefix.length) : down.message;
    return new LaneOpsError(down.why === "outdated" ? "RUNNER_OUTDATED" : "RUNNER_UNAVAILABLE", down.label, detail);
  }
  return new LaneOpsError("LANE_OP_FAILED", label, e instanceof Error ? e.message : String(e));
};


export const laneOps = (call: RunnerCall, deps: { readonly now: () => number; readonly log?: (line: string) => void }): LaneOps => {
  const log = deps.log ?? (() => {});
  const sendLoggedAt = new Map<string, number>();

  const query = async <T extends QueryType>(label: string, type: T, body: Omit<QueryBodies[T], "qid">): Promise<QueryResults[T]> => {
    let value: unknown;
    try {
      value = await call.query(label, type, body);
    } catch (e) {
      throw toOpsError(e, label);
    }
    if (!QUERY_GUARDS[type](value as JsonValue)) throw new LaneOpsError("LANE_OP_FAILED", label, `malformed q.result ${type}`);
    return value as QueryResults[T];
  };

  /** A durable command that must verify: failed is LANE_OP_FAILED, ambiguous LANE_OP_AMBIGUOUS, both with the runner's detail. */
  const effect = async <T extends DurableCommandType>(
    label: string, type: T, body: Omit<SupervisorCommandBodies[T], "cmdId">, cmdId?: string,
  ): Promise<CommandResults[T]> => {
    let r;
    try {
      if (type === "lane.attach") checkLaneFilesBody((body as { key?: string }).key!, body);
      if (type === "lane.start" || type === "lane.recover") {
        cmdId ??= `${type === "lane.start" ? "lane-start" : "recover"}:${(body as { key?: string }).key}:${deps.now()}`;
        checkLaneFilesBody((body as { key?: string }).key!, { ...body, cmdId });
      }
      r = await call.call(label, type, body, cmdId ? { cmdId } : undefined);
    } catch (e) {
      throw toOpsError(e, label);
    }
    if (r.state === "failed") throw new LaneOpsError("LANE_OP_FAILED", label, `${type} ${r.detail}`);
    if (r.state === "ambiguous") throw new LaneOpsError("LANE_OP_AMBIGUOUS", label, `${type} ${r.detail}`);
    if (!RESULT_GUARDS[type](r.result)) {
      // A verified lane.start still says its agent was started (an older runner settles a start interrupted by its own
      // restart without a result): ambiguous, so the launch keeps the lane reserved for the runner's answer.
      if (type === "lane.start") throw new LaneOpsError("LANE_OP_AMBIGUOUS", label, `malformed cmd.result ${type} (${r.detail})`);
      throw new LaneOpsError("LANE_OP_FAILED", label, `malformed cmd.result ${type}`);
    }
    return (r.result ?? {}) as CommandResults[T];
  };

  const sendFailed = (key: string, label: string, detail: string, onFailed?: (detail: string) => void): Delivery => {
    onFailed?.(detail);
    const now = deps.now();
    const last = sendLoggedAt.get(key);
    if (last === undefined || now - last >= SEND_LOG_EVERY_MS) {
      sendLoggedAt.set(key, now);
      log(`LANE_SEND_FAILED ${key} runner=${label} ${detail}`);
    }
    return "failed";
  };

  const connected = async (label: string): Promise<boolean> => {
    try { return await call.connected(label); } catch { return false; }
  };

  const panes = async (machine?: string): Promise<Pane[]> => [...(await query(machineRunner(machine), "q.panes", {})).panes];

  return {
    files: async (lane) => (await query(runnerOf(lane), "q.lane.files", { key: lane.key })).files,
    dag: async (lane) => {
      try {
        return (await query(runnerOf(lane), "q.lane.dag", { key: lane.key })).dag;
      } catch (e) {
        if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") return undefined;
        throw e;
      }
    },
    sessions: async (lane) => {
      try {
        return (await query(runnerOf(lane), "q.lane.sessions", { key: lane.key })).sessions;
      } catch (e) {
        if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") return [];
        throw e;
      }
    },
    outputs: async (lane) => {
      const answer = await query(runnerOf(lane), "q.lane.outputs", { key: lane.key });
      if (!("list" in answer)) throw new LaneOpsError("LANE_OP_FAILED", runnerOf(lane), "malformed q.result q.lane.outputs");
      return answer.list;
    },
    output: async (lane, path) => {
      const answer = await query(runnerOf(lane), "q.lane.outputs", { key: lane.key, path });
      if (!("file" in answer) || answer.file.path !== path || hash(Buffer.from(answer.file.base64, "base64")) !== answer.file.sha256) {
        throw new LaneOpsError("LANE_OP_FAILED", runnerOf(lane), "malformed q.result q.lane.outputs");
      }
      return answer.file;
    },
    conversation: async (lane, after, before, outputOnDemand, forkSource, session, all) => {
      const label = runnerOf(lane);
      let supported: boolean;
      try { supported = (await call.laneConversationSupported?.(label)) ?? false; } catch { supported = false; }
      if (!supported) {
        const why = await connected(label) ? "the runner does not announce lane-conversation-v1" : "the runner is not connected";
        throw new LaneOpsError("RUNNER_CONVERSATION_UNSUPPORTED", label, why);
      }
      let older: boolean;
      try { older = (await call.laneConversationOlderSupported?.(label)) ?? false; } catch { older = false; }
      if (before !== undefined && !older) {
        throw new LaneOpsError("RUNNER_CONVERSATION_UNSUPPORTED", label, "the runner does not announce lane-conversation-older-v1");
      }
      let stream = false;
      if (after !== undefined && before === undefined) {
        try { stream = (await call.laneConversationStreamSupported?.(label)) ?? false; } catch { stream = false; }
      }
      const pages = {
        sessionId: true, ...(older ? { olderPages: true } : {}), ...(outputOnDemand ? { outputOnDemand: true } : {}), ...(session === undefined ? {} : { session }),
        ...(all === undefined ? {} : { allSessions: true, ...(all.visit === undefined ? {} : { visit: all.visit }) }),
      };
      try {
        return await query(label, "q.lane.conversation", before !== undefined
          ? {
            key: lane.key, before, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true,
            ...pages,
          }
          : stream
            ? {
              key: lane.key, after, toolStatus: true, toolTitle: true, toolProgress: true, entryTime: true,
              thinkingTime: true, thinkingText: true, sessionStatus: true, liveThought: true, ...pages,
            }
            : {
              key: lane.key, toolTitle: true, entryTime: true, thinkingTime: true, thinkingText: true, ...pages,
              ...(forkSource ? { forkSource: true } : {}),
            });
      } catch (e) {
        // The connection changed between the check and the send (call.ts refuses the query as outdated then).
        if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") throw new LaneOpsError("RUNNER_CONVERSATION_UNSUPPORTED", label, e.detail);
        throw e;
      }
    },
    toolOutput: async (lane, entry, line, session) => {
      const label = runnerOf(lane);
      let supported: boolean;
      try { supported = (await call.laneToolOutputSupported?.(label)) ?? false; } catch { supported = false; }
      if (!supported) {
        const why = await connected(label) ? "the runner does not announce lane-tool-output-v1" : "the runner is not connected";
        throw new LaneOpsError("RUNNER_TOOL_OUTPUT_UNSUPPORTED", label, why);
      }
      try {
        return await query(label, "q.lane.tool-output", {
          key: lane.key, entry, ...(line === undefined ? {} : { line }), ...(session === undefined ? {} : { session }),
        });
      } catch (e) {
        // The connection changed between the check and the send (call.ts refuses the query as outdated then).
        if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") throw new LaneOpsError("RUNNER_TOOL_OUTPUT_UNSUPPORTED", label, e.detail);
        throw e;
      }
    },
    dir: async (lane, path) => {
      const label = runnerOf(lane);
      let supported: boolean;
      try { supported = (await call.laneDirSupported?.(label)) ?? false; } catch { supported = false; }
      if (!supported) {
        throw new LaneOpsError("RUNNER_DIR_UNSUPPORTED", label, await connected(label) ? "the runner does not announce lane-dir-v1" : "the runner is not connected");
      }
      try {
        return await query(label, "q.lane.dir", { key: lane.key, path });
      } catch (e) {
        // The connection changed between the check and the send (call.ts refuses the query as outdated then).
        if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") throw new LaneOpsError("RUNNER_DIR_UNSUPPORTED", label, e.detail);
        throw e;
      }
    },
    commands: async (lane) => {
      const label = runnerOf(lane);
      let supported: boolean;
      try { supported = (await call.laneCommandsSupported?.(label)) ?? false; } catch { supported = false; }
      if (!supported) {
        throw new LaneOpsError("RUNNER_COMMANDS_UNSUPPORTED", label, await connected(label) ? "the runner does not announce lane-commands-v1" : "the runner is not connected");
      }
      try {
        return (await query(label, "q.lane.commands", { key: lane.key })).commands;
      } catch (e) {
        // The connection changed between the check and the send (call.ts refuses the query as outdated then).
        if (e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED") throw new LaneOpsError("RUNNER_COMMANDS_UNSUPPORTED", label, e.detail);
        throw e;
      }
    },
    commandRun: async (lane, messageId) => (await query(runnerOf(lane), "q.lane.command-run", { key: lane.key, messageId })).run,
    panes,
    screen: async (ref, lines) => {
      const label = machineRunner(ref.machine);
      if (!ref.pane) throw new LaneOpsError("LANE_OP_FAILED", label, "screen: no pane");
      const body = lines === undefined ? { pane: ref.pane, lines: 0, source: "visible" as const } : { pane: ref.pane, lines, source: "recent" as const };
      return (await query(label, "q.screen", body)).text;
    },
    styledScreen: async (ref, lines) => {
      const label = machineRunner(ref.machine);
      if (!ref.pane) throw new LaneOpsError("LANE_OP_FAILED", label, "screen: no pane");
      try {
        return await query(label, "q.screen", { pane: ref.pane, lines, source: "styled" });
      } catch (e) {
        if (!(e instanceof LaneOpsError && e.code === "RUNNER_OUTDATED")) throw e;
        const { text, toolQuestion } = await query(label, "q.screen", { pane: ref.pane, lines, source: "recent" });
        return toolQuestion ? { text, toolQuestion } : { text };
      }
    },
    processInfo: async (ref) => {
      const label = machineRunner(ref.machine);
      if (!ref.pane) return { code: 1, out: "", err: "process-info: no pane" };
      const r = await query(label, "q.process", { pane: ref.pane });
      if (r.info === undefined) return { code: 1, out: "", err: r.error ?? "no process info" };
      return { code: 0, out: JSON.stringify({ result: { process_info: r.info } }), err: "" };
    },
    status: async (ref) => {
      try {
        return { status: (await panes(ref.machine)).find((p) => p.pane_id === ref.pane)?.agent_status };
      } catch (e) {
        return { error: errText(e) };
      }
    },
    exists: async (machine, paths) => {
      const r = await query(machineRunner(machine), "q.stat", { paths: [...paths] });
      if (r.exists.length !== paths.length) throw new LaneOpsError("LANE_OP_FAILED", machineRunner(machine), "malformed q.result q.stat");
      return [...r.exists];
    },
    inspect: async (lane, want) => {
      // D10: a remote lane's Done signals run on the lead host (the local runner) in doneCwd.
      const doneOnLead = want.done !== undefined && lane.machine !== undefined;
      const label = doneOnLead ? LOCAL_RUNNER : runnerOf(lane);
      const cwd = doneOnLead ? want.doneCwd : (want.cwd ?? (lane.machine ? lane.remoteCwd : lane.cwd));
      return query(label, "q.lane.inspect", {
        key: lane.key,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(want.process !== undefined ? { process: want.process } : {}),
        ...(want.git !== undefined ? { git: want.git } : {}),
        ...(want.roots ? { roots: [...want.roots] } : {}),
        ...(want.branches ? { branches: [...want.branches] } : {}),
        ...(want.done !== undefined ? { done: want.done } : {}),
        ...(want.doneCwd !== undefined ? { doneCwd: want.doneCwd } : {}),
        ...(want.session !== undefined ? { session: want.session } : {}),
        ...(want.sessionsDir !== undefined ? { sessionsDir: want.sessionsDir } : {}),
      });
    },
    observeMachine: (machine, opts = {}) => query(machineRunner(machine), "q.machine.observe", opts.tools ? { tools: true } : {}),
    toolJobState: (machine, job) => query(machine, "q.tool.job", { job }),
    omoConfig: (machine) => query(machine, "q.omo.config", {}),
    webTerminal: (lane, expectedPane) => query(runnerOf(lane), "q.lane.web-terminal", {
      key: lane.key, ...(expectedPane !== undefined ? { expectedPane } : {}),
    }),
    toolJob: (machine, body) => effect(machine, "tool.job", body),
    runnerUpgrade: (machine, body) => effect(machine, "runner.upgrade", body),
    toolAnswer: async (machine, job, value) => { await effect(machine, "tool.answer", { job, value }); },
    toolCancel: async (machine, job) => { await effect(machine, "tool.cancel", { job }); },
    omoConfigSet: (machine, body) => effect(machine, "omo.config.set", body),

    send: async (lane, text, opts = {}) => {
      const label = runnerOf(lane);
      try {
        const r = await call.call(label, "lane.send", {
          key: lane.key, text, verify: opts.inputCheck ?? true,
          ...(opts.mode ? { mode: opts.mode } : {}),
          ...(opts.refuseWhileAsking !== undefined ? { refuseWhileAsking: opts.refuseWhileAsking } : {}),
          ...(opts.owner ? { owner: true } : {}),
          ...(opts.command ? { command: true } : {}),
          ...(opts.answer ? {
            answer: {
              questions: [...opts.answer.questions],
              answers: Object.entries(opts.answer.answers).map(([id, { selected }]) => ({ id, selected: [...selected] })),
              ...(opts.answer.cancelled ? { cancelled: true } : {}),
            },
          } : {}),
        }, opts.cmdId ? { cmdId: opts.cmdId } : undefined);
        if (r.state === "failed") return sendFailed(lane.key, label, r.detail, opts.onFailed);
        // The runner cannot tell whether the text was typed: like a send whose read-back did not confirm it.
        if (r.state === "ambiguous") return "unconfirmed";
        if (!RESULT_GUARDS["lane.send"](r.result)) return sendFailed(lane.key, label, "malformed cmd.result lane.send", opts.onFailed);
        const sentResult = r.result as CommandResults["lane.send"];
        if (sentResult.delivery === "failed") return sendFailed(lane.key, label, sentResult.refusal ?? "not delivered", opts.onFailed);
        if (sentResult.answeredOnScreen === true) opts.onAnsweredOnScreen?.();
        if (sentResult.command) opts.onCommand?.(sentResult.command);
        return sentResult.delivery;
      } catch (e) {
        const why = asUnavailable(e)?.why;
        if (why === "timeout" || why === "lost") {
          opts.onPending?.();
          return "unconfirmed";
        }
        return sendFailed(lane.key, label, toOpsError(e, label).message, opts.onFailed);
      }
    },
    answer: async (lane, answer) => {
      const label = runnerOf(lane);
      let supported: boolean;
      try { supported = (await call.lanePromptAnswerSupported?.(label)) ?? false; } catch { supported = false; }
      if (!supported) {
        if (!(await connected(label))) throw new LaneOpsError("RUNNER_UNAVAILABLE", label, "the runner is not connected");
        throw new LaneOpsError("RUNNER_OUTDATED", label, "the runner does not announce lane-prompt-answer-v1");
      }
      return effect(label, "lane.answer", {
        key: lane.key, ...(answer.question !== undefined ? { question: answer.question } : {}),
        ...("option" in answer ? { option: answer.option } : { text: answer.text }), ...(answer.owner ? { owner: true } : {}),
      });
    },
    pause: (lane, step, owner) => effect(runnerOf(lane), "lane.pause", { key: lane.key, ...(step ? { step } : {}), ...(owner ? { owner } : {}) }),
    resume: (lane, owner) => effect(runnerOf(lane), "lane.resume", { key: lane.key, ...(owner ? { owner } : {}) }),
    start: (input) => effect(machineRunner(input.machine), "lane.start", {
      key: input.key, briefText: input.briefText, done: input.done, thread: input.thread, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      agentProfile: agentProfileOf(input), mode: input.mode, model: input.model, sandbox: input.sandbox,
      expectedLaneGen: 0,
      // A web-manual start types no keywords and resumes no session (the runner refuses either with the mark).
      ...(input.webManual ? { webManual: true } : { keywords: input.keywords, ...(input.session !== undefined ? { session: input.session } : {}) }),
      ...(input.files !== undefined ? { files: input.files } : {}),
      ...(input.heavySlots !== undefined ? { heavySlots: input.heavySlots } : {}),
      ...(input.heavyMaxLoad !== undefined ? { heavyMaxLoad: input.heavyMaxLoad } : {}),
      ...(input.grants?.length ? { grants: input.grants } : {}),
      ...(input.conversation ? { conversation: input.conversation } : {}),
    }, input.cmdId),
    adopt: (input) => effect(machineRunner(input.machine), "lane.adopt", {
      key: input.key, pane: input.pane, mode: input.mode, model: input.model, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    }),
    recover: (lane, opts = {}) => effect(runnerOf(lane), "lane.recover", {
      key: lane.key, ...(opts.session !== undefined ? { session: opts.session } : {}),
      ...(opts.briefText !== undefined ? { briefText: opts.briefText } : {}), ...(opts.files !== undefined ? { files: opts.files } : {}),
      ...(opts.conversation ? { conversation: opts.conversation } : {}),
    }, opts.cmdId),
    // Worktree checks are the supervisor's (q.lane.inspect before the close, D10), never the runner's.
    close: (lane, opts = {}) => effect(runnerOf(lane), "lane.close", { key: lane.key, worktreeChecks: false, ...(opts.keepOutput ? { keepOutput: true } : {}) }, opts.cmdId),
    worktreeJob: (lane) => remoteRunner(call, runnerOf(lane), { opKey: `worktree-install:${lane.key}`, name: "worktree-install" }),
    git: async (lane, op, opts = {}) => {
      const label = runnerOf(lane);
      let r;
      try {
        r = await call.call(label, "lane.git", { key: lane.key, ...op }, opts.cmdId ? { cmdId: opts.cmdId } : undefined);
      } catch (e) {
        throw toOpsError(e, label);
      }
      if (r.state === "failed") return { code: 1, out: "", err: r.detail };
      if (r.state === "ambiguous") return { code: 2, out: "", err: `ambiguous: ${r.detail}` };
      if (!RESULT_GUARDS["lane.git"](r.result)) throw new LaneOpsError("LANE_OP_FAILED", label, "malformed cmd.result lane.git");
      const ran = r.result as CommandResults["lane.git"];
      return { code: ran.code, out: ran.out, err: ran.err };
    },
    notify: async (lane, notice) => {
      const label = runnerOf(lane);
      try {
        const r = await call.call(label, "lane.notify", {
          key: lane.key, status: notice.status,
          ...(notice.objection ? { objection: { at: notice.objection.at, reasons: [...notice.objection.reasons] } } : {}),
          ...(notice.claim ? { claim: { at: notice.claim.at, evidence: notice.claim.evidence } } : {}),
        });
        if (r.state !== "verified") log(`LANE_NOTIFY_FAILED ${lane.key} runner=${label} ${r.state}: ${r.detail}`);
      } catch (e) {
        log(`LANE_NOTIFY_FAILED ${lane.key} runner=${label} ${toOpsError(e, label).message}`);
      }
    },
    attach: (lane, tree, opts = {}) => effect(runnerOf(lane), "lane.attach", { key: lane.key, tree, ...(opts.owner ? { owner: true } : {}) }),
    kill: async (machine, keys) => [...(await effect(machineRunner(machine), "guard.kill", { keys: [...keys] })).killed],
    observe: async (lane) => (await effect(runnerOf(lane), "lane.observe", { key: lane.key })).status,
    turn: async (lane) => (await effect(runnerOf(lane), "lane.observe", { key: lane.key })).turn,
    connected: (machine) => connected(machineRunner(machine)),
    laneAnswerSupported: async (machine) => {
      try { return (await call.laneAnswerSupported?.(machineRunner(machine))) ?? false; } catch { return false; }
    },
    sessionForkSupported: async (machine) => {
      try { return (await call.laneSessionForkSupported?.(machineRunner(machine))) ?? false; } catch { return false; }
    },
  };
};
