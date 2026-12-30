/**
 * The runner wire protocol: one JSON object per line in either direction, the same over a unix socket and over the
 * network. A frame is an envelope `{v, runner, gen, epoch, seq | cmdSeq, type, body, mac?}`:
 *
 * - runner -> supervisor events carry `seq` (per runner, durable, never reset by a new `gen`) and go through the outbox;
 * - supervisor -> runner commands carry `cmdSeq` (per runner, issued by the supervisor) and a `cmdId` in the body;
 * - control frames (hello, heartbeat, acks, command status, the `q.*` queries and their `q.result`, and since proto 6
 *   the secret frames `secret.get`/`secret.run` and `secret.value`/`secret.run.result`, and since proto 10
 *   `toodo.read`/`toodo.read.result`)
 *   carry neither and are never queued or journaled. A secret value travels only inside an AEAD `sealed` box (auth.ts),
 *   never in clear: supervisor to runner in an answer.
 *
 * Every frame is validated against a fixed per-type schema: an unknown type, a missing field, a field of the wrong
 * shape or a field the schema does not name is rejected with a `ProtocolError` naming the rule. `mac` is accepted as
 * an optional string here; auth.ts computes and checks it, and the hub and client require it on every frame after the
 * handshake (`enroll`, `hello`, `hello.challenge`, `auth.proof`, `enroll.ok` and a reject sent before the handshake
 * are the only frames without one).
 */

import type { GuardThresholds } from "../config.ts";
import type { HostSample } from "../host-guard.ts";
import type { LaneSessionVisit } from "../lane-sessions.ts";
import type { OmoConfigView } from "../omo-config.ts";
import type { Pane } from "../panes.ts";
import type { ProviderAccount, SignIn } from "../provider-login.ts";
import type { Check } from "../signals.ts";
import type { SupervisorLaneDag } from "../../../../../../src/lib/supervisor-status.ts";
import type { LaneCommand, LaneCommandRun, LaneConversation, LaneDir, LaneToolOutput } from "../../../../../../src/lib/lane-conversation.ts";

export * from "./protocol-schemas.ts";
export * from "./protocol-codec.ts";


/**
 * The protocol version this code speaks. A runner speaks exactly this; a supervisor also accepts `PROTO - 1`. Proto 6
 * adds the secret control frames, proto 7 the `lane.attach` command, proto 9 `lanes.closed`, proto 10 `toodo.read`,
 * proto 11 the heartbeat's `cmdAck`, proto 12 the `styled` source of `q.screen`, proto 13 the web-manual lane
 * (`lane.start` `webManual`, `q.lane.web-terminal`), proto 14 the `q.lane.dag` query, proto 15 the `reply` report kind
 * and `lane.report` `replyTo`/`token`, proto 16 `lane.send` `rpcOnly` (no longer sent or read), so the supervisor must be upgraded before its runners.
 */
export const PROTO = 16;
/** The lowest protocol version a supervisor admits (`checkProto`): every admitted connection speaks at least this. */
export const MIN_PROTO = PROTO - 1;
/** The first protocol version with `lanes.closed` / `lanes.closed.result` (the cleanup sweep's closed lanes). */
export const CLOSED_LANES_PROTO = 9;
/** The first protocol version with `toodo.read` / `toodo.read.result` (a lane's read-only Toodo view, toodo-lane-read.ts). */
export const TOODO_READ_PROTO = 10;
/** The first protocol version whose `q.screen` takes the `styled` source (the screen with its colors, runtime/hc.ts). */
export const STYLED_SCREEN_PROTO = 12;
/** The first protocol version with `lane.start` `webManual` and the `q.lane.web-terminal` query; an older runner gets neither. */
export const WEB_MANUAL_PROTO = 13;
/** The first protocol version with the `q.lane.dag` query; an older runner would drop it unanswered. */
export const LANE_DAG_PROTO = 14;
/** The first protocol version whose lane CLI and `lane.report` take the `reply` kind; an older runner refuses it. */
export const LANE_REPLY_PROTO = 15;
/**
 * The hello feature of a runner whose lanes can answer the owner in their task threads (`reply`, `blocked --to`). The
 * proto alone does not say it: a build of proto 15 without this feature never gets a conversation lane.
 */
export const LANE_ANSWER_FEATURE = "lane-answer-v1";
/**
 * The hello feature of a runner that answers `q.lane.conversation` (a lane's omo session, read only,
 * runner/omo-read.ts). A feature rather than a proto bump, so runners of MIN_PROTO stay admitted; the supervisor sends
 * the query only to a live connection that announced it.
 */
export const LANE_CONVERSATION_FEATURE = "lane-conversation-v1";
/** A runner that accepts `after` and can watch the lane's session for changes. */
export const LANE_CONVERSATION_STREAM_FEATURE = "lane-conversation-stream-v1";
/**
 * A runner that accepts `toolStatus` and then marks a tool entry `failed` when its live watch saw the call end in an
 * error; a supervisor that does not ask never gets the field, which an older one refuses.
 */
export const LANE_CONVERSATION_TOOL_STATUS_FEATURE = "lane-conversation-tool-status-v1";
/**
 * A runner that accepts `toolTitle` and then gives a tool entry its call's one-line `title` (runner/omo-read.ts);
 * a supervisor that does not ask never gets the field, which an older one refuses.
 */
export const LANE_CONVERSATION_TOOL_TITLE_FEATURE = "lane-conversation-tool-title-v1";
/**
 * A runner that accepts `toolProgress` and then gives a tool entry still waiting for its result the output its call has
 * written so far (`progress`, runner/omo-watch.ts); a supervisor that does not ask never gets the field, which an older
 * one refuses.
 */
export const LANE_CONVERSATION_TOOL_PROGRESS_FEATURE = "lane-conversation-tool-progress-v1";
/**
 * A runner that accepts `entryTime` and then gives each entry it placed in the session's file the time the file recorded
 * its message (`at`, runner/omo-read.ts); a supervisor that does not ask never gets the field, which an older one
 * refuses.
 */
export const LANE_CONVERSATION_ENTRY_TIME_FEATURE = "lane-conversation-entry-time-v1";
/**
 * A runner that accepts `thinkingTime` and then gives each assistant message that thought a `thinking` entry with how
 * long (runner/omo-read.ts), and a live watched read how long the assistant has been thinking now (`thinking`,
 * runner/omo-watch.ts). A supervisor that does not ask never gets either, which an older one refuses.
 */
export const LANE_CONVERSATION_THINKING_TIME_FEATURE = "lane-conversation-thinking-time-v1";
/**
 * A runner that accepts `sessionStatus` and then gives a live watched read the omo session's status line (`status`:
 * its cwd, model, context usage, cost, monitors, background work, and goal), read with a read-only `get_state` from the
 * session's control endpoint (runner/omo-watch.ts). A supervisor that does not ask never gets it, which an older one
 * refuses.
 */
export const LANE_CONVERSATION_STATUS_FEATURE = "lane-conversation-status-v1";
/**
 * A runner that accepts `liveThought` and then gives a live watched read that also asked for `thinkingTime` how long
 * the message being written thought (`liveThought`, runner/omo-watch.ts) once the assistant no longer thinks, until the
 * read holds that message. A supervisor that does not ask never gets it, which an older one refuses.
 */
export const LANE_CONVERSATION_LIVE_THOUGHT_FEATURE = "lane-conversation-live-thought-v1";
/**
 * A runner that accepts `thinkingText` and then gives a read that also asked for `thinkingTime` what the assistant
 * thought: the `text` of each `thinking` entry whose model gave one (runner/omo-read.ts), and in a live watched read
 * what the message being worked on has thought so far (`thinkingText`, runner/omo-watch.ts). A supervisor that does not
 * ask never gets either, which an older one refuses.
 */
export const LANE_CONVERSATION_THINKING_TEXT_FEATURE = "lane-conversation-thinking-text-v1";
/**
 * A runner that accepts `olderPages` and then gives a window the byte offset in the session's JSONL file where its
 * oldest message starts while older entries exist there (`older`, runner/omo-read.ts), and accepts `before` and then
 * answers the page of entries before that offset from the file; it also answers a session too long for omo's live
 * read from the file. A supervisor that does not ask never gets `older`, which an older one refuses, and sends
 * `before` only to a connection that announced it, as an older runner would answer the newest window instead.
 */
export const LANE_CONVERSATION_OLDER_FEATURE = "lane-conversation-older-v1";
/**
 * A runner that accepts `outputOnDemand` and then leaves what finished tool calls put out out of the entries, saying
 * how each ended instead (`result`, `failed`, `line`) and giving the to-do list apart (`todos`), and that answers
 * `q.lane.tool-output`, the output of one call (runner/omo-tool-output.ts). A supervisor asks for the first and sends
 * the second only to a connection that announced it, as an older runner refuses both.
 */
export const LANE_TOOL_OUTPUT_FEATURE = "lane-tool-output-v1";
/**
 * A runner that accepts `forkSource` and then says of a closed lane's conversation whether a new lane can fork its
 * session here, and how much context it holds (`fork`, runner/queries.ts). A supervisor that does not ask never gets
 * the field, which an older one refuses.
 */
export const LANE_CONVERSATION_FORK_FEATURE = "lane-conversation-fork-v1";
/**
 * A runner that answers `q.lane.sessions`, which sessions a lane had open and since when (lane-sessions.ts), and that
 * accepts `session` and then answers a closed lane's conversation from that one of them. A supervisor sends either only
 * to a connection that announced it, as an older runner refuses both.
 */
export const LANE_SESSIONS_FEATURE = "lane-sessions-v1";
/**
 * A runner that accepts `sessionId` and then names the session a conversation was read from (`session`), which
 * changes when the lane's terminal switches sessions. A supervisor that does not ask never gets it, which an older one
 * refuses.
 */
export const LANE_CONVERSATION_SESSION_FEATURE = "lane-conversation-session-v1";
/**
 * A runner that accepts `allSessions` and then leads a conversation's older pages on through every session the lane had
 * open (`visit`, `olderVisit`), that takes `visit` with `before` for such a page, and that reads the output of a call
 * of one of those sessions (`session` of `q.lane.tool-output`). A supervisor sends them only to a connection that
 * announced it, as an older runner refuses them.
 */
export const LANE_CONVERSATION_ALL_SESSIONS_FEATURE = "lane-conversation-all-sessions-v1";
/** The runner clears published questions when the supervisor opts in through `hello.ok`. */
export const LANE_ASKING_FEATURE = "lane-asking-v1";
/** Only a supervisor answering with `trackActivity` receives live, unjournaled lane activity. */
export const LANE_ACTIVITY_FEATURE = "lane-activity-v1";
/**
 * The hello feature of a runner that takes `lane.answer`: it answers the question or approval prompt a lane's screen
 * shows with the prompt's keys. A feature rather than a proto bump; the supervisor sends the command only to a live
 * connection that announced it, since an older runner refuses it `RUNNER_CMD_REJECTED unknown-type`.
 */
export const LANE_PROMPT_ANSWER_FEATURE = "lane-prompt-answer-v1";
/**
 * The hello feature of a runner that answers `q.lane.dir` (one folder of a lane's working folder, listed on its host
 * for the composer's `@` mention). A feature rather than a proto bump; the supervisor sends the query only to a live
 * connection that announced it, since an older runner refuses it.
 */
export const LANE_DIR_FEATURE = "lane-dir-v1";
/**
 * The hello feature of a runner that answers `q.lane.commands` (the commands the lane's omo offers, for the composer's
 * `/` menu) and whose `lane.send` takes `command`: a text that names one of them runs as it. A feature rather than a
 * proto bump; the supervisor sends the query and the field only to a live connection that announced it (runner/call.ts
 * drops the field otherwise), since an older runner refuses both.
 */
export const LANE_COMMANDS_FEATURE = "lane-commands-v1";
/**
 * The hello feature of a runner whose `lane.send` takes `answer`: it answers the lane's open question tool call in omo
 * with it, and steers the text only when omo refuses or cannot be reached. A feature rather than a proto bump; the
 * supervisor sends `answer` only to a live connection that announced it (runner/call.ts drops it otherwise), since an
 * older runner refuses a body with an unknown field.
 */
export const LANE_QUESTION_RESPONSE_FEATURE = "lane-question-response-v1";
/**
 * The hello feature of a runner whose `lane.send` `answer` may be a dismissal (`cancelled`): it dismisses the lane's
 * open question call in omo, as Esc does, and steers the text only when omo refuses or cannot be reached. The
 * supervisor sends such an answer only to a live connection that announced it (runner/call.ts drops it otherwise).
 */
export const LANE_QUESTION_DISMISS_FEATURE = "lane-question-dismiss-v1";
/**
 * The hello feature of a runner that reports a lane's question tool call closing in omo (a `lane.progress`
 * `questionClosed`). A supervisor that takes it answers `hello.ok` with `questionClosed`, and only then does the
 * runner send the field: an older supervisor refuses a body with an unknown field.
 */
export const LANE_QUESTION_CLOSED_FEATURE = "lane-question-closed-v1";
/**
 * The hello feature of a runner that reports a lane's question tool call that timed out in omo apart from one closed
 * any other way (a `lane.progress` `questionTimedOut` instead of `questionClosed`). A supervisor that takes it answers
 * `hello.ok` with `questionTimedOut`; to any other the runner sends such a call as `questionClosed`.
 */
export const LANE_QUESTION_TIMEOUT_FEATURE = "lane-question-timeout-v1";
/**
 * The hello feature of a runner that reports the omo session it saw a lane's agent run (a `lane.progress`
 * `omoSession`). A supervisor that takes it answers `hello.ok` with `laneSession`, and only then does the runner send
 * the field: an older supervisor refuses a body with an unknown field.
 */
export const LANE_SESSION_FEATURE = "lane-session-v1";
/**
 * The hello feature of a runner that reports the failed model call a lane's omo session stopped on (a `lane.progress`
 * `modelStop`). A supervisor that takes it answers `hello.ok` with `modelStop`, and only then does the runner send the
 * field: an older supervisor refuses a body with an unknown field.
 */
export const LANE_MODEL_STOP_FEATURE = "lane-model-stop-v1";
/**
 * The hello feature of a runner that picks how a `lane.start` / `lane.recover` session is resumed by where its omo
 * session file lies: `--session` for one of the lane's cwd, `--fork` (a new session with its messages) for one of
 * another cwd, a fresh start when no file holds it. A supervisor that sees it may send a closed lane's omo session to
 * start a follow-up lane in another directory; an older runner would leave that lane stuck at omo's confirm prompt.
 */
export const LANE_SESSION_FORK_FEATURE = "lane-session-fork-v1";
/**
 * The hello feature of a runner whose `lane.close` takes `keepOutput`: it leaves the lane's output directory in place.
 * The supervisor sends the field only to a live connection that announced it (runner/call.ts drops it otherwise), since
 * an older runner refuses a body with an unknown field.
 */
export const LANE_KEEP_OUTPUT_FEATURE = "lane-keep-output-v1";
/**
 * The hello feature of a runner whose `lane.send` and `lane.answer` take `owner`: the owner's own words or choice from
 * the lane's conversation, which a web-manual lane accepts while it refuses every other input. Its `lane.attach` takes
 * `owner` too, for a file of the owner's (runner/lane-files.ts addInput). The supervisor sends the field only to a live
 * connection that announced it and refuses the input otherwise (runner/call.ts).
 */
export const LANE_OWNER_INPUT_FEATURE = "lane-owner-input-v1";
/**
 * A runner that answers `q.lane.outputs`: the files of a lane's output folder, and one of them at a time, also once the
 * lane closed (runner/lane-files.ts listOutput). A supervisor asks only a connection that announced it, as an older
 * runner refuses the query.
 */
export const LANE_OUTPUTS_FEATURE = "lane-outputs-v1";
/**
 * The hello feature of a runner whose lanes read a task's context and documents (`toodo.read` ops `context` and
 * `document`, with `offset`). A supervisor that takes them answers `hello.ok` with `toodoContext`, and only then does
 * the runner send them: an older supervisor refuses a body with an unknown field and closes the link.
 */
export const TOODO_CONTEXT_FEATURE = "toodo-context-v1";
/** The features this runner build announces in its hello. */
export const RUNNER_FEATURES: readonly string[] = [
  LANE_ANSWER_FEATURE, LANE_CONVERSATION_FEATURE, LANE_CONVERSATION_STREAM_FEATURE, LANE_CONVERSATION_TOOL_STATUS_FEATURE,
  LANE_CONVERSATION_TOOL_TITLE_FEATURE, LANE_CONVERSATION_TOOL_PROGRESS_FEATURE, LANE_CONVERSATION_ENTRY_TIME_FEATURE,
  LANE_CONVERSATION_THINKING_TIME_FEATURE, LANE_CONVERSATION_STATUS_FEATURE, LANE_CONVERSATION_LIVE_THOUGHT_FEATURE,
  LANE_CONVERSATION_THINKING_TEXT_FEATURE, LANE_CONVERSATION_OLDER_FEATURE, LANE_TOOL_OUTPUT_FEATURE,
  LANE_CONVERSATION_FORK_FEATURE, LANE_SESSIONS_FEATURE, LANE_CONVERSATION_SESSION_FEATURE,
  LANE_CONVERSATION_ALL_SESSIONS_FEATURE,
  LANE_ASKING_FEATURE,
  LANE_PROMPT_ANSWER_FEATURE, LANE_DIR_FEATURE, LANE_ACTIVITY_FEATURE,
  LANE_QUESTION_RESPONSE_FEATURE, LANE_QUESTION_DISMISS_FEATURE, LANE_QUESTION_CLOSED_FEATURE,
  LANE_QUESTION_TIMEOUT_FEATURE, LANE_SESSION_FEATURE, LANE_SESSION_FORK_FEATURE,
  LANE_KEEP_OUTPUT_FEATURE, LANE_OWNER_INPUT_FEATURE, LANE_COMMANDS_FEATURE, LANE_OUTPUTS_FEATURE,
  TOODO_CONTEXT_FEATURE, LANE_MODEL_STOP_FEATURE,
];
/** The first protocol version with the secret frames (`secret.get`, `secret.value`, `secret.run`, `secret.run.result`). */
export const SECRET_PROTO = 6;
/** Whether a peer that announced `proto` understands the secret frames; an unknown version does not. */
export const secretsSupported = (proto: number | undefined): boolean => proto !== undefined && proto >= SECRET_PROTO;

// ---------------------------------------------------------------------------------------------------------------
// Body types
// ---------------------------------------------------------------------------------------------------------------

export type LaneStatus = "working" | "idle" | "dead" | "missing";
export type WaitOutcome = "WAIT_DONE" | "WAIT_TIMEOUT" | "WAIT_FAILED";
export type GuardLevel = "ok" | "alert" | "critical";
export type CommandOutcome = "verified" | "failed" | "ambiguous";
/** What a runner knows of a command when asked (`cmd.status`): `unknown` means it holds no record of it. */
export type CommandStatusState = "intent" | "running" | "verified" | "failed" | "ambiguous" | "unknown";

/** A report text the outbox moved out of its row: the wire carries the text itself plus its digest and size. */
export type BodyRef = { readonly sha256: string; readonly bytes: number; readonly truncated: boolean };

/** One lane the runner sees on its host (hello inventory). */
export type InventoryLane = { readonly key: string; readonly pane: string; readonly tab: string; readonly session?: string };

/** One repository checkout on the runner's host (hello `workspaces` and `detected`): `repo` is owner/repo, `path` absolute. */
export type WorkspaceEntry = { readonly repo: string; readonly path: string };

/** Any JSON value; the `json` schema spec accepts one without walking its content. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [k: string]: JsonValue };

/** Why a runner reports a lane `dead` (since proto 3). */
export type LaneDeadReason = "pane-missing" | "agent-gone";
/** One lane's resident memory on the runner's host, with its heaviest commands (`guard.sample.lanes`). */
export type LaneMemoryBody = {
  readonly key: string; readonly rssKb: number;
  readonly top: readonly { readonly comm: string; readonly rssKb: number; readonly count: number }[];
};

/**
 * Lane file transfer limits (since proto 5). Numeric literal types: each endpoint defines its own constant object with
 * `satisfies LaneFileLimits`, so lead and runner agree on the values without sharing a runtime helper.
 */
export type LaneFileLimits = {
  readonly fileBytes: 262144;
  readonly totalBytes: 393216;
  readonly files: 64;
  readonly directories: 128;
  readonly references: 256;
  readonly depth: 16;
  readonly relativePathBytes: 240;
  readonly componentBytes: 120;
  readonly sourcePathBytes: 4096;
  readonly briefBytes: 65536;
  readonly reportTextBytes: 65536;
  readonly evidenceBytes: 16384;
  readonly wireBodyBytes: 786432;
};

/** One regular file of a snapshot: relative `/`-separated path, decoded size, lowercase hex SHA-256, padded base64. */
export type LaneFile = {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly base64: string;
};

/** A complete directory snapshot; directories (including empty ones) and files sorted by raw UTF-8 byte order. */
export type LaneFileTree = {
  readonly directories: readonly string[];
  readonly files: readonly LaneFile[];
};

/** One lead-proposed launch/relaunch: `id` is a lowercase UUID; `requiredReport` says the done report must carry files. */
export type LaneFileRun = {
  readonly id: string;
  readonly requiredReport: boolean;
};

/** One rewritten absolute-path occurrence: UTF-16 offsets into the final `briefText`, and its target in the tree. */
export type LaneFileReference = {
  readonly start: number;
  readonly end: number;
  readonly target: string;
};

/** The input snapshot a `lane.start`/`lane.recover` carries. */
export type LaneBriefFiles = {
  readonly run: LaneFileRun;
  readonly tree: LaneFileTree;
  readonly references: readonly LaneFileReference[];
};

/** Identifies one captured output snapshot: its run, revision (>= 1) and tree digest. */
export type LaneFileReceipt = {
  readonly run: LaneFileRun;
  readonly revision: number;
  readonly sha256: string;
};

/** The output snapshot a done `lane.report` (or `q.lane.files`) carries. */
export type LaneOutputFiles = LaneFileReceipt & {
  readonly tree: LaneFileTree;
};

/** A file of a lane's output folder by its `/`-separated path; `unsafe` for a link or a file not the lane's own. */
export type LaneOutputEntry = { readonly path: string; readonly bytes: number; readonly unsafe?: true };
/** The files of a lane's output folder; `more` when it holds more than are listed. */
export type LaneOutputList = { readonly files: readonly LaneOutputEntry[]; readonly more: boolean };

export type LaneGitOp = "worktree-remove" | "branch-delete" | "remote-branch-delete" | "fetch-branch" | "worktree-add" | "leftover-remove" | "worktree-prune";
export type PauseStep = "goal" | "stop" | "both";
export type SendMode = "verified" | "guarded";

/** A closed lane in `lanes.closed.result`: its key, when it closed (ms since epoch), its cwd and recorded worktrees. */
export type ClosedLaneBody = { readonly key: string; readonly closedAt: number; readonly worktrees: readonly string[] };

/** An AEAD box (auth.ts `SealedBox`): base64 nonce and base64 ciphertext with its tag. */
export type SealedBody = { readonly n: string; readonly c: string };

export type RejectCode = "RUNNER_PROTO_MISMATCH" | "RUNNER_CONFLICT" | "RUNNER_REVOKED" | "RUNNER_AUTH_FAILED" | "RUNNER_ENROLL_REFUSED";

// ---------------------------------------------------------------------------------------------------------------
// Structured results (decoded supervisor-side; the wire carries them as `JsonValue`)
// ---------------------------------------------------------------------------------------------------------------

export type GoalOutcome = "confirmed" | "unconfirmed" | "failed";
/**
 * Whether a lane's agent runs a turn again after `/goal resume` (`lane.resume`): `running` once its pane reads working,
 * `held` when it stayed idle (a held session or human wait the goal command did not release, or no goal to continue),
 * and `waiting` when a web-manual lane's agent is idle with no cut turn to continue: it waits for its owner, as before.
 */
export type ExecutionOutcome = "running" | "held" | "waiting";
/** How a lane's last turn ended, from the labels senpi prints under an aborted turn (runner/observe.ts `turnStop`). */
export type TurnStopCause = "finished" | "aborted" | "system-aborted" | "provider-failed";
/**
 * What holds a stopped lane, from omo's footer and the question prompt: `none` is an active goal, `session-paused` omo's
 * own pause after a stopped run (type to continue), `no-goal` a footer that names no goal.
 */
export type TurnHold = "none" | "goal-paused" | "session-paused" | "goal-stopped" | "goal-blocked" | "goal-complete" | "no-goal" | "question";
/**
 * A lane's last stopped turn as its runner recorded it (`lane.observe`): `gen` the launch generation, `stop` its
 * number within that generation (one per running-to-stopped change the runner saw), `at` when it was recorded.
 * `continuation`: the footer showed a goal continuation countdown or a live watch, so the lane wakes by itself.
 */
export type TurnEvidence = {
  readonly gen: number; readonly stop: number; readonly at: number;
  readonly cause: TurnStopCause; readonly hold: TurnHold; readonly continuation: boolean;
};
/** `detail`: the failure word, or e.g. "no ready agent status (idle)"; the last lines are inside it when unconfirmed. */
export type StartupVerdict = { readonly verdict: "ok" | "error" | "unconfirmed"; readonly detail: string };

/** The `result` of a verified `cmd.result`, per command type. */
export type CommandResults = {
  /**
   * `cwd`: the directory the lane started in (the filled default, or a target pane's own). `model`: the model the agent
   * argv names, which a profile that pins its own `--model` sets instead of the requested one; absent when the argv names
   * none or the runner predates it (optional, so no proto bump).
   */
  readonly "lane.start": { readonly pane: string; readonly tab: string; readonly startup: StartupVerdict; readonly cwd?: string; readonly model?: string };
  readonly "lane.adopt": { readonly pane: string; readonly tab: string; readonly tokenFile: string };
  readonly "lane.stop": { readonly closed: "tab" | "pane" | "none"; readonly gone: boolean };
  readonly "lane.close": { readonly closed: "tab" | "pane" | "none"; readonly gone: boolean };
  readonly "lane.pause": { readonly goal?: GoalOutcome; readonly working?: boolean; readonly stopped?: boolean };
  /** `execution` is read only after a confirmed goal; a runner older than it never sends it. */
  readonly "lane.resume": { readonly goal: GoalOutcome; readonly execution?: ExecutionOutcome };
  /** `model`: as for lane.start, sent only with a relaunch. */
  readonly "lane.recover": { readonly pane: string; readonly tab: string; readonly relaunched: boolean; readonly resumed: boolean; readonly startup?: StartupVerdict; readonly model?: string };
  readonly "lane.send": {
    readonly delivery: "delivered" | "unconfirmed" | "failed" | "sent"; readonly refusal?: string;
    /**
     * The owner's answer was keyed into the lane's on-screen question and the question closed, so the text went
     * nowhere. Optional: older supervisors ignore it.
     */
    readonly answeredOnScreen?: true;
    /** The text ran as a command of the lane's omo, so no message went. Only for a send with `command`. */
    readonly command?: LaneCommandRun;
  };
  /**
   * `answered`: the keys were pressed and the prompt left the screen. `stale`: the screen shows no prompt, or another
   * one than `question` names, so nothing was pressed. `invalid`: the prompt cannot take the answer (an option it does
   * not list or has no key for, a text where it takes none), or the lane is web-manual. `failed`: the keys were
   * refused, or the prompt still shows after them. `detail` says why for every outcome but `answered`.
   */
  readonly "lane.answer": { readonly outcome: "answered" | "stale" | "invalid" | "failed"; readonly detail?: string };
  /** `dir`: the added group's path as the lane sees it. */
  readonly "lane.attach": { readonly dir: string };
  readonly "lane.notify": Record<never, never>;
  /** `out` and `err` are capped at 4 KiB each. */
  readonly "lane.git": { readonly code: number; readonly out: string; readonly err: string };
  /** `turn` (an idle lane's last stopped turn) comes only from a runner that records it. */
  readonly "lane.observe": { readonly status: LaneStatus; readonly turn?: TurnEvidence };
  readonly "guard.kill": { readonly killed: readonly { readonly pid: number; readonly lane?: string; readonly comm: string; readonly rssKb: number }[] };
  /**
   * One check of a wait signal on the runner's host: `met` when it held, `error` when the check itself could not run
   * (it counts as a failed check, as a local one does). A met check also goes out as `wait.result WAIT_DONE`.
   */
  readonly "wait.check": { readonly met: boolean; readonly error?: string };
  /**
   * One run of an argv on the runner's host: `output` is its stdout (trimmed, at most 64 KiB) and `err` its stderr (at
   * most 4 KiB). The same run also goes out as a `job.result` event.
   */
  readonly "job.run": { readonly exitCode: number; readonly timedOut: boolean; readonly output: string; readonly err: string };
  /** A tool job started (or, for a replayed `job`, already running) on the runner's host: the command line it runs. */
  readonly "tool.job": { readonly command: string };
  readonly "tool.answer": Record<never, never>;
  readonly "tool.cancel": Record<never, never>;
  /** The runner host's omo.jsonc categories after the change, with the models omo there can run. */
  readonly "omo.config.set": OmoConfigView;
  /** The bytes of the new bundle the runner holds so far; `installed` once the last part replaced its bundle. */
  readonly "runner.upgrade": { readonly received: number; readonly installed: boolean };
};
/** The commands a supervisor awaits a structured result for. */
export type DurableCommandType = keyof CommandResults;

/** A pane's shell and foreground processes (runtime/hc.ts processInfoOf). */
export type ProcessInfo = {
  readonly shell_pid?: number;
  readonly foreground_process_group_id?: number;
  readonly foreground_processes?: readonly { readonly pid?: number; readonly name?: string; readonly argv?: readonly string[] }[];
};

export type LaneInspection = {
  /** `laneStatus(pane)` as serve.ts computes it. */
  readonly status: LaneStatus;
  /** The record's (or the cwd's) pane row when hc lists it. */
  readonly pane?: Pane;
  readonly process?: ProcessInfo;
  readonly cwd: string;
  readonly cwdExists: boolean;
  readonly git?: {
    readonly toplevel?: string; readonly origin?: string; readonly branch?: string;
    readonly worktrees: readonly {
      readonly path: string; readonly branch?: string; readonly head?: string; readonly dirty?: boolean; readonly ahead?: number;
      readonly exists: boolean; readonly error?: string;
    }[];
    /** For the `branches` asked. */
    readonly branches?: Readonly<Record<string, { readonly local: boolean; readonly remote: boolean }>>;
  };
  /** `fallback`: the checks ran in `doneCwd` because the lane's cwd is gone. */
  readonly done?: { readonly cwd: string; readonly fallback: boolean; readonly checks: readonly Check[] };
  /** session-id.ts `resolvePaneSession` on the runner's host. */
  readonly session?: { readonly id: string; readonly via: string };
};

/** `sample.panes` is filled with the pane count. */
/**
 * `guard`: the guard thresholds this runner's runner-config.json sets (only the keys it sets); absent from a runner that
 * sets none or predates the field. Placement judges the machine at these keys, the supervisor's config.guard for the rest.
 */
export type MachineObservation = {
  readonly os: string; readonly sampledAt: number; readonly sample: HostSample; readonly panes: readonly Pane[];
  readonly guard?: Readonly<Partial<GuardThresholds>>;
  /** The agent profiles the runner's policy can start (runner-config `agents` keys); absent from a runner older than this field. */
  readonly profiles?: readonly string[];
  /** hc's and omo's versions on the host (`null`: not installed), when the query asked for `tools`; absent from an older runner. */
  readonly tools?: { readonly hc: string | null; readonly omo: string | null };
  /**
   * With `tools`: git's and gh's versions, whether gh is signed in (`ghAuth`) and whether git has a GitHub https sign-in
   * (`pushAuth`, absent from an older runner), `null` where unknown; absent from a runner older than the field.
   */
  readonly git?: {
    readonly git: string | null; readonly gh: string | null; readonly ghAuth: boolean | null; readonly pushAuth?: boolean | null;
  };
  /** With `tools`: `true` from a runner that installs and updates hc and omo (`tool.job`); absent from an older one. */
  readonly toolJobs?: true;
  /**
   * With `toolJobs`: `true` from a runner that runs `tool.job` on Windows too (each tool's install.ps1); a Windows
   * runner without it refuses every tool job, so the supervisor offers none there until it is updated.
   */
  readonly windowsToolJobs?: true;
  /**
   * With `tools`, from a runner that signs in any provider omo lists (`tool.job` `login` with `auth`): those providers
   * and their accounts (`null`: omo could not be asked), each listed in `signedIn` by a runner that signs one of them
   * in again or removes it (`tool.job` `account`), with `canAdd` from one that can add another (`tool.job` `add`);
   * absent from an older runner, which signed in Claude and Codex only and reported them as `logins`.
   */
  readonly accounts?: readonly ProviderAccount[] | null;
  /**
   * `true` from a runner that reads and sets omo's per-category models in its host's ~/.omo/omo.jsonc itself
   * (`q.omo.config`, `omo.config.set`), whether or not the query asked for `tools`; absent from an older one.
   */
  readonly omoConfig?: true;
};

/**
 * A tool job as its runner holds it (`q.tool.job`): `log` is its masked output so far, `signIn` the sign-in page and
 * question a running sign-in waits on (`tool.answer` answers it), `version` the tool's once it ended.
 */
export type ToolJobView = {
  readonly state: "running" | "succeeded" | "failed" | "cancelled";
  readonly log: string;
  readonly signIn: SignIn | null;
  readonly exitCode: number | null;
  readonly version: string | null;
};

/** The `result` of an `ok` `q.result`, per query type. */
export type QueryResults = {
  readonly "q.panes": { readonly panes: readonly Pane[] };
  /** `styled` (only for the `styled` source): the same lines with their SGR colors and styles, one row per line. */
  readonly "q.screen": {
    readonly text: string;
    readonly styled?: string;
    /**
     * Set when the pane is one of the runner's own lanes and that lane's omo watch waits on a question tool call: the
     * dialog on screen is that call's, and its answer goes through the owner form rather than the screen.
     */
    readonly toolQuestion?: true;
  };
  readonly "q.process": { readonly info?: ProcessInfo; readonly error?: string };
  readonly "q.stat": { readonly exists: readonly boolean[] };
  readonly "q.lane.inspect": LaneInspection;
  readonly "q.machine.observe": MachineObservation;
  /** `files` is absent for a lane without a file run (a legacy lane). */
  readonly "q.lane.files": { readonly files?: LaneOutputFiles };
  /** With LANE_OUTPUTS_FEATURE only: the files of the lane's output folder (`list`), or the one asked for (`file`). */
  readonly "q.lane.outputs": { readonly list: LaneOutputList } | { readonly file: LaneFile };
  /** Since proto 14 (LANE_DAG_PROTO); `dag` is absent for a lane whose DAG bridge has written no readable file. */
  readonly "q.lane.dag": { readonly dag?: SupervisorLaneDag };
  /** With LANE_CONVERSATION_FEATURE only: the newest window of the lane's omo session, sanitized. */
  readonly "q.lane.conversation": LaneConversation;
  /** With LANE_SESSIONS_FEATURE only: the sessions the lane had open, oldest first; none when its agent kept no list. */
  readonly "q.lane.sessions": { readonly sessions: readonly LaneSessionVisit[] };
  /** With LANE_TOOL_OUTPUT_FEATURE only: what one tool call of the lane's conversation put out. */
  readonly "q.lane.tool-output": LaneToolOutput;
  /** With LANE_DIR_FEATURE only: one folder of the lane's working folder, without hidden or git-ignored entries. */
  readonly "q.lane.dir": LaneDir;
  /** With LANE_COMMANDS_FEATURE only: the commands the lane's omo offers now, in its order. */
  readonly "q.lane.commands": { readonly commands: readonly LaneCommand[] };
  /** What became of a command whose `lane.send` answered `running`, as only a runner that takes this query does. */
  readonly "q.lane.command-run": { readonly run: LaneCommandRun };
  readonly "q.tool.job": ToolJobView;
  /** The runner host's omo.jsonc categories and the models omo there can run (`where` is the file's path there). */
  readonly "q.omo.config": OmoConfigView;
  /** Since proto 13 (WEB_MANUAL_PROTO). */
  readonly "q.lane.web-terminal": WebTerminalAttestation;
};

/**
 * A lane's terminal as its runner verified it now (`q.lane.web-terminal` on lane `key`): `gen` the lane's launch
 * generation, `pane` its hc terminal and `terminalId` that terminal's hc identity. A lane the runner has no record of
 * (with a generation and pane) is refused; a runner before the owner takeover refuses every lane that is not web-manual
 * (`ok: false`), and the query never types into, resizes or attaches to the pane.
 */
export type WebTerminalAttestation = { readonly gen: number; readonly pane: string; readonly terminalId: string };

/** The supervisor journal id of a runner event: `runner:<label>:<seq>`. */
export const journalId = (label: string, seq: number): string => `runner:${label}:${seq}`;

type ProtoCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "RUNNER_PROTO_MISMATCH"; readonly detail: string };

/**
 * Whether a supervisor speaking `supervisorProto` accepts a runner speaking `runnerProto`: it accepts its own version
 * and the one before. A newer runner, or one two or more versions behind, is refused; that runner needs an upgrade,
 * not a restart.
 */
export const checkProto = (runnerProto: number, supervisorProto: number = PROTO): ProtoCheck => {
  if (runnerProto === supervisorProto || runnerProto === supervisorProto - 1) return { ok: true };
  const window = `(accepts ${supervisorProto - 1}..${supervisorProto})`;
  const detail = runnerProto > supervisorProto
    ? `runner proto ${runnerProto} is newer than the supervisor ${window}`
    : `runner proto ${runnerProto} is too old for the supervisor ${window}; run dori runner update`;
  return { ok: false, code: "RUNNER_PROTO_MISMATCH", detail };
};
