/**
 * The runner protocol's schema DSL and the per-type body schemas: one fixed table per kind of frame (runner events,
 * supervisor commands, runner control frames, supervisor control frames and the `q.*` queries), and the body types
 * derived from them. protocol-codec.ts validates and encodes frames against these tables; protocol.ts re-exports both.
 */

import type { JsonValue } from "./protocol.ts";

export type RunnerEventBodies = { readonly [T in keyof typeof EVENT_SCHEMAS]: StaticShape<(typeof EVENT_SCHEMAS)[T]> };

export type SupervisorCommandBodies = { readonly [T in keyof typeof COMMAND_SCHEMAS]: StaticShape<(typeof COMMAND_SCHEMAS)[T]> };

export type RunnerControlBodies = { readonly [T in keyof typeof RUNNER_CONTROL_SCHEMAS]: StaticShape<(typeof RUNNER_CONTROL_SCHEMAS)[T]> };

export type SupervisorControlBodies = { readonly [T in keyof typeof SUPERVISOR_CONTROL_SCHEMAS]: StaticShape<(typeof SUPERVISOR_CONTROL_SCHEMAS)[T]> };

/**
 * Read-only queries (since proto 3), supervisor to runner as control frames: no `seq`/`cmdSeq`, never queued, never
 * journaled or recorded, dropped when the link is down. Each is answered by one `q.result` with the same `qid`.
 */
export type QueryBodies = { readonly [T in keyof typeof QUERY_SCHEMAS]: StaticShape<(typeof QUERY_SCHEMAS)[T]> };
export type QueryType = keyof QueryBodies;

export type RunnerEventType = keyof RunnerEventBodies;
export type SupervisorCommandType = keyof SupervisorCommandBodies;
export type RunnerControlType = keyof RunnerControlBodies;
export type SupervisorControlType = keyof SupervisorControlBodies;

export type Spec =
  | "string" | "int" | "number" | "bool" | "string[]" | "int[]"
  /** A non-negative integer, or -1 for a reading that failed. */
  | "count"
  /** Any JSON value (null, boolean, number, string, array, object); nested content is not walked. */
  | "json"
  | { readonly enum: readonly string[] }
  | { readonly object: Shape }
  | { readonly list: Shape };
type Field = { readonly spec: Spec; readonly optional?: true };
export type Shape = Readonly<Record<string, Field>>;

/** The TypeScript value accepted by a runtime field spec. */
type Static<S extends Spec> =
  S extends "string" ? string :
  S extends "int" | "number" | "count" ? number :
  S extends "bool" ? boolean :
  S extends "string[]" ? readonly string[] :
  S extends "int[]" ? readonly number[] :
  S extends "json" ? JsonValue :
  S extends { readonly enum: readonly (infer V)[] } ? V :
  S extends { readonly object: infer O extends Shape } ? StaticShape<O> :
  S extends { readonly list: infer O extends Shape } ? readonly StaticShape<O>[] : never;

type ShapeFields<S extends Shape> =
  { readonly [K in keyof S as S[K] extends { readonly optional: true } ? never : K]: Static<S[K]["spec"]> } &
  { readonly [K in keyof S as S[K] extends { readonly optional: true } ? K : never]?: Static<S[K]["spec"]> };
type StaticShape<S extends Shape> = { readonly [K in keyof ShapeFields<S>]: ShapeFields<S>[K] };

const req = <const S extends Spec>(spec: S): { readonly spec: S } => ({ spec });
const opt = <const S extends Spec>(spec: S): { readonly spec: S; readonly optional: true } => ({ spec, optional: true });
/** Every command body carries the supervisor's operation key `cmdId`. */
const cmd = <const S extends Shape>(shape: S) => ({ cmdId: req("string"), ...shape });
const laneKey = { key: req("string") } satisfies Shape;

const BODY_REF = { sha256: req("string"), bytes: req("int"), truncated: req("bool") } satisfies Shape;
const MODEL_STOP = {
  cause: req({ enum: ["login", "limit", "other", "none"] }), provider: opt("string"), accounts: opt("string[]"),
} satisfies Shape;
const INVENTORY = { key: req("string"), pane: req("string"), tab: req("string"), session: opt("string") } satisfies Shape;
const WORKSPACE = { repo: req("string"), path: req("string") } satisfies Shape;
// Lane file transfer (since proto 5). Structure only: limits, digests, base64, names and ordering are checked by the
// producing/consuming endpoint, so a semantically bad snapshot is a refusal there, not an undecodable frame.
const LANE_FILE = { path: req("string"), bytes: req("int"), sha256: req("string"), base64: req("string") } satisfies Shape;
const LANE_FILE_TREE = { directories: req("string[]"), files: req({ list: LANE_FILE }) } satisfies Shape;
const LANE_FILE_RUN = { id: req("string"), requiredReport: req("bool") } satisfies Shape;
const LANE_FILE_REFERENCE = { start: req("int"), end: req("int"), target: req("string") } satisfies Shape;
const LANE_BRIEF_FILES = {
  run: req({ object: LANE_FILE_RUN }), tree: req({ object: LANE_FILE_TREE }), references: req({ list: LANE_FILE_REFERENCE }),
} satisfies Shape;
const LANE_OUTPUT_FILES = {
  run: req({ object: LANE_FILE_RUN }), revision: req("int"), sha256: req("string"), tree: req({ object: LANE_FILE_TREE }),
} satisfies Shape;

export const EVENT_SCHEMAS = {
  /** `fileRun` (since proto 5): the file run the started pane belongs to; absent from older runners and journals. */
  "lane.started": { key: req("string"), pane: req("string"), tab: req("string"), session: req("string"), fileRun: opt({ object: LANE_FILE_RUN }) },
  /**
   * `pane` (since proto 2) is the lane's pane id as the runner sees it; a proto 1 runner never sends it. `reason`
   * (since proto 3) says why a lane is `dead`.
   */
  "lane.state": {
    key: req("string"), status: req({ enum: ["working", "idle", "dead", "missing"] }), pane: opt("string"),
    reason: opt({ enum: ["pane-missing", "agent-gone"] }),
  },
  "lane.report": {
    key: req("string"), kind: req({ enum: ["progress", "question", "blocked", "milestone", "done", "reply"] }), text: req("string"),
    evidence: opt("string"), bodyRef: opt({ object: BODY_REF }),
    /**
     * Since proto 15, only on `reply` (required) and on a `blocked` that hands a question back (`--to`): the owner
     * message the lane answers and the question's token from its steering message.
     */
    replyTo: opt("string"), token: opt("string"),
    /** Since proto 5, only on `done`: the complete DORI_LANE_OUT snapshot captured with this report. */
    files: opt({ object: LANE_OUTPUT_FILES }),
  },
  "lane.asking": { key: req("string"), text: req("string") },
  /**
   * No runner sends `reportHash` any more (a pane is never read for a report); kept so an older runner's frame still
   * validates. `questionClosed`, only to a supervisor whose `hello.ok` said `questionClosed`: the question texts of a
   * question tool call the lane reported that closed in omo (dismissed, or answered there). `questionTimedOut`, only to
   * a supervisor whose `hello.ok` said `questionTimedOut`: the same for a call omo closed because nobody answered in
   * time; any other supervisor gets its texts as `questionClosed`. `omoSession`, only to a supervisor whose `hello.ok`
   * said `laneSession`: the omo session id the runner newly saw the lane's agent run. `modelStop`, only to a supervisor
   * whose `hello.ok` said `modelStop`: the failed model call the lane's session stopped on (runner/model-stop.ts), or
   * `none` once its calls work again.
   */
  "lane.progress": {
    key: req("string"), reportHash: opt("string"), text: opt("string"), askingCleared: opt("bool"), questionClosed: opt("string[]"),
    questionTimedOut: opt("string[]"), omoSession: opt("string"), modelStop: opt({ object: MODEL_STOP }),
  },
  /** The lane confirmed the supervisor's lane message `id` (`dori report ack <id>`, since proto 3). */
  "lane.ack": { key: req("string"), id: req("string") },
  /**
   * The runner reloaded its policy after runner-config.json (or, on the local runner, config.json) changed: `reloaded`
   * (applied; `detail` names what changed), `invalid` (the last good policy is kept; `detail` says why) or `restart`
   * (`detail` names settings that apply only after the runner restarts).
   */
  "runner.config": { state: req({ enum: ["reloaded", "invalid", "restart"] }), detail: req("string") },
  "wait.result": { waitId: req("string"), outcome: req({ enum: ["WAIT_DONE", "WAIT_TIMEOUT", "WAIT_FAILED"] }), detail: req("string") },
  "job.result": { opKey: req("string"), state: req({ enum: ["verified", "failed"] }), exitCode: req("int"), output: req("string") },
  /** The level with its reasons, plus the readings the supervisor's HOST_GUARD lines quote (-1 when unreadable). */
  "guard.sample": {
    level: req({ enum: ["ok", "alert", "critical"] }), reasons: req("string[]"), sampledAt: req("int"),
    load1: opt("number"), memFreePct: opt("number"), diskFreeGb: opt("number"), swapFreeGb: opt("number"), swapTotalGb: opt("number"), os: opt("string"),
    /** Since proto 3: the host's pane count (hc terminals; -1 when the list could not be read), and per-lane memory. */
    panes: opt("count"),
    lanes: opt({ list: { key: req("string"), rssKb: req("int"), top: req({ list: { comm: req("string"), rssKb: req("int"), count: req("int") } }) } }),
  },
  "guard.alert": { reasons: req("string[]") },
  /** `rssKb[i]` and `cmds[i]` describe `killed[i]`, so the supervisor reports a runner's kills as it reports its own. */
  "guard.critical": { killed: req("int[]"), paused: req("string[]"), reasons: opt("string[]"), rssKb: opt("int[]"), cmds: opt("string[]") },
  "heavy.state": { slots: req("int"), used: req("int"), holders: req("string[]") },
  /** `result` (since proto 3) is the effect's structured result (`CommandResults[type]`), absent on a refusal or failure. */
  "cmd.result": {
    cmdId: req("string"), cmdSeq: req("int"), state: req({ enum: ["verified", "failed", "ambiguous"] }), detail: req("string"), result: opt("json"),
  },
} satisfies Readonly<Record<string, Shape>>;

export const COMMAND_SCHEMAS = {
  /**
   * Since proto 3, all optional: `keywords` (the opening keywords; absent: the runner's default), `session` (resume
   * that agent session), `heavySlots`/`heavyMaxLoad` (exported to the lane as DORI_HEAVY_SLOTS / DORI_HEAVY_MAX_LOAD).
   * The lane opens in a new hc terminal.
   */
  "lane.start": cmd({
    /** `cwd` absent (a `--machine` launch without `--cwd`): the runner fills `<runnerDir>/lanes/<key>`, created by the start. */
    key: req("string"), briefText: req("string"), done: req("string"), thread: req("string"), cwd: opt("string"),
    agentProfile: req("string"), mode: req("string"), model: req("string"), sandbox: req("bool"), expectedLaneGen: req("int"),
    keywords: opt("string"), session: opt("string"), heavySlots: opt("int"), heavyMaxLoad: opt("number"),
    /** Since proto 5: the input snapshot and its file run (optional only so historical bodies decode). */
    files: opt({ object: LANE_BRIEF_FILES }),
    /**
     * Names of the runner's runner-config `grants` this lane gets (sandboxed starts only). Sent only when non-empty, so
     * no proto bump: a runner without it refuses such a start `RUNNER_CMD_REJECTED unknown-field`.
     */
    grants: opt("string[]"),
    /**
     * Since proto 13, sent only as `true`: the owner started the lane from the web app. It opens with no goal, prompt
     * or session and its agent waits idle for the owner; the runner keeps the mark and steers it never.
     */
    webManual: opt("bool"),
    /**
     * Sent only as `c`, and only to a runner whose live hello announced LANE_ANSWER_FEATURE: a conversation lane. The
     * runner writes `<runnerDir>/lane-skill.md` from its bundle and names it in the footer (runner/lane-files.ts).
     */
    conversation: opt({ enum: ["c"] }),
  }),
  /** Since proto 3: take the existing pane `pane` as lane `key`; issues a token file. */
  "lane.adopt": cmd({ key: req("string"), pane: req("string"), cwd: opt("string"), mode: req("string"), model: req("string") }),
  "lane.stop": cmd(laneKey),
  /** `step` (since proto 3) defaults to `both`. */
  "lane.pause": cmd({ key: req("string"), step: opt({ enum: ["goal", "stop", "both"] }), owner: opt("bool") }),
  "lane.resume": cmd({ key: req("string"), owner: opt("bool") }),
  /**
   * `session` (since proto 3): resume that agent session when relaunching. `briefText` and `files` (since proto 5) are a
   * fresh lead brief and input snapshot: both present or both absent.
   */
  "lane.recover": cmd({
    key: req("string"), session: opt("string"), briefText: opt("string"), files: opt({ object: LANE_BRIEF_FILES }),
    /** As for `lane.start`, with `briefText` only. */
    conversation: opt({ enum: ["c"] }),
  }),
  /**
   * Since proto 7: add `tree` to the running lane's input directory, in place, under a fresh `a<NNNN>` group. `owner`
   * only to a runner that announced LANE_OWNER_INPUT_FEATURE: the owner attached it in the lane's conversation.
   */
  "lane.attach": cmd({ key: req("string"), tree: req({ object: LANE_FILE_TREE }), owner: opt("bool") }),
  /**
   * `mode` and `refuseWhileAsking` since proto 3. The runner keys its `omo thread send` by `cmdId` less a trailing
   * `:<attempt>` (runner/omo-send.ts `sendMessageId`), so every attempt of one lane message reaches the omo session once.
   * `rpcOnly` (proto 16, for the removed freshness nudge) still parses so an older supervisor's frame is accepted; it is
   * ignored.
   * `answer` only to a runner that announced LANE_QUESTION_RESPONSE_FEATURE: the owner's answer to the lane's open
   * question tool call, its `questions` the call's question texts in order and `answers` the labels chosen per question
   * id (`q1`, ...; a list, since a field spec has no record). When the lane's open call asks exactly those questions,
   * the runner closes it in omo with `answers` and `text` as the comment; otherwise, or when omo refuses or cannot be
   * reached, it first keys the labels into the lane's on-screen question when the screen shows that same question
   * (`answeredOnScreen` in the result, `text` not sent), and else sends `text` as without `answer`. `cancelled` only
   * to a runner that announced LANE_QUESTION_DISMISS_FEATURE: the owner closed the question unanswered, so the runner
   * dismisses the call, then sends `text` as without `answer`.
   * `owner` only to a runner that announced LANE_OWNER_INPUT_FEATURE: the owner wrote `text` in the lane's
   * conversation, so a web-manual lane takes it.
   * `command` only to a runner that announced LANE_COMMANDS_FEATURE: when `text` names a command of the lane's omo, it
   * runs as that command (`command` in the result); any other text is sent as without the field.
   */
  "lane.send": cmd({
    key: req("string"), text: req("string"), verify: req("bool"), mode: opt({ enum: ["verified", "guarded"] }), refuseWhileAsking: opt("bool"),
    rpcOnly: opt("bool"), owner: opt("bool"), command: opt("bool"),
    answer: opt({ object: {
      questions: req("string[]"), answers: req({ list: { id: req("string"), selected: req("string[]") } }), cancelled: opt("bool"),
    } }),
  }),
  /**
   * Only to a runner whose live hello announced LANE_PROMPT_ANSWER_FEATURE: answer the prompt lane `key`'s screen shows
   * with exactly one of `option` (0-based) or `text` (its own answer). `question` is the prompt's key (ask-user.ts
   * `questionKey`); the runner reads the screen again and presses nothing unless the prompt there has that key. Absent
   * (the lead's `dori lane answer` without `--question`): whatever prompt shows now. `owner` as for `lane.send`.
   */
  "lane.answer": cmd({ key: req("string"), question: opt("string"), option: opt("int"), text: opt("string"), owner: opt("bool") }),
  /** Since proto 3: the lane's status as the supervisor holds it, answered to the lane's `dori lane status`. */
  "lane.notify": cmd({
    key: req("string"), status: req("string"),
    objection: opt({ object: { at: req("string"), reasons: req("string[]") } }), claim: opt({ object: { at: req("string"), evidence: req("string") } }),
  }),
  /**
   * Since proto 3: one git cleanup step for a lane, run in `root` on the runner's host. `sha` (branch deletes only):
   * delete only while the branch is at that commit (`update-ref -d <ref> <sha>` / `push --force-with-lease=<ref>:<sha>`).
   * `leftover-remove` (no git): deletes `path`, a directory git lists no worktree at, only while omo's files are all it holds.
   */
  "lane.git": cmd({
    key: req("string"), op: req({ enum: ["worktree-remove", "branch-delete", "remote-branch-delete", "fetch-branch", "worktree-add", "leftover-remove", "worktree-prune"] }), root: req("string"),
    path: opt("string"), branch: opt("string"), remote: opt("string"), sha: opt("string"), ref: opt("string"),
  }),
  /** `keepOutput` (to a runner that announced LANE_KEEP_OUTPUT_FEATURE): leave the lane's output directory in place. */
  "lane.close": cmd({ key: req("string"), worktreeChecks: req("bool"), keepOutput: opt("bool") }),
  "lane.observe": cmd(laneKey),
  "wait.check": cmd({ waitId: req("string"), signal: req("string"), cwd: req("string") }),
  "job.run": cmd({
    opKey: req("string"), name: req("string"), command: req("string[]"), cwd: req("string"), timeoutSec: req("int"), heavy: req("bool"),
  }),
  "guard.kill": cmd({ keys: req("string[]") }),
  /**
   * Installs or updates hc or omo (`install`), or signs omo provider `provider` in the way `auth` names (`login`, tool
   * `omo`; its account `account` again, when named, or one more account with `add`) or removes `account` of it
   * (`account-remove`), on the runner's host (Settings > Agent), as job `job`; its state and log are read with
   * `q.tool.job`. A runner reports it can with `q.machine.observe` `toolJobs` (and `accounts` for sign-in, each with
   * `signedIn` for `account` and `canAdd` for `add`), so no proto bump: an older runner refuses it
   * `RUNNER_CMD_REJECTED unknown-type`.
   */
  "tool.job": cmd({
    job: req("string"), tool: req({ enum: ["hc", "omo"] }), kind: req({ enum: ["install", "login", "account-remove"] }), provider: opt("string"),
    auth: opt({ enum: ["oauth", "api_key"] }), account: opt("string"), add: opt("bool"),
  }),
  /**
   * Passes the owner's answer (a pasted code or address, a choice, an API key) to the question sign-in `job` waits on;
   * never logged or kept.
   */
  "tool.answer": cmd({ job: req("string"), value: req("string") }),
  /** Stops the runner's running tool job `job`. */
  "tool.cancel": cmd({ job: req("string") }),
  /**
   * Sets omo category `category`'s model in the runner host's ~/.omo/omo.jsonc to `model` (`provider/model`, "" unsets
   * the category's models) with `reasoning` ("" for none), changing only that span (omo-config.ts setCategoryModel),
   * for Settings > Agent. A runner reports it can with `q.machine.observe` `omoConfig`, so no proto bump: an older runner
   * refuses it `RUNNER_CMD_REJECTED unknown-type`.
   */
  "omo.config.set": cmd({ category: req("string"), model: req("string"), reasoning: req("string") }),
  /**
   * One part of a new runner bundle, sent over the link to a worker the supervisor reaches no other way (one added by
   * a pasted command or over the relay): `data` is the base64 of the `total`-byte bundle's bytes from `offset`. The
   * last part is checked against `sha256` and replaces the runner's bundle, then the runner exits so its service
   * starts the new one. No proto bump: an older runner refuses it `RUNNER_CMD_REJECTED unknown-type`.
   */
  "runner.upgrade": cmd({ sha256: req("string"), offset: req("int"), total: req("int"), data: req("string") }),
  "runner.rotate": cmd({}),
} satisfies Readonly<Record<string, Shape>>;

const SEALED = { n: req("string"), c: req("string") } satisfies Shape;

export const RUNNER_CONTROL_SCHEMAS = {
  "lane.activity": { key: req("string"), doing: req("string"), text: opt("string"), step: opt("string"), at: req("int") },
  /** `nonce` (32 random bytes) and `dh` (an ephemeral X25519 public key) open the signed handshake (base64 each). */
  hello: {
    proto: req("int"), gen: req("int"), label: req("string"), hostId: req("string"), cmdAck: req("int"),
    version: opt("string"), inventory: opt({ list: INVENTORY }), nonce: opt("string"), dh: opt("string"),
    /** The repos this runner declares it owns: those discovered under its reposRoot plus runner-config `workspaces` overrides (paths checked on its host). */
    workspaces: opt({ list: WORKSPACE }),
    /** Git checkouts found under its allowedRoots whose origin names a repo it does not declare (information only). */
    detected: opt({ list: WORKSPACE }),
    /** The runner's effective lane worktree root (absolute): runner-config `worktreeRoot`, else `<reposRoot>/worktrees`. */
    worktreeRoot: opt("string"),
    /** Whether the runner's host can drive a browser with BrowserSkill (policy.ts effectiveBrowser); absent from an older runner. */
    browser: opt("bool"),
    /** What this runner build can do beyond its proto, e.g. `lane-answer-v1` (`RUNNER_FEATURES`); absent from an older runner. */
    features: opt("string[]"),
  },
  /**
   * First frame of an enrollment connection. `proof` is HMAC-SHA256 keyed with the enrollment code over the label,
   * hostId and public key, so the code itself never crosses the network.
   */
  enroll: { label: req("string"), hostId: req("string"), runnerPubKey: req("string"), proof: req("string") },
  /** The runner's Ed25519 signature over the handshake transcript. */
  "auth.proof": { sig: req("string") },
  /** Answer to `runner.rotate`: the new public key, and a signature with the new key binding it to this session. */
  "runner.rotated": { cmdId: req("string"), runnerPubKey: req("string"), sig: req("string") },
  /**
   * `outbox` lets `dori status` show the runner's backlog without reading its files; `cmdAck` (since proto 11) its command
   * cursor between hellos.
   */
  heartbeat: { outbox: opt({ object: { unacked: req("int"), oldestAgeMs: req("int") } }), cmdAck: opt("int") },
  "cmd.status.result": {
    cmdId: req("string"), state: req({ enum: ["intent", "running", "verified", "failed", "ambiguous", "unknown"] }), detail: opt("string"),
  },
  /** The answer to the `q.*` query `qid` (since proto 3): `result` is `QueryResults[type]` when `ok`. */
  "q.result": { qid: req("string"), ok: req("bool"), detail: req("string"), result: opt("json") },
  /**
   * Since proto 6: ask the supervisor for all secrets when `names` is empty, or just `names`, for lane `key`. `rid` is 32 random hex chars; `repo` is the
   * lane's owner/repo as the runner read it from the lane worktree.
   */
  "secret.get": { rid: req("string"), key: req("string"), names: req("string[]"), repo: opt("string") },
  /** Since proto 6: have the supervisor host run the configured secret command `op` for lane `key`. */
  "secret.run": { rid: req("string"), key: req("string"), op: req("string"), repo: opt("string") },
  /** Since proto 9: ask for the lanes of this runner the registry records as closed (the cleanup sweep's closedNodeModules). */
  "lanes.closed": { rid: req("string") },
  /** Since proto 10: a read-only Toodo read (`op` get or search) for lane `key`, answered sealed. */
  "toodo.read": { rid: req("string"), key: req("string"), op: req("string"), id: opt("int"), query: opt("string"), offset: opt("int") },
} satisfies Readonly<Record<string, Shape>>;

const SECRET_ANSWER = {
  rid: req("string"), ok: req("bool"), code: opt("string"), detail: opt("string"), sealed: opt({ object: SEALED }),
} satisfies Shape;

const query = <const S extends Shape>(shape: S) => ({ qid: req("string"), ...shape });

const QUERY_SCHEMAS = {
  /** The pane list (hc terminals) of the runner's host. */
  "q.panes": query({}),
  /**
   * A pane's screen: the visible screen, or its last `lines` lines of scrollback and screen (`recent`), or since proto 12
   * those lines with their colors too (`styled`), read as a watch-only viewer that never types into or resizes the pane.
   */
  "q.screen": query({ pane: req("string"), lines: req("int"), source: req({ enum: ["visible", "recent", "styled"] }) }),
  /** A pane's shell and foreground processes. */
  "q.process": query({ pane: req("string") }),
  /** Whether each path exists on the runner's host. */
  "q.stat": query({ paths: req("string[]") }),
  /** A lane's status, pane, cwd and on request its process-info, git facts, Done checks and agent session. */
  "q.lane.inspect": query({
    key: req("string"), cwd: opt("string"), process: opt("bool"), git: opt("bool"), roots: opt("string[]"), branches: opt("string[]"),
    done: opt("string"), doneCwd: opt("string"), session: opt("bool"), sessionsDir: opt("string"),
  }),
  /** The host's guard sample and pane list; with `tools`, hc's and omo's versions too. */
  "q.machine.observe": query({ tools: opt("bool") }),
  /** Since proto 5: the runner's current DORI_LANE_OUT snapshot of lane `key`. */
  "q.lane.files": query({ key: req("string") }),
  /** With LANE_OUTPUTS_FEATURE: the files of lane `key`'s output folder, open or closed, or file `path` of them. */
  "q.lane.outputs": query({ key: req("string"), path: opt("string") }),
  /** Since proto 14: lane `key`'s workflow runs, as its DAG bridge last wrote them (lane-dag.ts). */
  "q.lane.dag": query({ key: req("string") }),
  /** With LANE_CONVERSATION_FEATURE: lane `key`'s omo session conversation, read and sanitized on the runner's host. */
  "q.lane.conversation": query({ key: req("string"), after: opt("int"), toolStatus: opt("bool"), toolTitle: opt("bool"),
    toolProgress: opt("bool"), entryTime: opt("bool"), thinkingTime: opt("bool"), sessionStatus: opt("bool"),
    liveThought: opt("bool"), thinkingText: opt("bool"), before: opt("int"), olderPages: opt("bool"),
    outputOnDemand: opt("bool"), forkSource: opt("bool"), session: opt("string"), sessionId: opt("bool"),
    allSessions: opt("bool"), visit: opt("int") }),
  /** With LANE_SESSIONS_FEATURE: the omo sessions lane `key`'s agent had open, as its bridge listed them. */
  "q.lane.sessions": query({ key: req("string") }),
  /** With LANE_TOOL_OUTPUT_FEATURE: the output of the call of entry `entry`, whose message starts at `line`. */
  "q.lane.tool-output": query({ key: req("string"), entry: req("string"), line: opt("int"), session: opt("string") }),
  /** With LANE_DIR_FEATURE: folder `path` ("" for itself) of lane `key`'s working folder, on the runner's host. */
  "q.lane.dir": query({ key: req("string"), path: req("string") }),
  /** With LANE_COMMANDS_FEATURE: the commands the omo of lane `key` offers, as its bridge lists them. */
  "q.lane.commands": query({ key: req("string") }),
  /** How the command ended that `lane.send` ran for lane message `messageId` (runner/omo-send.ts `sendMessageId`). */
  "q.lane.command-run": query({ key: req("string"), messageId: req("string") }),
  /** The state and log so far of the runner's tool job `job` (`tool.job`). */
  "q.tool.job": query({ job: req("string") }),
  /**
   * omo's per-category models in the runner host's ~/.omo/omo.jsonc and the models omo there can run (`omo.config.set`
   * changes one). Reported with `q.machine.observe` `omoConfig`, so no proto bump: an older runner refuses it.
   */
  "q.omo.config": query({}),
  /** Since proto 13: lane `key`'s generation and live hc terminal, attested only for a web-manual lane (`WebTerminalAttestation`). */
  "q.lane.web-terminal": query({ key: req("string"), expectedPane: opt("string") }),
} satisfies Readonly<Record<string, Shape>>;

export const SUPERVISOR_CONTROL_SCHEMAS = {
  /**
   * `eventAck` tells the runner where to resume its outbox replay.
   * `questionClosed` goes only to a runner announcing LANE_QUESTION_CLOSED_FEATURE: the supervisor takes
   * `lane.progress` `questionClosed`. `questionTimedOut` goes only to a runner announcing
   * LANE_QUESTION_TIMEOUT_FEATURE: the supervisor takes `lane.progress` `questionTimedOut`. `laneSession` goes only to
   * a runner announcing LANE_SESSION_FEATURE: the supervisor takes `lane.progress` `omoSession`. `modelStop` goes only
   * to a runner announcing LANE_MODEL_STOP_FEATURE: the supervisor takes `lane.progress` `modelStop`. `toodoContext`
   * goes only to a runner announcing TOODO_CONTEXT_FEATURE: the supervisor takes the `context` and `document` ops and
   * the `offset` of `toodo.read`.
   */
  "hello.ok": {
    proto: req("int"), epoch: req("int"), eventAck: req("int"), trackAsking: opt("bool"), trackActivity: opt("bool"),
    questionClosed: opt("bool"), laneSession: opt("bool"), questionTimedOut: opt("bool"), toodoContext: opt("bool"),
    modelStop: opt("bool"),
  },
  "hello.reject": {
    code: req({ enum: ["RUNNER_PROTO_MISMATCH", "RUNNER_CONFLICT", "RUNNER_REVOKED", "RUNNER_AUTH_FAILED", "RUNNER_ENROLL_REFUSED"] }),
    detail: req("string"),
  },
  ack: { eventAck: req("int") },
  "cmd.status": { cmdId: req("string") },
  /** The supervisor's nonce, ephemeral X25519 key, transcript signature and the fingerprint of the runner key it holds. */
  "hello.challenge": { nonce: req("string"), dh: req("string"), sig: req("string"), keyFp: req("string") },
  /** Enrollment accepted: the supervisor's public key, and an HMAC keyed with the code that proves the reply's origin. */
  "enroll.ok": { supervisorPubKey: req("string"), proof: req("string") },
  /** The new runner key from `runner.rotated` is stored; the runner may drop its old key. */
  "rotate.ok": { cmdId: req("string") },
  /**
   * Since proto 6: the answer to `secret.get` `rid`. On `ok`, `sealed` opens (direction s2r) to the granted values; on a
   * refusal `code` is a RUNNER_SECRET_* code and `detail` names names and lanes only, never a value.
   */
  "secret.value": SECRET_ANSWER,
  /** Since proto 6: the answer to `secret.run` `rid`, shaped like `secret.value`; the sealed result carries exit code and capped output. */
  "secret.run.result": SECRET_ANSWER,
  /** Since proto 10: the answer to `toodo.read` `rid`, shaped like `secret.value`; the sealed result is `{text, truncated}`. */
  "toodo.read.result": SECRET_ANSWER,
  /** Since proto 9: the answer to `lanes.closed` `rid`; `lanes` on `ok`, the reason in `detail` otherwise. Nothing sealed (no secret). */
  "lanes.closed.result": {
    rid: req("string"), ok: req("bool"), detail: opt("string"),
    lanes: opt({ list: { key: req("string"), closedAt: req("int"), worktrees: req("string[]") } }),
  },
  ...QUERY_SCHEMAS,
} satisfies Readonly<Record<string, Shape>>;

/** Whether `key` names an entry of the schema `table`. */
export const has = <T extends object>(table: T, key: string): key is Extract<keyof T, string> => Object.hasOwn(table, key);

/** The supervisor command and control type names, in a stable order (documentation and tests). */
export const SUPERVISOR_COMMAND_TYPES = Object.keys(COMMAND_SCHEMAS) as SupervisorCommandType[];
export const RUNNER_CONTROL_TYPES = Object.keys(RUNNER_CONTROL_SCHEMAS) as RunnerControlType[];
export const SUPERVISOR_CONTROL_TYPES = Object.keys(SUPERVISOR_CONTROL_SCHEMAS) as SupervisorControlType[];
/** The read-only queries, a subset of `SUPERVISOR_CONTROL_TYPES`. */
export const QUERY_TYPES = Object.keys(QUERY_SCHEMAS) as QueryType[];
export const isQueryType = (type: string): type is QueryType => has(QUERY_SCHEMAS, type);
