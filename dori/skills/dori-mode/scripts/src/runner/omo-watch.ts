import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, sep, win32 } from "node:path";

import type { ChatActivity, ChatActivityDoing } from "../../../../../../src/lib/api.ts";
import type { SupervisorLaneActivity } from "../../../../../../src/lib/supervisor-status.ts";
import {
  LANE_CONVERSATION_FAILED_CALLS_MAX, LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_WAIT_MS,
  LANE_STATUS_NAMES_MAX, LANE_STATUS_TEXT_MAX, type LaneSessionJobs, type LaneSessionStatus,
} from "../../../../../../src/lib/lane-conversation.ts";
import { isRecord } from "../guards.ts";
import { oneLine } from "../line-text.ts";
import { redactSecrets } from "../redact.ts";
import { DECISION_OPTION_DESCRIPTION_MAX, DECISION_OPTION_MAX, DECISION_OPTIONS_MAX, DECISION_QUESTION_MAX, ONE_TIME_HEADER } from "./decision-text.ts";
import { activityStep, laneLineText, toolDoing } from "../lead-activity.ts";
import { itemOf, type LiveMessages, type OmoItem, textOf, titleOf } from "./omo-read.ts";
import { callOutcome, callStanding, mayHaveFailed, type ModelStop } from "./model-stop.ts";
import type { OmoSendResult } from "./omo-send.ts";
import { realTimers, type Timers } from "./call.ts";
import { LineSplitter } from "./protocol.ts";

/**
 * Watching a lane's omo session live for the web app's Conversation tab (`q.lane.conversation` with `after`): the
 * lane's omo TUI serves a control endpoint on this host, authenticated by the secret file beside its socket, and an
 * observer subscribed to its one session gets the session's records as they happen, without attaching to it or
 * changing it. On Windows omo listens on a named pipe derived from the socket's path and secret instead of the
 * socket file (`endpointAddress`), so only the secret file marks an endpoint there.
 * Only a change counter, the text deltas of the message being written, the ids of the tool calls whose result was an
 * error, the output each running call has written so far (its newest LANE_CONVERSATION_OUTPUT_MAX characters), when
 * the assistant started thinking while it thinks now, how long the message it works on thought so far and what, the
 * newest messages that ended and the results of ended calls (`LiveMessages`, cut to what an entry may show), which a
 * read shows without waiting for omo to write them to the session's file, and open questions are kept. A
 * question omo waits on that the watch never saw start, such as one asked before it subscribed, is read once from the
 * session's history (`get_messages`), so a restarted supervisor still offers it. Mirrored records and
 * the secret never leave this module. Raw messages go to omo-read.ts for sanitization; call ids leave the runner
 * only as the `failed` marks and `progress` of the entries they answer.
 * While it is subscribed it also reads the session's status line (`sessionStatusOf`) with a read-only `get_state` on a
 * connection of its own: every STATUS_POLL_MS, and at once after a record that may change it, as the mirrored stream
 * can stop delivering records while the endpoint still answers reads.
 */

/**
 * The records that change what the tab shows at once; text and thinking deltas and tool progress are batched
 * (`TEXT_BATCH_MS`).
 * omo sends pending_input_update when it queues a message sent to the session, after writing it to the session's file,
 * and nothing else may change until a running tool ends.
 */
const changes = ["agent_start", "message_end", "tool_execution_start", "tool_execution_end", "turn_end", "agent_end",
  "pending_input_update"];
/**
 * How long text and thinking deltas and tool progress gather before held readers wake: each wake reads the conversation
 * again, so a message being written or a command's output is re-read about twice a second rather than per update.
 */
const TEXT_BATCH_MS = 500;
/** `entry_appended` tells only how a question asked without waiting settled (`settledTimedOut`), and wakes no one. */
const mirror = ["message_update", "tool_execution_update", "entry_appended", ...changes];
/** The most ended messages kept; omo writes one within moments, so the file holds the older ones. */
const LIVE_MESSAGES_MAX = 64;
/** The most running calls whose progress is kept; past it the oldest updated is dropped. */
const PROGRESS_CALLS_MAX = 32;
/** The most closed question calls kept until a sample takes them; past it the oldest is dropped. */
const CLOSED_CALLS_MAX = 16;
/** How often a subscribed session's status line is read again when no record asked for it sooner. */
const STATUS_POLL_MS = 3_000;
/** How long to wait for the subscribed terminal's messages before leaving the read to the CLI. */
export const OMO_MESSAGES_TIMEOUT_MS = 2_000;
/** How long the terminal may take to answer one delivery frame of `steer`; the other requests wait 1.5 seconds. */
export const OMO_STEER_TIMEOUT_MS = 5_000;
/**
 * The most `admit_external_message` frames one `steer` sends while the session's turns change under it: naming a turn
 * takes two, and the rest cover turns that end in between.
 */
export const OMO_ADMIT_FRAMES_MAX = 6;
/** The records after which the status line is read at once: a reply's usage, or a change of the session's jobs. */
const statusChanges = ["message_end", "turn_end", "agent_end", "session_lifecycle", "session_status"];
/** The background sources omo names terminal monitors and an active goal by (`waitingOn.background[].source`). */
const MONITORS_SOURCE = "terminal-monitors";
const GOAL_SOURCE = "goal-monitor";

/** What the watch reaches outside itself, injected by tests: the agent dir, its files, sockets, timers and clock. */
type OmoWatchDeps = {
  readonly timers?: Timers;
  /** The time in milliseconds a thinking run is measured by; `Date.now` by default. */
  readonly now?: () => number;
  readonly agentDir?: string;
  /** The home directory a status line's cwd is shown under as `~`; the runner user's by default. */
  readonly home?: string;
  readonly list?: (dir: string) => Promise<string[]>;
  readonly read?: (file: string) => Promise<Buffer>;
  readonly connect?: (path: string) => Socket;
  /** The platform whose endpoint naming is used; `process.platform` by default. */
  readonly platform?: NodeJS.Platform;
};

/**
 * `failed`: the ids of the calls seen ending in an error, the newest LANE_CONVERSATION_FAILED_CALLS_MAX. `progress`:
 * the output each running call has written so far by its id, the newest LANE_CONVERSATION_OUTPUT_MAX characters of it.
 * `thinking`: how long the assistant has thought before the message it works on when the reader woke, in milliseconds,
 * only while it thinks; `liveThought` the same once it no longer thinks, until that message ends. `thinkingText`: what
 * it thought in that time, given alongside either, absent while blank.
 */
type Snapshot = {
  readonly version: number; readonly live?: string; readonly failed: ReadonlySet<string>;
  readonly progress: ReadonlyMap<string, string>; readonly thinking?: number; readonly liveThought?: number;
  readonly thinkingText?: string; readonly activity?: ChatActivity; readonly status?: LaneSessionStatus;
};

/**
 * Only the fields a decision can carry leave the observer, never raw arguments: the question, its option labels and
 * the description each option carries (`optionDescriptions`, entry i for option i or null for none; absent when no
 * kept option has one), each masked and clipped.
 */
export type OmoQuestion = {
  readonly question: string;
  readonly options: readonly string[];
  readonly optionDescriptions?: readonly (string | null)[];
  readonly truncated: boolean;
  /** Its header asks for a one-time value (ONE_TIME_HEADER) and it has no options. */
  readonly oneTime?: true;
};

/**
 * A question call that closed in omo: its questions, and `timedOut` only when omo closed it because nobody answered in
 * time, never when it was dismissed, answered, or ended with its agent.
 */
export type ClosedCall = { readonly questions: readonly OmoQuestion[]; readonly timedOut?: true };

/**
 * An answer to an open question call: the labels chosen per question id (`q1`, `q2`, ... in the order of the call's
 * questions) and a comment, which alone completes an answer with no choice.
 */
export type OmoAnswer = {
  readonly answers: Readonly<Record<string, { readonly selected: readonly string[] }>>;
  readonly comment?: string;
};
/** A dismissal of an open question call, as Esc dismisses it in the terminal: omo settles it unanswered. */
export type OmoDismissal = { readonly cancelled: true };
export type OmoResponse = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Mask before clipping so the cut cannot turn a credential into an unrecognizable fragment. */
const questionText = (text: string, max: number): string =>
  oneLine(redactSecrets(text), max).replace(/[\uD800-\uDBFF]$/, "").trimEnd();

const questionsOf = (args: unknown): OmoQuestion[] => {
  if (!isRecord(args) || !Array.isArray(args.questions)) return [];
  const questions: OmoQuestion[] = [];
  for (const item of args.questions) {
    if (!isRecord(item) || typeof item.question !== "string" || !item.question.trim()) continue;
    const header = typeof item.header === "string" ? item.header.trim() : "";
    const options: string[] = [];
    const descriptions: (string | null)[] = [];
    let truncated = false;
    for (const option of Array.isArray(item.options) ? item.options : []) {
      if (!isRecord(option) || typeof option.label !== "string" || !option.label.trim()) continue;
      if (options.length === DECISION_OPTIONS_MAX) { truncated = true; break; }
      options.push(questionText(option.label, DECISION_OPTION_MAX));
      const description = typeof option.description === "string" ? questionText(option.description, DECISION_OPTION_DESCRIPTION_MAX) : "";
      descriptions.push(description || null);
    }
    const oneTime = header === ONE_TIME_HEADER && !options.length;
    const question = questionText(header && !oneTime ? `[${header}] ${item.question}` : item.question, DECISION_QUESTION_MAX);
    questions.push({ question, options, ...(oneTime ? { oneTime } : {}), ...(descriptions.some((d) => d !== null) ? { optionDescriptions: descriptions } : {}), truncated });
  }
  return questions;
};

/** `text` cut to LANE_STATUS_TEXT_MAX characters without splitting a surrogate pair; undefined for no text. */
const statusText = (text: unknown): string | undefined => {
  if (typeof text !== "string" || text.trim() === "") return undefined;
  return text.length <= LANE_STATUS_TEXT_MAX ? text : text.slice(0, LANE_STATUS_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, "");
};
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * The jobs of `sources` (`waitingOn.background` entries) and `children` subagents: their counts summed from omo's
 * `activeCount`s, which omo says to trust over its lists, and the names omo listed (`items[].label`, `childReports[].label`).
 */
const jobsOf = (sources: readonly Record<string, unknown>[], children = 0, reports: readonly unknown[] = []): LaneSessionJobs => {
  const items = [...sources.flatMap((source) => (Array.isArray(source.items) ? source.items : [])), ...reports];
  return {
    count: sources.reduce((sum, source) => sum + (isCount(source.activeCount) ? source.activeCount : 0), children),
    names: items.flatMap((item) => {
      const name = isRecord(item) ? statusText(item.label) : undefined;
      return name === undefined ? [] : [name];
    }).slice(0, LANE_STATUS_NAMES_MAX),
  };
};

/**
 * The status line of a session from its `get_state` answer (`data`): its cwd with `home` as `~`, its model's name and
 * thinking level, its context usage and cost so far, its monitors, its other background work, and whether a goal holds
 * it (lane-conversation.ts LaneSessionStatus). Fields of another shape are left out; nothing else of `data` is kept.
 * omo names no goal while a turn runs (`lifecycle.state` is `running`), so a running read that finds none keeps the
 * `previous` status's goal when it was `active`: a goal's continuation turn must not blink the indicator out. Any
 * other read decides afresh, and a running read never invents a goal.
 */
export const sessionStatusOf = (
  data: Record<string, unknown>, home: string, previous?: LaneSessionStatus["goal"],
): LaneSessionStatus => {
  const root = home.endsWith(sep) ? home.slice(0, -1) : home;
  const cwd = typeof data.cwd === "string" && root !== "" && (data.cwd === root || data.cwd.startsWith(root + sep))
    ? `~${data.cwd.slice(root.length)}`
    : data.cwd;
  const model = isRecord(data.model) ? statusText(data.model.name) ?? statusText(data.model.id) : undefined;
  const usage = data.contextUsage;
  const context = isRecord(usage) && isAmount(usage.percent) && isCount(usage.tokens) && isCount(usage.contextWindow)
    ? { percent: usage.percent, tokens: usage.tokens, window: usage.contextWindow }
    : undefined;
  const cost = isRecord(data.usageTotals) && isAmount(data.usageTotals.cost) ? data.usageTotals.cost : undefined;
  const lifecycle = isRecord(data.lifecycle) ? data.lifecycle : {};
  const waiting = isRecord(lifecycle.waitingOn) ? lifecycle.waitingOn : {};
  const sources = (Array.isArray(waiting.background) ? waiting.background : []).filter(isRecord);
  const human = (Array.isArray(waiting.human) ? waiting.human : []).filter(isRecord);
  const goalActive = sources.some((source) => source.source === GOAL_SOURCE && isCount(source.activeCount) && source.activeCount > 0);
  const goal = human.some((entry) => entry.kind === "goal_blocked") ? "blocked" as const
    : human.some((entry) => entry.kind === "goal_paused") ? "paused" as const
    : goalActive ? "active" as const
    : lifecycle.state === "done" && isRecord(lifecycle.completion) && lifecycle.completion.kind === "goal" ? "done" as const
    : lifecycle.state === "running" && previous === "active" ? "active" as const
    : undefined;
  const text = statusText(cwd);
  const thinking = statusText(data.thinkingLevel);
  return {
    ...(text !== undefined ? { cwd: text } : {}), ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}), ...(context ? { context } : {}), ...(cost !== undefined ? { cost } : {}),
    monitors: jobsOf(sources.filter((source) => source.source === MONITORS_SOURCE)),
    background: jobsOf(
      sources.filter((source) => source.source !== MONITORS_SOURCE && source.source !== GOAL_SOURCE),
      isCount(waiting.children) ? waiting.children : 0,
      Array.isArray(waiting.childReports) ? waiting.childReports : [],
    ),
    ...(goal ? { goal } : {}),
  };
};

/** The text blocks of a running or finished call, in order. */
const resultText = (result: unknown): string =>
  isRecord(result) && Array.isArray(result.content) ? result.content.flatMap((block) =>
    isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text !== "" ? [block.text] : [])
    .join("\n\n") : "";

/**
 * The call id and output so far of a `tool_execution_update` row: the joined text blocks of its `partialResult`, which
 * holds all the output yet (each row replaces the last), cut to its newest LANE_CONVERSATION_OUTPUT_MAX characters
 * without splitting a surrogate pair. Undefined for a row without an id or text.
 */
const progressOf = (row: Record<string, unknown>): { readonly callId: string; readonly text: string } | undefined => {
  if (typeof row.toolCallId !== "string" || !row.toolCallId) return undefined;
  const text = resultText(row.partialResult);
  if (text === "") return undefined;
  const tail = text.slice(-LANE_CONVERSATION_OUTPUT_MAX);
  return { callId: row.toolCallId, text: /^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail };
};

/**
 * The id of the tool call a row reports as ended in an error: a `tool_execution_end` with `isError`, or the
 * `message_end` of a tool result message with `isError`. The rows are the terminal's, so every field is checked.
 */
const failedCallOf = (row: Record<string, unknown>): string | undefined => {
  if (row.type === "tool_execution_end") {
    return row.isError === true && typeof row.toolCallId === "string" && row.toolCallId ? row.toolCallId : undefined;
  }
  const message = row.type === "message_end" ? row.message : undefined;
  if (!isRecord(message) || message.role !== "toolResult" || message.isError !== true) return undefined;
  return typeof message.toolCallId === "string" && message.toolCallId ? message.toolCallId : undefined;
};

/** Whether the `result` of a question call omo waited on says the call ended because its time ran out. */
const resultTimedOut = (result: unknown): boolean =>
  isRecord(result) && isRecord(result.details) && result.details.status === "timed_out";

/**
 * The id of the question call an `entry_appended` row settles as timed out, undefined for any other row. omo writes
 * this entry for a call asked without waiting, whose tool call ended long before, while it still lists the question.
 */
const settledTimedOut = (row: Record<string, unknown>): string | undefined => {
  const entry = row.entry;
  if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "ask-user:settlement") return undefined;
  const data = entry.data;
  if (!isRecord(data) || data.status !== "timed_out") return undefined;
  return typeof data.requestId === "string" ? data.requestId : undefined;
};

/** Keeps question call `call` in `calls` as its newest entry, dropping the oldest past CLOSED_CALLS_MAX. */
const keepCall = <T>(calls: Map<string, T>, call: string, value: T): void => {
  calls.delete(call);
  calls.set(call, value);
  for (const old of calls.keys()) {
    if (calls.size <= CLOSED_CALLS_MAX) break;
    calls.delete(old);
  }
};

/**
 * A tool call while the model writes its arguments, read from the raw JSON as it comes. A provider can hold each value
 * back until it is whole, so the title may come long before the argument after it even begins. A title counts only once
 * its closing quote came: one cut off could hide the path or secret it goes on with.
 */
class ComposedCall {
  title?: string;
  doing?: ChatActivityDoing;
  private json = "";
  private depth = 0;
  /** Whether what comes next is an argument's value rather than its name. */
  private value = false;
  private quoted = false;
  private escaped = false;

  constructor(readonly id: string, private readonly name: string) {
    this.doing = toolDoing(name, {});
  }

  /** Returns whether the title changed with `delta`, the arguments' next piece. */
  write(delta: string): boolean {
    let whole = 0;
    for (const [index, char] of delta.split("").entries()) {
      if (this.escaped) this.escaped = false;
      else if (this.quoted && char === "\\") this.escaped = true;
      else if (char === '"') {
        this.quoted = !this.quoted;
        if (!this.quoted && this.value && this.depth === 1) whole = this.json.length + index + 1;
      } else if (this.quoted) continue;
      else if (char === "{" || char === "[") this.depth++;
      else if (char === "}" || char === "]") this.depth--;
      else if (char === ":" || char === ",") this.value = char === ":";
    }
    this.json += delta;
    if (!whole) return false;
    try {
      return this.take(JSON.parse(`${this.json.slice(0, whole)}}`));
    } catch {
      // A model can write broken JSON; omo refuses that call itself.
      return false;
    }
  }

  /** Reads the title from the arguments that are whole and returns whether it changed. */
  take(args: unknown): boolean {
    const title = isRecord(args) ? titleOf(args) : undefined;
    if (title === undefined || title === this.title) return false;
    this.title = title;
    this.doing = toolDoing(this.name, args);
    return true;
  }
}

/** One observer per session. A reconnect has no replay, so invalidate the old version and discard partial text. */
class Session {
  private socket?: Socket;
  private version = Date.now();
  private text = "";
  /** Kept across reconnects for the session's life, oldest first, so a call that failed before one still shows. */
  private readonly failed = new Set<string>();
  /** The running calls' output so far by call id, least recently updated first; gone when the call or agent ends. */
  private readonly progress = new Map<string, string>();
  /** When the current thinking run started (`thinking_start`), until it, its message, or the connection ends. */
  private thinkingSince?: number;
  /** How long the message being worked on thought in its runs that ended, until it, the agent, or the link ends. */
  private thought?: number;
  /**
   * What the message being worked on thought, one string per thinking run, oldest first, each up to
   * LANE_CONVERSATION_TEXT_MAX characters; gone with `thinkingSince` and `thought`. Runs stay apart so that a blank one
   * can be left out of the joined text (`thoughtText`), as omo-read.ts leaves out a blank block.
   */
  private thoughts: string[] = [];
  /** The newest messages that ended under this subscription, oldest first, at most LIVE_MESSAGES_MAX. */
  private ended: readonly OmoItem[] = [];
  /** The version as the newest assistant message ended. */
  private endedVersion = 0;
  /** The results of the calls that ended, by call id, until their result messages end or the agent does. */
  private readonly results = new Map<string, OmoItem>();
  private busy = false;
  private step: string | null = null;
  /** How the newest model call seen under this subscription ended; undefined until one did or the history was read. */
  private lastCall?: ModelStop | "ok";
  /** Whether the session's history is being fetched for how its last call ended; one fetch at a time. */
  private readingCall = false;
  /**
   * The failed model call the session stopped on, null when it runs or ended well, undefined until a status read told.
   * Kept while a new call is under way and across reconnects, so an active goal that keeps failing reads as one stop;
   * only a call that ends well clears it.
   */
  modelStop?: ModelStop | null;
  /**
   * Unlike the lead's busy indicator, the newest conversation item survives the end of a turn. Its kind is always one
   * the chat's activity names, so the lead's activity can show it under its own label.
   */
  private latest?: SupervisorLaneActivity & { readonly doing: ChatActivityDoing };
  /** The call `latest` tells of, undefined when it tells of anything else: its words go when the call ends. */
  private latestCall?: string;
  /**
   * The tool calls of the message being written, by content index, until the message ends: omo runs them only after
   * that.
   */
  private readonly composing = new Map<unknown, ComposedCall>();
  /**
   * When the newest agent boundary was seen (an agent's start or end, or the connection's loss): only an item seen since
   * belongs to the current turn. An observer that joined mid-turn saw none, so any item it saw counts.
   */
  private turnStart = -Infinity;
  private laneStep?: string;
  private line = "";
  private pendingLine?: string;
  private pinned = false;
  private readonly running = new Map<string, { readonly doing: ChatActivityDoing; readonly text?: string }>();
  /**
   * Question calls seen starting, by call id, until a status read confirms omo waits on them (`questions`): omo checks
   * the call's arguments only after it starts, so a call it refuses must never reach the owner.
   */
  private readonly asked = new Map<string, readonly OmoQuestion[]>();
  /**
   * The count of status reads issued when each call in `asked` started, until a read confirms or flags it (`hidden`)
   * or the call leaves `asked`: only a read issued later can tell that omo does not show it.
   */
  private readonly askedAt = new Map<string, number>();
  /**
   * Question calls omo waits on (its `waitingOn.human` names the call id), until the call or the agent ends; a call
   * asked without waiting stays while omo still waits on it (`unwaited`). A call omo waits on that this watch never saw
   * start is adopted from the session's history (`recover`).
   */
  readonly questions = new Map<string, readonly OmoQuestion[]>();
  /**
   * Question calls omo waits on whose history held no question call of that id, kept until omo no longer waits on them
   * so the history is not fetched again for them on every status read.
   */
  private readonly missed = new Set<string>();
  /**
   * Question calls seen ending, or dropped with their agent, by the count of status reads issued then: a read issued
   * no later may still list them, and must not adopt them again from the history. Gone once a later read does not.
   */
  private readonly gone = new Map<string, number>();
  /** Whether the session's history is being fetched for unseen question calls; one fetch at a time. */
  private recovering = false;
  /** Agent boundaries seen so far, which tells a waited call adopted across one from a call still waited on. */
  private resets = 0;
  /**
   * Question calls asked with `waitForAnswer` false, by call id: omo ends such a call at once ("Question accepted") and
   * keeps its question open past the turn, so the call stays in `asked` or `questions` across its end and agent
   * boundaries until a status read issued after its end shows omo no longer waiting on it. The value is the count of
   * status reads issued when the call ended, undefined while it runs; for a call adopted from the history, which has
   * ended long ago, the read that saw omo waiting on it.
   */
  private readonly unwaited = new Map<string, number | undefined>();
  /** The calls in `unwaited` that omo settled as timed out, until a status read shows them closed. */
  private readonly timedOut = new Set<string>();
  /** Question calls omo waited on that closed, by call id, until a sample takes them (`takeClosed`). */
  private readonly closed = new Map<string, ClosedCall>();
  /**
   * Question calls omo does not show as open, by call id in the order they were flagged, which follows their start: a
   * status read issued after the call started listed omo waiting on another question call instead. omo lists only the
   * first call an assistant turn registers, and keeps listing it after it ends, so it never lists the others; a steer
   * then settles the next one with its text. Each call stays in `asked` too, so a read that lists it still confirms it,
   * and once no waited call is open the oldest is shown in `questions` (`confirmQuestions`).
   */
  private readonly hidden = new Map<string, readonly OmoQuestion[]>();
  /** Status reads issued so far, which tells a read issued after a call's end from one in flight before it. */
  private reads = 0;
  /** The endpoint the subscription lives on, which the status line and conversation are read from. */
  private path?: string;
  /** The endpoint this session is subscribed on, while it is. */
  get endpoint(): string | undefined {
    return this.path;
  }
  /** Reads belong to this subscription and must not outlive its socket. */
  private readonly pendingReads = new Set<() => void>();
  /** The status line as last read, and its JSON, which tells a changed one apart. */
  private status?: LaneSessionStatus;
  private statusJson = "";
  private statusTimer?: unknown;
  private statusReading = false;
  private statusAgain = false;
  private batch?: unknown;
  private idle?: unknown;
  private retry?: unknown;
  private generation = 0;
  private stopped = false;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly readers = new Set<() => void>();

  constructor(readonly id: string, private readonly deps: OmoWatchDeps, private readonly expire: () => void) {
    this.timers = deps.timers ?? realTimers;
    this.now = deps.now ?? Date.now;
    void this.discover();
  }

  private async discover(): Promise<void> {
    const generation = ++this.generation;
    this.retry = undefined;
    const paths = await endpoints(this.deps).catch(() => []);
    if (this.stopped) return;
    // A stale registry row or a refused handshake must not hide a working endpoint.
    const observer: Observer = {
      id: this.id,
      accept: (socket, path) => generation === this.generation && this.accept(socket, path),
      record: (row) => this.record(row),
    };
    await Promise.allSettled(Array.from(paths, (path) => probe(this.deps, path, observer)));
    if (this.stopped || this.socket || generation !== this.generation) return;
    // Retry lost subscriptions and working lanes still waiting for their terminal, never plain reads alone.
    if (generation === 1 && !this.pinned) return this.expire();
    this.notify();
    this.retry = this.timers.set(() => { void this.discover(); }, 2_000);
  }

  private accept(socket: Socket, path: string): boolean {
    if (this.stopped || this.socket) return false;
    this.socket = socket;
    this.path = path;
    socket.once("close", () => {
      if (this.stopped) return;
      this.socket = undefined;
      this.resetAgent(false, false);
      // The next subscription replays nothing: what ends meanwhile is in the file alone.
      this.ended = [];
      this.lastCall = undefined;
      this.path = undefined;
      for (const cancel of this.pendingReads) cancel();
      this.timers.clear(this.statusTimer);
      this.statusTimer = undefined;
      this.version++;
      this.clearBatch();
      void this.discover();
    });
    this.notify();
    this.readStatus();
    return true;
  }

  /**
   * No work survives the agent or the connection that observed it, but an unwaited question omo keeps open. Only an
   * agent boundary (`agentEnded`) closes the calls omo waited on: when the connection ends, omo may still wait on them.
   */
  private resetAgent(busy: boolean, agentEnded = true): void {
    this.finishLine();
    this.turnStart = this.now();
    this.busy = busy;
    this.step = null;
    this.laneStep = undefined;
    this.line = "";
    this.running.clear();
    this.composing.clear();
    // A lost connection ends no call, so only an agent boundary takes back what the newest call says.
    if (agentEnded && this.latestCall !== undefined) this.show("working");
    this.resets++;
    for (const calls of [this.asked, this.questions]) {
      for (const [call, questions] of calls) {
        if (this.unwaited.get(call) !== undefined) continue;
        if (agentEnded && calls === this.questions) this.closeCall(call, questions);
        calls.delete(call);
        this.gone.set(call, this.reads);
      }
    }
    for (const [call, ended] of this.unwaited) if (ended === undefined) this.unwaited.delete(call);
    this.text = "";
    this.progress.clear();
    this.results.clear();
    this.thinkingSince = undefined;
    this.thought = undefined;
    this.thoughts = [];
  }

  /**
   * What the message being worked on thought so far, "" while blank: its runs joined and cut as omo-read.ts joins and
   * cuts the finished message's thinking blocks, so that its entry replaces the live text without a change.
   */
  private thoughtText(): string {
    return this.thoughts.filter((run) => run.trim() !== "").join("\n\n").slice(0, LANE_CONVERSATION_TEXT_MAX)
      .replace(/[\uD800-\uDBFF]$/, "");
  }

  /** Keeps `message`, which ended now, for the reads that come before the session's file holds it. */
  private keep(message: Record<string, unknown>): void {
    const item = itemOf(message);
    // One without a key could not be told from its copy in the file.
    if (item?.key === undefined) return;
    if (item.callId !== undefined) this.results.delete(item.callId);
    // The row that ends it raises the version once it is taken in.
    if (item.role === "assistant") this.endedVersion = this.version + 1;
    this.ended = [...this.ended, { ...item, timestamp: new Date(this.now()).toISOString() }].slice(-LIVE_MESSAGES_MAX);
  }

  /** What ended in the session since this subscription started, undefined while there is none. */
  live(): LiveMessages | undefined {
    return this.socket && { items: this.ended, results: new Map(this.results), version: this.endedVersion };
  }

  /** Makes an item the newest one: `call` when it is a tool call, with its title in `text`. */
  private show(doing: ChatActivityDoing, text?: string, call?: string): void {
    this.latest = { doing, at: this.now(), ...(text ? { text } : {}) };
    this.latestCall = call;
  }

  /**
   * The newest item is a call that ended or will not run: the call still running tells what goes on, else nothing does
   * until the next item.
   */
  private showRunning(): void {
    const [id, call] = [...this.running].at(-1) ?? [];
    this.show(call?.doing ?? "working", call?.text, id);
  }

  /**
   * Takes in a tool call while its arguments are written, which can take far longer than running it. Until its title is
   * whole, what the turn last said stays, such as the reply line that introduces the call; a finished call's title is
   * gone by then. Returns whether anything changed.
   */
  private compose(event: Record<string, unknown>): boolean {
    const index = event.contentIndex;
    let call = this.composing.get(index);
    if (event.type === "toolcall_start") {
      const content = isRecord(event.partial) ? event.partial.content : undefined;
      const block: unknown = Array.isArray(content) && typeof index === "number" ? content[index] : undefined;
      const { id, name } = isRecord(block) ? block : { id: event.id, name: event.toolName };
      if (typeof id !== "string" || typeof name !== "string") return false;
      call = new ComposedCall(id, name);
      this.composing.set(index, call);
    } else if (!call) return false;
    else if (event.type === "toolcall_end") {
      if (!isRecord(event.toolCall) || !call.take(event.toolCall.arguments)) return false;
    } else if (typeof event.delta !== "string" || !call.write(event.delta)) return false;
    this.finishLine();
    this.busy = true;
    const text = call.title && laneLineText(call.title);
    const said = this.latest?.text !== undefined && this.latest.at >= this.turnStart;
    if (call.doing && (text || !said)) this.show(call.doing, text, call.id);
    return true;
  }

  /** The conversation's live text stops at its cap. Track the newest line separately, refusing an overlong
   * line rather than checking a fragment that might leave out a path or secret. */
  private reply(delta: string): void {
    const lines = delta.split(/\r\n?|\n/);
    for (const [index, piece] of lines.entries()) {
      if (index) this.line = "";
      if (this.line.length <= LANE_CONVERSATION_TEXT_MAX) {
        this.line += piece.slice(0, LANE_CONVERSATION_TEXT_MAX + 1 - this.line.length);
      }
      if (!piece.trim()) continue;
      this.pendingLine = this.line;
      this.show("writing");
    }
  }

  /** Check credentials once per sample or completed message, not for every streamed token. */
  private finishLine(): void {
    const line = this.pendingLine;
    this.pendingLine = undefined;
    if (!line || line.length > LANE_CONVERSATION_TEXT_MAX || this.latest?.doing !== "writing") return;
    // The word after `dori` may still grow into a subcommand's name.
    const text = /\bdori\s+[\w-]+$/.test(line) ? undefined : laneLineText(line);
    if (text) this.latest = { ...this.latest, text };
  }

  /** Keep the shared observer alive between activity samples, without holding a conversation poll. */
  activity(): SupervisorLaneActivity | undefined {
    this.pinned = true;
    this.timers.clear(this.idle);
    this.finishLine();
    return this.latest && this.laneStep ? { ...this.latest, step: this.laneStep } : this.latest;
  }

  release(): void {
    this.pinned = false;
    if (!this.readers.size) this.expire();
  }

  /** Only the terminal that accepted this subscription can answer, and only while it still owns it. */
  async messages(): Promise<unknown[] | undefined> {
    const socket = this.socket;
    if (!socket || !this.path) return undefined;
    const data = dataOf(await request(this.deps, this.path, { id: "m", type: "get_messages", sessionId: this.id }, this.pendingReads));
    return this.socket === socket && Array.isArray(data?.messages) ? data.messages : undefined;
  }

  /**
   * Keeps question call `call`, which omo waited on, as closed until a sample takes it (`takeClosed`): it ended, was
   * answered, or its agent ended, whoever settled it, or its time ran out (`timedOut`). A connection that ends closes
   * nothing: omo may still wait on it.
   */
  private closeCall(call: string, questions: readonly OmoQuestion[], timedOut = false): void {
    keepCall<ClosedCall>(this.closed, call, { questions, ...(timedOut ? { timedOut } : {}) });
  }

  /** The question calls closed since the last take, by call id, which this take forgets. */
  takeClosed(): ReadonlyMap<string, ClosedCall> {
    const taken = new Map(this.closed);
    this.closed.clear();
    return taken;
  }

  /** Answers or dismisses open question `call` on the subscribed endpoint; without one nothing is sent. */
  async respond(call: string, response: OmoAnswer | OmoDismissal): Promise<OmoResponse> {
    if (!this.path) return { ok: false, reason: "no endpoint" };
    const frame = { id: "a", type: "extension_ui_response", uiRequestId: call, ...response } as const;
    const row = await request(this.deps, this.path, frame, this.pendingReads);
    if (!row) return { ok: false, reason: "unreachable" };
    return row.success === true ? { ok: true }
      : { ok: false, reason: typeof row.error === "string" && row.error ? row.error : "refused" };
  }

  /**
   * Reads the status line from the subscribed endpoint, and wakes readers with a new version when it changed. One read
   * at a time: a read asked for meanwhile follows it at once. A failed read keeps the last line; the next comes
   * STATUS_POLL_MS later, while the subscription lasts. A running turn keeps the goal the last line showed active.
   */
  private readStatus(): void {
    if (this.statusReading) {
      this.statusAgain = true;
      return;
    }
    const path = this.path;
    if (this.stopped || path === undefined) return;
    this.statusReading = true;
    this.timers.clear(this.statusTimer);
    this.statusTimer = undefined;
    const read = ++this.reads;
    void request(this.deps, path, { id: "st", type: "get_state", observe: true }, this.pendingReads).then((row) => {
      const data = dataOf(row);
      this.statusReading = false;
      if (this.stopped || this.path !== path) return;
      if (data?.sessionId === this.id) {
        this.confirmQuestions(data, read);
        this.readStop(data.lifecycle);
        const status = sessionStatusOf(data, this.deps.home ?? homedir(), this.status?.goal);
        const json = JSON.stringify(status);
        if (json !== this.statusJson) {
          this.status = status;
          this.statusJson = json;
          this.version++;
          this.notify();
        }
      }
      if (this.statusAgain) {
        this.statusAgain = false;
        this.readStatus();
      } else {
        this.statusTimer = this.timers.set(() => this.readStatus(), STATUS_POLL_MS);
      }
    });
  }

  /**
   * Settles `modelStop` from the session's `lifecycle` and how its last call ended. A call omo tries again by itself
   * is no stop, except one refused for its sign-in, which no retry mends. A watch that joined after the call ended
   * reads it from the session's history, once.
   */
  private readStop(lifecycle: unknown): void {
    const standing = callStanding(lifecycle);
    if (standing === "running") return;
    const call = this.lastCall;
    if (call === undefined && mayHaveFailed(lifecycle)) return this.readLastCall();
    if (call === undefined || call === "ok") this.modelStop = null;
    else if (standing === "stopped" || call.cause === "login") this.modelStop = call;
    else this.modelStop ??= null;
  }

  private readLastCall(): void {
    if (this.readingCall) return;
    this.readingCall = true;
    const path = this.path;
    void this.messages().then((messages) => {
      this.readingCall = false;
      if (this.stopped || this.path !== path || messages === undefined || this.lastCall !== undefined) return;
      this.lastCall = messages.map(callOutcome).findLast((outcome) => outcome !== undefined) ?? "ok";
      this.readStatus();
    });
  }

  /**
   * Moves each asked call that the `get_state` answer `data` to status read `read` shows omo waiting on into
   * `questions`, drops each ended unwaited call that a read issued after its end no longer shows, and looks up in the
   * session's history each call it shows that this watch never saw start (`recover`). Every read is checked, even
   * with nothing asked, as a question may have been asked before the watch subscribed. An asked call that a read issued
   * after its start does not show, while that read shows omo waiting on another question call, is flagged once as
   * hidden (`hidden`); a read that shows no question at all flags nothing, as omo may not have registered the prompt
   * yet. omo lists only the first call a turn registers and keeps listing it after it ends, so once no waited call is
   * open in `questions` the oldest hidden call still asked is shown there, and the owner's answer steered to it settles
   * it. Only one is shown at a time: a steer settles calls in the order omo registered them, so the form the owner
   * answers and the call the answer settles stay the same.
   */
  private confirmQuestions(data: Record<string, unknown>, read: number): void {
    const lifecycle = isRecord(data.lifecycle) ? data.lifecycle : {};
    const waitingOn = isRecord(lifecycle.waitingOn) ? lifecycle.waitingOn : {};
    const waiting = new Set<string>();
    const unseen: string[] = [];
    for (const entry of Array.isArray(waitingOn.human) ? waitingOn.human : []) {
      if (!isRecord(entry) || entry.kind !== "question" || typeof entry.requestId !== "string") continue;
      const call = entry.requestId;
      waiting.add(call);
      const questions = this.asked.get(call);
      if (!questions) {
        // A call seen ending is never adopted again (`recover`), and omo keeps listing the first call of a turn
        // after it ends: its history is not fetched for it.
        if (call && !this.questions.has(call) && !this.missed.has(call) && !this.gone.has(call)) {
          unseen.push(call);
        }
        continue;
      }
      this.asked.delete(call);
      this.questions.set(call, questions);
      this.version++;
      this.notify();
    }
    for (const [call, at] of this.askedAt) {
      const questions = this.asked.get(call);
      if (!questions) this.askedAt.delete(call);
      else if (read > at && waiting.size && !waiting.has(call)) {
        this.askedAt.delete(call);
        keepCall(this.hidden, call, questions);
        this.version++;
        this.notify();
      }
    }
    for (const call of this.hidden.keys()) if (!this.asked.has(call)) this.hidden.delete(call);
    const [next] = this.hidden;
    if (next && [...this.questions.keys()].every((call) => this.unwaited.has(call))) {
      const [call, questions] = next;
      this.asked.delete(call);
      this.askedAt.delete(call);
      this.hidden.delete(call);
      this.questions.set(call, questions);
      this.version++;
      this.notify();
    }
    for (const call of this.missed) if (!waiting.has(call)) this.missed.delete(call);
    for (const [call, at] of this.gone) if (read > at && !waiting.has(call)) this.gone.delete(call);
    for (const [call, ended] of this.unwaited) {
      if (ended === undefined || read <= ended || waiting.has(call)) continue;
      this.unwaited.delete(call);
      this.asked.delete(call);
      const questions = this.questions.get(call);
      if (!questions) continue;
      this.questions.delete(call);
      this.closeCall(call, questions, this.timedOut.has(call));
      this.version++;
      this.notify();
    }
    for (const call of this.timedOut) if (!this.unwaited.has(call)) this.timedOut.delete(call);
    if (unseen.length) this.recover(unseen, read);
  }

  /**
   * Adopts the question calls `calls` that status read `read` showed omo waiting on but that this watch never saw
   * start, from the `ask_user_question` tool call blocks of the session's history, sanitized as a live call is. One
   * fetch at a time: calls a read shows meanwhile are looked up by a later read. A call the history does not hold is
   * not looked up again while omo waits on it (`missed`). A call asked with `waitForAnswer` false is kept as an ended
   * unwaited call, dropped once a later read no longer shows it; a waited one goes when its call or agent ends, and is
   * not adopted when an agent boundary passed during the fetch. A fetch that outlives its subscription is ignored.
   */
  private recover(calls: readonly string[], read: number): void {
    if (this.recovering) return;
    this.recovering = true;
    const path = this.path;
    const resets = this.resets;
    void this.messages().then((messages) => {
      this.recovering = false;
      if (this.stopped || this.path !== path || messages === undefined) return;
      const found = new Map<string, unknown>();
      for (const message of messages) {
        if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (isRecord(block) && block.type === "toolCall" && block.name === "ask_user_question"
            && typeof block.id === "string" && calls.includes(block.id)) found.set(block.id, block.arguments);
        }
      }
      let changed = false;
      for (const call of calls) {
        if (this.asked.has(call) || this.questions.has(call) || this.gone.has(call)) continue;
        const args = found.get(call);
        const questions = questionsOf(args);
        if (!questions.length) {
          this.missed.add(call);
          continue;
        }
        const unwaited = isRecord(args) && args.waitForAnswer === false;
        if (!unwaited && resets !== this.resets) continue;
        this.questions.set(call, questions);
        if (unwaited) this.unwaited.set(call, read);
        changed = true;
      }
      if (!changed) return;
      this.version++;
      this.notify();
    });
  }

  private record(row: Record<string, unknown>): void {
    if (typeof row.type === "string" && statusChanges.includes(row.type)) this.readStatus();
    if (row.type === "message_update") {
      const event = row.assistantMessageEvent;
      // A thinking run's start and end wake readers at once; its deltas, what it thinks, are batched as text deltas
      // are, and one that adds nothing to the text shown (past the cap, or blank so far) wakes no one. A run whose
      // start this observer missed is timed from its first delta, which makes its time a lower bound.
      if (isRecord(event) && (event.type === "thinking_start" || event.type === "thinking_end"
        || event.type === "thinking_delta")) {
        const added = event.type === "thinking_delta" && typeof event.delta === "string" ? event.delta : "";
        if (event.type === "thinking_delta" && this.thinkingSince !== undefined) {
          const before = this.thoughtText();
          this.thoughts.push(((this.thoughts.pop() ?? "") + added).slice(0, LANE_CONVERSATION_TEXT_MAX));
          if (this.thoughtText() === before) return;
          this.version++;
          this.batch ??= this.timers.set(() => this.notify(), TEXT_BATCH_MS);
          return;
        }
        const now = this.now();
        if (event.type === "thinking_end") {
          if (this.thinkingSince === undefined) return;
          // Its time stays with its message, so that it shows before the text that follows.
          this.thought = (this.thought ?? 0) + Math.max(0, now - this.thinkingSince);
          this.thinkingSince = undefined;
        } else {
          // An observer that joined mid-turn saw no agent_start: any sign of work says the agent works.
          this.busy = true;
          this.thinkingSince = now;
          this.thoughts.push(added.slice(0, LANE_CONVERSATION_TEXT_MAX));
          this.show("thinking");
        }
        this.version++;
        this.notify();
        return;
      }
      if (isRecord(event) && typeof event.type === "string" && event.type.startsWith("toolcall_")) {
        if (!this.compose(event)) return;
        this.version++;
        this.notify();
        return;
      }
      if (!isRecord(event) || event.type !== "text_delta" || typeof event.delta !== "string" || !event.delta) return;
      // Text follows its thinking, so a run whose end this observer missed ends with the first text.
      if (this.thinkingSince !== undefined) {
        this.thought = (this.thought ?? 0) + Math.max(0, this.now() - this.thinkingSince);
        this.thinkingSince = undefined;
      }
      this.text += event.delta.slice(0, LANE_CONVERSATION_TEXT_MAX - this.text.length);
      this.reply(event.delta);
      this.busy = true;
      this.version++;
      // Count every delta but wake readers together, without postponing the first wake on a continuous stream.
      this.batch ??= this.timers.set(() => this.notify(), TEXT_BATCH_MS);
    } else if (row.type === "tool_execution_update") {
      const update = progressOf(row);
      if (update === undefined) return;
      this.progress.delete(update.callId);
      this.progress.set(update.callId, update.text);
      if (this.progress.size > PROGRESS_CALLS_MAX) this.progress.delete(this.progress.keys().next().value!);
      this.version++;
      this.batch ??= this.timers.set(() => this.notify(), TEXT_BATCH_MS);
    } else if (row.type === "entry_appended") {
      // Every message appends an entry too, so this neither wakes readers nor changes the version.
      const call = settledTimedOut(row);
      if (call !== undefined && this.unwaited.has(call)) this.timedOut.add(call);
    } else if (typeof row.type === "string" && changes.includes(row.type)) {
      if (row.type === "agent_start" || row.type === "agent_end") {
        this.resetAgent(row.type === "agent_start");
      } else if (row.type === "message_end" || row.type === "turn_end") {
        if (row.type === "message_end" && isRecord(row.message)) {
          this.keep(row.message);
          const outcome = callOutcome(row.message);
          this.lastCall = outcome ?? this.lastCall;
          if (this.lastCall === "ok") this.modelStop = null;
          if (row.message.role === "assistant") {
            this.line = "";
            // The calls follow the message's text, so the newest call stays the newest item, unless it will not run.
            if (!this.composing.size) this.reply(textOf(row.message.content));
            else if (outcome !== "ok" && this.latestCall !== undefined) this.showRunning();
          }
        }
        this.finishLine();
        this.composing.clear();
        this.line = "";
        this.text = "";
        this.thinkingSince = undefined;
        this.thought = undefined;
        this.thoughts = [];
      } else if (row.type === "tool_execution_start" && typeof row.toolCallId === "string"
        && typeof row.toolName === "string") {
        this.busy = true;
        if (row.toolName === "ask_user_question" && row.toolCallId) {
          const questions = questionsOf(row.args);
          if (questions.length) {
            this.asked.set(row.toolCallId, questions);
            this.askedAt.set(row.toolCallId, this.reads);
            if (isRecord(row.args) && row.args.waitForAnswer === false) this.unwaited.set(row.toolCallId, undefined);
            else this.unwaited.delete(row.toolCallId);
            this.readStatus();
          }
        }
        const doing = toolDoing(row.toolName, row.args);
        if (doing) {
          const title = isRecord(row.args) ? titleOf(row.args) : undefined;
          const text = title && laneLineText(title);
          this.running.set(row.toolCallId, { doing, ...(text ? { text } : {}) });
          this.show(doing, text, row.toolCallId);
        }
      } else if (row.type === "tool_execution_end" && typeof row.toolCallId === "string") {
        this.progress.delete(row.toolCallId);
        this.running.delete(row.toolCallId);
        if (this.latestCall === row.toolCallId) this.showRunning();
        const result = itemOf({
          role: "toolResult", toolCallId: row.toolCallId, isError: row.isError,
          content: isRecord(row.result) ? row.result.content : undefined,
        });
        if (result) this.results.set(row.toolCallId, result);
        if (this.unwaited.has(row.toolCallId) && row.isError !== true) {
          // Accepted without waiting: the question stays open until a later status read shows it answered.
          this.unwaited.set(row.toolCallId, this.reads);
          this.readStatus();
        } else {
          this.unwaited.delete(row.toolCallId);
          const known = this.asked.delete(row.toolCallId);
          const open = this.questions.get(row.toolCallId);
          if (open) this.closeCall(row.toolCallId, open, resultTimedOut(row.result));
          // A hidden call is shown once no waited call is open: read at once rather than at the next poll.
          if (open && this.hidden.size) this.readStatus();
          if (this.questions.delete(row.toolCallId) || known || row.toolName === "ask_user_question") {
            this.gone.set(row.toolCallId, this.reads);
          }
        }
        if (row.toolName === "todo" && row.isError === false) {
          // Only the marked line of the final list matters here, not the full phase tree the lane tab renders.
          const output = resultText(row.result);
          const list = output.slice(Math.max(0, output.lastIndexOf("\nActive phase ")));
          const marked = list.matchAll(/^    - \[ \] (.+) \(in progress\)$/gm);
          const step = Array.from(marked).at(-1)?.[1] ?? "";
          this.laneStep = laneLineText(step);
          this.step = this.laneStep ? activityStep(this.laneStep) : null;
          if (this.laneStep && !this.latest) this.show("working");
        }
      }
      const failed = failedCallOf(row);
      if (failed !== undefined) {
        // A repeated id keeps its place; past the cap the oldest is dropped.
        this.failed.add(failed);
        if (this.failed.size > LANE_CONVERSATION_FAILED_CALLS_MAX) this.failed.delete(this.failed.values().next().value!);
      }
      this.version++;
      this.notify();
    }
  }

  private clearBatch(): void {
    this.timers.clear(this.batch);
    this.batch = undefined;
  }

  private notify(): void {
    this.clearBatch();
    for (const wake of this.readers) wake();
  }

  wait(after: number | undefined, ms: number): Promise<Snapshot | undefined> {
    this.timers.clear(this.idle);
    return new Promise((resolve) => {
      const finish = () => {
        this.timers.clear(deadline);
        this.readers.delete(finish);
        if (!this.readers.size && !this.stopped && !this.pinned) this.idle = this.timers.set(this.expire, 60_000);
        const live = this.text.replace(/[\uD800-\uDBFF]$/, "");
        const thinking = this.thinkingSince !== undefined
          ? { thinking: (this.thought ?? 0) + Math.max(0, this.now() - this.thinkingSince) }
          : this.thought !== undefined ? { liveThought: this.thought } : {};
        const thinkingText = this.thoughtText();
        const doing = [...this.running.values()].at(-1)?.doing ??
          [...this.composing.values()].findLast((call) => call.doing)?.doing ??
          (this.thinkingSince !== undefined ? "thinking" : this.text ? "writing" : "working");
        // The current turn's newest item, in its own words, says what the lead does, and its kind labels it. A reply
        // line being written is sanitized once here.
        this.finishLine();
        const latest = this.latest;
        const said = latest?.text !== undefined && latest.at >= this.turnStart
          ? { doing: latest.doing, text: latest.text } : { doing };
        resolve(this.socket ? {
          version: this.version, ...(live ? { live } : {}), failed: new Set(this.failed), progress: new Map(this.progress),
          ...thinking, ...(thinkingText ? { thinkingText } : {}),
          ...(this.busy ? { activity: { ...said, step: this.step } } : {}),
          ...(this.status ? { status: this.status } : {}),
        } : undefined);
      };
      const deadline = this.timers.set(finish, ms);
      this.readers.add(finish);
      if (this.socket ? after !== this.version : this.retry !== undefined) finish();
    });
  }

  close(): void {
    this.stopped = true;
    this.asked.clear();
    this.askedAt.clear();
    this.hidden.clear();
    this.questions.clear();
    this.unwaited.clear();
    this.timedOut.clear();
    this.missed.clear();
    this.gone.clear();
    this.timers.clear(this.idle);
    this.timers.clear(this.retry);
    this.timers.clear(this.statusTimer);
    for (const cancel of this.pendingReads) cancel();
    this.socket?.destroy();
    this.socket = undefined;
    this.notify();
  }
}

/** Shares a session across tabs and successive polls. Unavailable observers leave the plain thread read intact. */
export class OmoWatch {
  private readonly sessions = new Map<string, Session>();
  /** Cancels of the sends in flight, which belong to no subscription. */
  private readonly sends = new Set<() => void>();

  constructor(private readonly deps: OmoWatchDeps = {}) {}

  private session(id: string): Session {
    let session = this.sessions.get(id);
    if (!session) {
      session = new Session(id, this.deps, () => {
        this.sessions.get(id)?.close();
        this.sessions.delete(id);
      });
      this.sessions.set(id, session);
    }
    return session;
  }

  wait(id: string, after?: number, ms = LANE_CONVERSATION_WAIT_MS): Promise<Snapshot | undefined> {
    return this.session(id).wait(after, ms);
  }

  /** Read raw messages for omo-read.ts to sanitize, without starting discovery for an unwatched session. */
  async messages(id: string): Promise<unknown[] | undefined> {
    return this.sessions.get(id)?.messages();
  }

  activity(id: string): SupervisorLaneActivity | undefined {
    return this.session(id).activity();
  }

  /**
   * Answers open question call `call` of watched session `id` with one `extension_ui_response` on its endpoint: `ok`
   * once omo applied it, else omo's error code, `no endpoint` or `unreachable` (refused connection or no reply in time).
   * A dismissal (`cancelled`) settles the call unanswered, as Esc does in the terminal; omo's terminal endpoint refuses
   * it for a question it waits on (`unknown_request`), and takes it for one asked without waiting.
   */
  async respond(id: string, call: string, response: OmoAnswer | OmoDismissal): Promise<OmoResponse> {
    return this.sessions.get(id)?.respond(call, response) ?? { ok: false, reason: "no endpoint" };
  }

  /**
   * Delivers `text` to omo session `id` as an `admit_external_message` frame on its terminal endpoint, the pipe or
   * socket the watch reads, so a runner on Windows, where omo refuses `omo thread` (it needs a unix socket), can
   * deliver a lane message. The sender is Toodo and `displayText` is the text, so omo's terminal shows it as sent from
   * Toodo.
   * `deliverAs: "steer"` joins a running turn and starts one on an idle session; a follow-up would reach the agent only
   * after its whole run. A session mid-turn answers `turn_conflict` with its turn to a frame naming none or an ended
   * one, admitting nothing, so the frame is sent again naming that turn, or none once the named turn ended, at most
   * OMO_ADMIT_FRAMES_MAX frames in all. `key` is the `deliveryId`: omo answers a retry `already_admitted`.
   * An omo older than the command refuses it as `unsupported`, having admitted nothing, and gets a `steer` frame
   * instead. No other answer falls back: omo keeps separate id spaces for the two commands, so one message sent through
   * both can be delivered twice.
   * The endpoint is the subscribed one, else the one whose `list_sessions` names exactly session `id`.
   */
  async steer(id: string, text: string, key: string): Promise<OmoSendResult> {
    const path = this.sessions.get(id)?.endpoint ?? await this.endpointOf(id);
    if (!path) return { kind: "unavailable", reason: "no endpoint" };
    let turn: string | undefined;
    for (let sent = 0; sent < OMO_ADMIT_FRAMES_MAX; sent++) {
      const row = await request(this.deps, path, {
        id: "d", type: "admit_external_message", sessionId: id, deliveryId: key, text, displayText: text,
        sender: { kind: "external", platform: "Toodo" }, deliverAs: "steer",
        ...(turn !== undefined ? { expectedTurnId: turn } : {}),
      }, this.sends);
      if (!row) return { kind: "unavailable", reason: "unreachable" };
      if (row.success !== true) return row.error === "unsupported" ? this.steerFrame(path, text, key) : refusalOf(row);
      const data = isRecord(row.data) ? row.data : {};
      const kind = typeof data.kind === "string" ? data.kind : undefined;
      if (kind === "turn_conflict") {
        turn = turn === undefined && typeof data.turnId === "string" ? data.turnId : undefined;
        continue;
      }
      if (kind !== "started" && kind !== "steered" && kind !== "queued" && kind !== "held" && kind !== "already_admitted") {
        return { kind: "unavailable", reason: `omo delivery ${kind ?? "missing"}` };
      }
      return { kind: "delivered", delivery: kind, deduplicated: kind === "already_admitted" };
    }
    return { kind: "unavailable", reason: "omo delivery turn_conflict" };
  }

  /**
   * `steer` for an omo without `admit_external_message`: one `steer` frame, whose `whenIdle: "start"` starts a turn on
   * an idle session, with `key` as the `clientMessageId` omo answers a retry from.
   */
  private async steerFrame(path: string, text: string, key: string): Promise<OmoSendResult> {
    const row = await request(
      this.deps, path, { id: "d", type: "steer", message: text, whenIdle: "start", clientMessageId: key }, this.sends,
    );
    if (!row) return { kind: "unavailable", reason: "unreachable" };
    if (row.success !== true) return refusalOf(row);
    const data = isRecord(row.data) ? row.data : {};
    const admission = isRecord(data.admission) ? data.admission : {};
    const disposition = [data.disposition, admission.disposition].find((value) => typeof value === "string");
    if (disposition !== "started" && disposition !== "queued" && disposition !== "held") {
      return { kind: "unavailable", reason: `omo delivery ${disposition ?? "missing"}` };
    }
    const replayed = data.replayed === true || data.duplicate === true
      || admission.replayed === true || admission.duplicate === true;
    return { kind: "delivered", delivery: disposition, deduplicated: replayed };
  }

  /** The endpoint serving session `id` alone, probing every endpoint at once and skipping stale or failing ones. */
  private async endpointOf(id: string): Promise<string | undefined> {
    const paths = await endpoints(this.deps).catch(() => new Set<string>());
    const owners = await Promise.all([...paths].map(async (path) => {
      const sessions = dataOf(await request(this.deps, path, { id: "l", type: "list_sessions", observe: true }, this.sends))
        ?.sessions;
      const only = Array.isArray(sessions) && sessions.length === 1 ? sessions[0] : undefined;
      return isRecord(only) && only.sessionId === id ? path : undefined;
    }));
    return owners.find((path) => path !== undefined);
  }

  /** The question calls of watched session `id` that closed since the last take (`Session.takeClosed`). */
  takeClosed(id: string): ReadonlyMap<string, ClosedCall> {
    return this.sessions.get(id)?.takeClosed() ?? new Map();
  }

  /** The failed model call watched session `id` stopped on (`Session.modelStop`). */
  modelStop(id: string): ModelStop | null | undefined {
    return this.sessions.get(id)?.modelStop;
  }

  /** A live view for a pinned lane, so a steer need not wait for the next activity sample. */
  questions(id: string): ReadonlyMap<string, readonly OmoQuestion[]> {
    return this.session(id).questions;
  }

  release(id: string): void {
    this.sessions.get(id)?.release();
  }

  /** What the watch of session `id` saw end (`LiveMessages`), undefined while it is not subscribed. */
  live(id: string): LiveMessages | undefined {
    return this.sessions.get(id)?.live();
  }

  close(): void {
    for (const cancel of this.sends) cancel();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}

/**
 * The address to connect to for the endpoint named by the logical path `path`: the path itself, except on Windows,
 * where omo listens on the named pipe it hashes from the lowercased normalized path and the endpoint's `secret`.
 */
const endpointAddress = (platform: NodeJS.Platform, path: string, secret: Buffer): string => {
  if (platform !== "win32" || path.toLowerCase().startsWith("\\\\.\\pipe\\")) return path;
  const canonical = win32.normalize(path).toLowerCase();
  const name = createHash("sha256").update(Buffer.concat([Buffer.from(canonical, "utf8"), secret])).digest("hex");
  return `\\\\.\\pipe\\senpi-rpc-${name.slice(0, 32)}`;
};

/**
 * Long socket paths move to a private temporary directory, so consult the registry as well as rpc/tui. On Windows omo
 * creates no file at the socket's path, only its `.secret`, so an rpc/tui `.sock.secret` names the endpoint there.
 */
const endpoints = async (deps: OmoWatchDeps): Promise<Set<string>> => {
  const root = deps.agentDir ?? (process.env.OMO_CODING_AGENT_DIR || join(homedir(), ".omo", "agent"));
  const tui = join(root, "rpc", "tui");
  const registry = join(root, "rpc-host-daemon");
  const list = deps.list ?? readdir;
  const [files, dirs] = await Promise.all([list(tui).catch(() => []), list(registry).catch(() => [])]);
  const windows = (deps.platform ?? process.platform) === "win32";
  const names = windows ? files.map((name) => name.replace(/\.secret$/, "")) : files;
  const paths = new Set(names.filter((name) => name.endsWith(".sock")).map((name) => join(tui, name)));
  await Promise.all(dirs.filter((dir) => /^[a-f0-9]{16}$/i.test(dir)).map(async (dir) => {
    const bytes = await (deps.read ?? readFile)(join(registry, dir, "endpoint.json")).catch(() => undefined);
    if (!bytes) return;
    const row = parse(bytes.toString());
    if (row?.endpoint_kind === "tui" && typeof row.socket === "string" && isAbsolute(row.socket)
      && row.socket.endsWith(".sock")) paths.add(row.socket);
  }));
  return paths;
};

const parse = (line: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/**
 * A terminal's entire history can arrive on one line, larger than LineSplitter's partial frame limit.
 * Join its chunks only at a newline so a long reply is copied once rather than on every chunk.
 */
class MessageLines {
  private readonly chunks: string[] = [];
  push(chunk: string): string[] {
    const lines = chunk.split("\n");
    const tail = lines.pop() ?? "";
    if (lines.length && this.chunks.length) {
      lines[0] = this.chunks.join("") + lines[0];
      this.chunks.length = 0;
    }
    if (tail) this.chunks.push(tail);
    return lines;
  }
}

type RequestFrame = { id: "st"; type: "get_state"; observe: true } | { id: "m"; type: "get_messages"; sessionId: string }
  | { id: "l"; type: "list_sessions"; observe: true }
  | { id: "d"; type: "steer"; message: string; whenIdle: "start"; clientMessageId: string }
  | {
    id: "d"; type: "admit_external_message"; sessionId: string; deliveryId: string; text: string; displayText: string;
    sender: { kind: "external"; platform: "Toodo" }; deliverAs: "steer"; expectedTurnId?: string;
  }
  | ({ id: "a"; type: "extension_ui_response"; uiRequestId: string } & (OmoAnswer | OmoDismissal));

const dataOf = (row: Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
  row?.success === true && isRecord(row.data) ? row.data : undefined;

/** A delivery omo refused (`success: false`), by its error code, else its error. */
const refusalOf = (row: Record<string, unknown>): OmoSendResult => {
  const code = [row.errorCode, row.error].find((value) => typeof value === "string" && value);
  return { kind: "unavailable", reason: `omo ${code ?? "refused"}` };
};

/**
 * Authenticate a fresh connection for one request and resolve to its response row, or undefined when no reply came. A
 * refusal or deadline leaves the subscription untouched.
 */
const request = (
  deps: OmoWatchDeps, path: string, frame: RequestFrame, pending: Set<() => void>,
): Promise<Record<string, unknown> | undefined> => {
  const timers = deps.timers ?? realTimers;
  const lines = frame.id === "m" ? new MessageLines() : new LineSplitter();
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    const finish = (data?: Record<string, unknown>) => {
      if (!pending.delete(cancel)) return;
      timers.clear(deadline);
      socket?.destroy();
      resolve(data);
    };
    const cancel = () => finish();
    pending.add(cancel);
    const deadline = timers.set(cancel, frame.id === "m" ? OMO_MESSAGES_TIMEOUT_MS : frame.id === "d" ? OMO_STEER_TIMEOUT_MS : 1_500);
    const start = async () => {
      const secret = await (deps.read ?? readFile)(`${path}.secret`);
      if (!pending.has(cancel) || secret.length !== 32) return finish();
      const peer = (deps.connect ?? createConnection)(endpointAddress(deps.platform ?? process.platform, path, secret));
      socket = peer;
      peer.on("error", cancel);
      peer.once("close", cancel);
      peer.once("connect", () => {
        peer.write(secret);
        peer.write(`${JSON.stringify(frame)}\n`);
      });
      peer.setEncoding("utf8");
      peer.on("data", (chunk: string) => {
        try {
          for (const line of lines.push(chunk)) {
            const row = parse(line);
            if (row?.type !== "response" || row.id !== frame.id) continue;
            return finish(row);
          }
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          finish();
        }
      });
    };
    void start().catch(() => finish());
  });
};

type Observer = {
  readonly id: string;
  readonly accept: (socket: Socket, path: string) => boolean;
  readonly record: (row: Record<string, unknown>) => void;
};

/** Authenticate before sending any lines. Only a confirmed observer ever receives mirrored records. */
const probe = async (deps: OmoWatchDeps, path: string, observer: Observer): Promise<void> => {
  const secret = await (deps.read ?? readFile)(`${path}.secret`);
  if (secret.length !== 32) return;
  const socket = (deps.connect ?? createConnection)(endpointAddress(deps.platform ?? process.platform, path, secret));
  const lines = new LineSplitter();
  const send = (id: string, type: string, options = {}) => socket.write(`${JSON.stringify({ id, type, ...options })}\n`);
  const subscribe = (all: boolean) => send(all ? "all" : "s", "subscribe_sessions", {
    observe: true, sessions: { ids: [observer.id] }, mirror: all ? "all" : mirror,
  });
  let phase = "p";
  const matches = (row: unknown) => isRecord(row) && row.sessionId === observer.id;
  return new Promise<void>((resolve) => {
    const timers = deps.timers ?? realTimers;
    const deadline = timers.set(() => socket.destroy(), 1_500);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { timers.clear(deadline); resolve(); });
    socket.once("connect", () => {
      socket.write(secret);
      send("p", "get_protocol_info");
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      try {
        for (const line of lines.push(chunk)) {
          const row = parse(line);
          if (!row || socket.destroyed) return socket.destroy();
          if (phase === "live") {
            if (matches(row)) observer.record(row);
            continue;
          }
          if (row.type !== "response" || row.id !== phase) continue;
          if (phase === "s" && row.success === false) {
            phase = "all";
            subscribe(true);
            continue;
          }
          const data = row.data;
          if (row.success !== true || !isRecord(data)) return socket.destroy();
          if (phase === "p") {
            if (data.mode !== "tui" || !Array.isArray(data.capabilities) || !data.capabilities.includes("tui_observer")) {
              return socket.destroy();
            }
            phase = "l";
            send("l", "list_sessions", { observe: true });
          } else if (phase === "l") {
            if (!Array.isArray(data.sessions) || data.sessions.length !== 1 || !matches(data.sessions[0])) {
              return socket.destroy();
            }
            phase = "s";
            subscribe(false);
          } else {
            if (!Array.isArray(data.snapshot) || !data.snapshot.some(matches) || !observer.accept(socket, path)) {
              return socket.destroy();
            }
            phase = "live";
            timers.clear(deadline);
            resolve();
          }
        }
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        socket.destroy();
      }
    });
  });
};
