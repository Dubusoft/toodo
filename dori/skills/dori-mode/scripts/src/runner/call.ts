import type {
  AnyRunnerEvent, CommandResults, CommandStatusState, DurableCommandType, QueryBodies, QueryResults, QueryType, RunnerControl, SupervisorCommandBodies,
} from "./protocol.ts";
import {
  LANE_DAG_PROTO, LANE_KEEP_OUTPUT_FEATURE, LANE_OWNER_INPUT_FEATURE, LANE_QUESTION_DISMISS_FEATURE, LANE_QUESTION_RESPONSE_FEATURE,
  STYLED_SCREEN_PROTO, WEB_MANUAL_PROTO,
} from "./protocol.ts";
import { LANE_CONVERSATION_WAIT_MS } from "../../../../../../src/lib/lane-conversation.ts";
import type { RunnerAccept } from "./serve.ts";
import { checkLaneFilesBody } from "../lane-file-contract.ts";

/**
 * The supervisor's awaitable runner calls (design D6): durable effects await their `cmd.result` by `cmdId`, read-only
 * queries await their `q.result` by `qid`. Both fail closed with `RunnerUnavailable` when the runner has no admitted
 * connection, speaks a protocol too old for the type, or does not answer in time. This module holds the types,
 * timeouts and id shapes; the `RunnerCalls` implementation over the hub lives next to them.
 */

/**
 * `outdated`: a file operation for a label whose hello proto is not known yet, a `styled` screen for a runner
 * older than STYLED_SCREEN_PROTO (which would drop the query unanswered), or a web-manual `lane.start` or
 * `q.lane.web-terminal` for a runner older than WEB_MANUAL_PROTO (which would start an automated lane or drop the
 * query), or a `q.lane.dag` for a runner older than LANE_DAG_PROTO (which would drop it unanswered), or a
 * `q.lane.conversation` for a connection that did not announce LANE_CONVERSATION_FEATURE (or, with `before`,
 * LANE_CONVERSATION_OLDER_FEATURE, which would answer the newest window instead), a `q.lane.dir` for one that
 * did not announce LANE_DIR_FEATURE, a `q.lane.commands` for one that did not announce LANE_COMMANDS_FEATURE, a
 * `q.lane.tool-output` for one that did not announce LANE_TOOL_OUTPUT_FEATURE,
 * a `q.lane.sessions` or a conversation's `session` for one that did not announce LANE_SESSIONS_FEATURE, a
 * conversation's `visit` or a tool output's `session` for one that did not announce
 * LANE_CONVERSATION_ALL_SESSIONS_FEATURE, a `q.lane.outputs` for one that did not announce LANE_OUTPUTS_FEATURE, or
 * a `lane.answer` for one
 * that did not announce LANE_PROMPT_ANSWER_FEATURE (which would refuse it unknown-type). `lost`: the CLI relay
 * closed after the request was sent, so the command may have reached the runner.
 */
export type CallWhy = "disconnected" | "timeout" | "outdated" | "lost";

export class RunnerUnavailable extends Error {
  readonly code = "RUNNER_UNAVAILABLE";
  constructor(readonly label: string, readonly why: CallWhy, detail: string) {
    super(`RUNNER_UNAVAILABLE runner=${label} ${why}: ${detail}`);
    this.name = "RunnerUnavailable";
  }
}

export type CallOptions = { readonly cmdId?: string; readonly timeoutMs?: number };

/** A `failed` or `ambiguous` result is data for the caller (its read-backs decide); only `verified` carries `result`. */
export type CallResult<R> =
  | { readonly cmdId: string; readonly state: "verified"; readonly detail: string; readonly result: R }
  | { readonly cmdId: string; readonly state: "failed" | "ambiguous"; readonly detail: string; readonly result?: undefined };

/** The one way supervisor code talks to a runner. Both methods throw RunnerUnavailable at once when `label` has no admitted connection (fail closed), and on timeout. */
export type RunnerCall = {
  call<T extends DurableCommandType>(
    label: string, type: T, body: Omit<SupervisorCommandBodies[T], "cmdId">, opts?: CallOptions,
  ): Promise<CallResult<CommandResults[T]>>;
  query<T extends QueryType>(label: string, type: T, body: Omit<QueryBodies[T], "qid">, opts?: { readonly timeoutMs?: number }): Promise<QueryResults[T]>;
  /** Whether the label has an admitted connection now; a call from another process asks the supervisor. */
  connected(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_ANSWER_FEATURE now (a launch decides a conversation lane on it);
   * absent on a call with no view of live connections, which never launches one.
   */
  laneAnswerSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_CONVERSATION_FEATURE now (`q.lane.conversation` is sent only
   * then); absent on a call with no view of live connections, which never reads a conversation.
   */
  laneConversationSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_CONVERSATION_STREAM_FEATURE now (`q.lane.conversation` carries
   * `after` only then); absent on a call with no view of live connections, which never holds a conversation read.
   */
  laneConversationStreamSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_CONVERSATION_OLDER_FEATURE now (`q.lane.conversation` carries
   * `olderPages` and `before` only then); absent on a call with no view of live connections, which never pages one.
   */
  laneConversationOlderSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_CONVERSATION_FORK_FEATURE now (`q.lane.conversation` carries
   * `forkSource` only then); absent on a call with no view of live connections, which never asks.
   */
  laneConversationForkSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_TOOL_OUTPUT_FEATURE now (`q.lane.tool-output` is sent, and
   * `q.lane.conversation` carries `outputOnDemand`, only then); absent on a call with no view of live connections.
   */
  laneToolOutputSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_PROMPT_ANSWER_FEATURE now (`lane.answer` is sent only then);
   * absent on a call with no view of live connections.
   */
  lanePromptAnswerSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_DIR_FEATURE now (`q.lane.dir` is sent only then); absent on a
   * call with no view of live connections, which never lists a lane's folders.
   */
  laneDirSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_COMMANDS_FEATURE now (`q.lane.commands` is sent only then);
   * absent on a call with no view of live connections, which never lists a lane's commands.
   */
  laneCommandsSupported?(label: string): boolean | Promise<boolean>;
  /**
   * Whether the label's live connection announced LANE_SESSION_FORK_FEATURE now (a `lane.start` carries a closed lane's
   * session only then); absent on a call with no view of live connections, which never continues one.
   */
  laneSessionForkSupported?(label: string): boolean | Promise<boolean>;
};

export const CALL_TIMEOUT_MS = 30_000;
export const QUERY_TIMEOUT_MS = 15_000;
/** Per-type call timeouts; a type not listed waits `CALL_TIMEOUT_MS`. */
export const COMMAND_TIMEOUTS: Partial<Record<DurableCommandType, number>> = {
  "lane.start": 90_000, "lane.recover": 90_000, "lane.close": 60_000, "lane.git": 60_000, "lane.pause": 30_000,
  // The answer lists omo's models: `omo --list-models` and an `omo auth check` per provider, 15 s each at most.
  "omo.config.set": 120_000,
};
/** Per-type query timeouts; a type not listed waits `QUERY_TIMEOUT_MS`. */
export const QUERY_TIMEOUTS: Partial<Record<QueryType, number>> = { "q.omo.config": 120_000 };
/** A `q.lane.conversation` with `after` may be held by the runner for LANE_CONVERSATION_WAIT_MS before its read. */
export const LANE_CONVERSATION_HELD_TIMEOUT_MS = LANE_CONVERSATION_WAIT_MS + QUERY_TIMEOUT_MS;

export const isFileOperation = (type: string): type is "lane.start" | "lane.recover" | "q.lane.files" =>
  type === "lane.start" || type === "lane.recover" || type === "q.lane.files";

/**
 * A new cmdId. `lane-start:<key>:<ms>` and `recover:<key>:<ms>` keep the shapes lanes-hub.ts parses; every other type
 * is `<type>:<key|->:<ms>:<n>`, where `n` tells apart two calls of one type for one key in the same millisecond.
 */
export const newCmdId = (type: DurableCommandType, key: string | undefined, now: number, n: number): string => {
  const k = key ?? "-";
  if (type === "lane.start") return `lane-start:${k}:${now}`;
  if (type === "lane.recover") return `recover:${k}:${now}`;
  return `${type}:${k}:${now}:${n}`;
};

/** A query the runner answered with `ok: false` (the facade maps it to `LaneOpsError("LANE_OP_FAILED")`). */
export class QueryFailed extends Error {
  readonly code = "LANE_OP_FAILED";
  constructor(readonly label: string, detail: string) {
    super(detail);
    this.name = "QueryFailed";
  }
}

export type Timers = { readonly set: (fn: () => void, ms: number) => unknown; readonly clear: (handle: unknown) => void };

export const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The durable record of commands sent and not yet answered (hub.ts `runner_attempts`), so a supervisor back from a
 * restart can read them back (durability.ts `settleAttempted`). Only the types in `ATTEMPT_TYPES` are recorded.
 */
export type AttemptLog = {
  readonly record: (label: string, type: DurableCommandType, cmdId: string, key: string | undefined, body: object) => void;
  readonly settle: (label: string, cmdId: string) => void;
};

/** The commands whose loss a restart has to read back: a `lane.start` with no answer leaves a lane with no pane. */
const ATTEMPT_TYPES: ReadonlySet<DurableCommandType> = new Set(["lane.start"]);

export type RunnerCallsDeps = {
  readonly accept: Pick<RunnerAccept, "command" | "control" | "connected"> & Partial<Pick<RunnerAccept,
    "status" | "laneAnswerSupported" | "laneConversationSupported" | "laneConversationStreamSupported" | "laneConversationToolStatusSupported"
    | "laneConversationToolTitleSupported" | "laneConversationToolProgressSupported" | "laneConversationEntryTimeSupported"
    | "laneConversationThinkingTimeSupported" | "laneConversationStatusSupported" | "laneConversationLiveThoughtSupported"
    | "laneConversationThinkingTextSupported" | "laneConversationOlderSupported" | "lanePromptAnswerSupported"
    | "laneQuestionResponseSupported" | "laneQuestionDismissSupported" | "laneDirSupported" | "laneToolOutputSupported" | "laneCommandsSupported"
    | "laneSessionForkSupported" | "laneConversationForkSupported" | "laneKeepOutputSupported"
    | "laneOwnerInputSupported" | "laneSessionsSupported" | "laneConversationSessionSupported"
    | "laneConversationAllSessionsSupported" | "laneOutputsSupported">>;
  readonly attempts?: AttemptLog;
  /** The proto the label said hello with (hub row), undefined when unknown. */
  readonly proto: (label: string) => number | undefined;
  readonly now: () => number;
  readonly timers: Timers;
  readonly log: (line: string) => void;
};

type Waiter<V> = { readonly label: string; readonly resolve: (value: V) => void; readonly reject: (error: Error) => void; timer: unknown };
type CmdResultBody = { readonly cmdId: string; readonly state: "verified" | "failed" | "ambiguous"; readonly detail: string; readonly result?: unknown };
type QueryAnswer = RunnerControl<"q.result">["body"];

const LATE_REMEMBERED = 1000;

export class RunnerCalls implements RunnerCall {
  private readonly cmdWaiters = new Map<string, Set<Waiter<CmdResultBody>>>();
  private readonly queryWaiters = new Map<string, Set<Waiter<QueryAnswer>>>();
  /** `cmd.status` waiters by `<label> <cmdId>`. */
  private readonly statusWaiters = new Map<string, Set<Waiter<CommandStatusState>>>();
  private readonly late = new Set<string>();
  private n = 0;

  constructor(private readonly deps: RunnerCallsDeps) {}

  private wait<V>(map: Map<string, Set<Waiter<V>>>, key: string, label: string, timeoutMs: number, timeout: () => Error): Promise<V> {
    return new Promise<V>((resolve, reject) => {
      const waiter: Waiter<V> = { label, resolve, reject, timer: undefined };
      const waiters = map.get(key) ?? new Set<Waiter<V>>();
      waiters.add(waiter);
      map.set(key, waiters);
      waiter.timer = this.deps.timers.set(() => {
        this.dropWaiter(map, key, waiter);
        reject(timeout());
      }, timeoutMs);
    });
  }

  connected(label: string): boolean {
    return this.deps.accept.connected(label);
  }

  /** Whether the label's live connection announced `lane-answer-v1` (`RunnerAccept.laneAnswerSupported`); false without one. */
  laneAnswerSupported(label: string): boolean {
    return this.deps.accept.laneAnswerSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-v1` (`RunnerAccept`'s check of it). */
  laneConversationSupported(label: string): boolean {
    return this.deps.accept.laneConversationSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-stream-v1` (`RunnerAccept`'s check of it). */
  laneConversationStreamSupported(label: string): boolean {
    return this.deps.accept.laneConversationStreamSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-tool-status-v1` (`RunnerAccept`'s check). */
  laneConversationToolStatusSupported(label: string): boolean {
    return this.deps.accept.laneConversationToolStatusSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-tool-title-v1` (`RunnerAccept`'s check). */
  laneConversationToolTitleSupported(label: string): boolean {
    return this.deps.accept.laneConversationToolTitleSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-tool-progress-v1` (`RunnerAccept`'s check). */
  laneConversationToolProgressSupported(label: string): boolean {
    return this.deps.accept.laneConversationToolProgressSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-entry-time-v1` (`RunnerAccept`'s check). */
  laneConversationEntryTimeSupported(label: string): boolean {
    return this.deps.accept.laneConversationEntryTimeSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-thinking-time-v1` (`RunnerAccept`'s check). */
  laneConversationThinkingTimeSupported(label: string): boolean {
    return this.deps.accept.laneConversationThinkingTimeSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-status-v1` (`RunnerAccept`'s check). */
  laneConversationStatusSupported(label: string): boolean {
    return this.deps.accept.laneConversationStatusSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-live-thought-v1` (`RunnerAccept`'s check). */
  laneConversationLiveThoughtSupported(label: string): boolean {
    return this.deps.accept.laneConversationLiveThoughtSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-thinking-text-v1` (`RunnerAccept`'s check). */
  laneConversationThinkingTextSupported(label: string): boolean {
    return this.deps.accept.laneConversationThinkingTextSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-older-v1` (`RunnerAccept`'s check). */
  laneConversationOlderSupported(label: string): boolean {
    return this.deps.accept.laneConversationOlderSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-conversation-fork-v1` (`RunnerAccept`'s check). */
  laneConversationForkSupported(label: string): boolean {
    return this.deps.accept.laneConversationForkSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-tool-output-v1` (`RunnerAccept`'s check). */
  laneToolOutputSupported(label: string): boolean {
    return this.deps.accept.laneToolOutputSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-prompt-answer-v1` (`RunnerAccept`'s check). */
  lanePromptAnswerSupported(label: string): boolean {
    return this.deps.accept.lanePromptAnswerSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-dir-v1` (`RunnerAccept`'s check). */
  laneDirSupported(label: string): boolean {
    return this.deps.accept.laneDirSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-commands-v1` (`RunnerAccept`'s check). */
  laneCommandsSupported(label: string): boolean {
    return this.deps.accept.laneCommandsSupported?.(label) ?? false;
  }

  /** Whether the label's live connection announced `lane-session-fork-v1` (`RunnerAccept`'s check). */
  laneSessionForkSupported(label: string): boolean {
    return this.deps.accept.laneSessionForkSupported?.(label) ?? false;
  }

  private gate(label: string, type: DurableCommandType | QueryType): void {
    if (!this.deps.accept.connected(label)) throw new RunnerUnavailable(label, "disconnected", `no admitted connection for ${type}`);
    // A known proto was admitted (at least MIN_PROTO), which carries every type; only lane files fail closed on an unknown one.
    if (isFileOperation(type) && this.deps.proto(label) === undefined) {
      throw new RunnerUnavailable(label, "outdated", "lane files need the runner's proto (unknown); wait for its hello and retry");
    }
  }

  /** Refuses `what` (a web-manual start or terminal attestation) to a runner older than WEB_MANUAL_PROTO, or of unknown proto. */
  private gateWebManual(label: string, what: string): void {
    const proto = this.deps.proto(label);
    if ((proto ?? 0) < WEB_MANUAL_PROTO) {
      throw new RunnerUnavailable(label, "outdated", `${what} needs proto ${WEB_MANUAL_PROTO}, the runner speaks ${proto ?? "an unknown one"}`);
    }
  }

  async call<T extends DurableCommandType>(
    label: string, type: T, body: Omit<SupervisorCommandBodies[T], "cmdId">, opts: CallOptions = {},
  ): Promise<CallResult<CommandResults[T]>> {
    this.gate(label, type);
    // Never downgrade: an older runner would drop the mark and start an automated lane.
    if (type === "lane.start" && (body as Omit<SupervisorCommandBodies["lane.start"], "cmdId">).webManual === true) this.gateWebManual(label, "a web-manual lane.start");
    // An older runner refuses a lane.send with `answer`; without it the runner steers the text, the fallback anyway.
    const send = body as Omit<SupervisorCommandBodies["lane.send"], "cmdId">;
    // A dismissal is dropped for a runner that cannot dismiss: its steered text then settles the question.
    const takes = send.answer?.cancelled === true ? this.deps.accept.laneQuestionDismissSupported : this.deps.accept.laneQuestionResponseSupported;
    if (type === "lane.send" && send.answer !== undefined && !(takes?.(label) ?? false)) {
      const feature = send.answer.cancelled === true ? LANE_QUESTION_DISMISS_FEATURE : LANE_QUESTION_RESPONSE_FEATURE;
      this.deps.log(`RUNNER_ANSWER_DROPPED runner=${label} lane=${send.key ?? "-"} feature=${feature}: the runner did not announce it; the text is steered instead`);
      const { answer: _dropped, ...rest } = send;
      body = rest as unknown as typeof body;
    }
    if (type === "lane.send" && send.command && !this.laneCommandsSupported(label)) {
      const { command: _dropped, ...rest } = body as typeof send;
      body = rest as unknown as typeof body;
    }
    const close = body as Omit<SupervisorCommandBodies["lane.close"], "cmdId">;
    // Closing matters more than the output directory, which an older runner deletes at every close.
    if (type === "lane.close" && close.keepOutput && !(this.deps.accept.laneKeepOutputSupported?.(label) ?? false)) {
      this.deps.log(`RUNNER_KEEP_OUTPUT_DROPPED runner=${label} lane=${close.key} feature=${LANE_KEEP_OUTPUT_FEATURE}: the runner did not announce it, so it deletes the lane's output directory`);
      const { keepOutput: _dropped, ...rest } = close;
      body = rest as unknown as typeof body;
    }
    // Never dropped: without the field the runner would refuse the owner as it refuses automated input.
    if ((type === "lane.send" || type === "lane.answer" || type === "lane.attach") && (body as { readonly owner?: boolean }).owner && !(this.deps.accept.laneOwnerInputSupported?.(label) ?? false)) {
      throw new RunnerUnavailable(label, "outdated", `the owner's input to a web-manual lane needs a runner that announces ${LANE_OWNER_INPUT_FEATURE}; update the runner, or type in the lane's terminal`);
    }
    if (type === "lane.answer" && !this.lanePromptAnswerSupported(label)) {
      throw new RunnerUnavailable(label, "outdated", "lane.answer needs a runner that announces lane-prompt-answer-v1");
    }
    this.n += 1;
    const cmdId = opts.cmdId ?? newCmdId(type, (body as { key?: string }).key, this.deps.now(), this.n);
    if (type === "lane.start" || type === "lane.recover") checkLaneFilesBody((body as { key?: string }).key!, { ...body, cmdId });
    const timeoutMs = opts.timeoutMs ?? COMMAND_TIMEOUTS[type] ?? CALL_TIMEOUT_MS;
    const key = (body as { key?: string }).key;
    const recorded = ATTEMPT_TYPES.has(type) && this.deps.attempts !== undefined;
    // Recorded before the waiter exists: a failed write throws with no waiter or timer left behind.
    if (recorded) this.deps.attempts?.record(label, type, cmdId, key, body);
    const answer = this.wait(this.cmdWaiters, cmdId, label, timeoutMs,
      () => new RunnerUnavailable(label, "timeout", `no cmd.result for ${type} ${cmdId} within ${timeoutMs} ms`));
    let sent;
    try { sent = this.deps.accept.command(label, type, { ...body, cmdId } as SupervisorCommandBodies[T]); }
    catch (e) {
      if (recorded) this.deps.attempts?.settle(label, cmdId);
      this.rejectCmd(cmdId, label, e instanceof Error ? e : new Error(String(e)));
      return answer.then(() => { throw e; });
    }
    if (sent === undefined) {
      if (recorded) this.deps.attempts?.settle(label, cmdId);
      this.rejectCmd(cmdId, label, new RunnerUnavailable(label, "disconnected", `${type} was not sent`));
      return answer.then(() => { throw new RunnerUnavailable(label, "disconnected", `${type} was not sent`); });
    }
    const outcome = await answer;
    if (outcome.state === "verified") return { cmdId, state: "verified", detail: outcome.detail, result: (outcome.result ?? {}) as CommandResults[T] };
    return { cmdId, state: outcome.state, detail: outcome.detail };
  }

  async query<T extends QueryType>(label: string, type: T, body: Omit<QueryBodies[T], "qid">, opts: { readonly timeoutMs?: number } = {}): Promise<QueryResults[T]> {
    this.gate(label, type);
    if (type === "q.screen" && (body as Omit<QueryBodies["q.screen"], "qid">).source === "styled" && (this.deps.proto(label) ?? 0) < STYLED_SCREEN_PROTO) {
      throw new RunnerUnavailable(label, "outdated", `a styled screen needs proto ${STYLED_SCREEN_PROTO}, the runner speaks ${this.deps.proto(label) ?? "an unknown one"}`);
    }
    if (type === "q.lane.web-terminal") this.gateWebManual(label, "q.lane.web-terminal");
    if (type === "q.lane.dag" && (this.deps.proto(label) ?? 0) < LANE_DAG_PROTO) {
      throw new RunnerUnavailable(label, "outdated", `q.lane.dag needs proto ${LANE_DAG_PROTO}, the runner speaks ${this.deps.proto(label) ?? "an unknown one"}`);
    }
    if (type === "q.lane.conversation" && !this.laneConversationSupported(label)) {
      throw new RunnerUnavailable(label, "outdated", "q.lane.conversation needs a runner that announces lane-conversation-v1");
    }
    if (type === "q.lane.conversation" && "before" in body && !this.laneConversationOlderSupported(label)) {
      throw new RunnerUnavailable(label, "outdated", "a q.lane.conversation page needs a runner that announces lane-conversation-older-v1");
    }
    if (type === "q.lane.tool-output" && !this.laneToolOutputSupported(label)) {
      throw new RunnerUnavailable(label, "outdated", "q.lane.tool-output needs a runner that announces lane-tool-output-v1");
    }
    if ((type === "q.lane.sessions" || (type === "q.lane.conversation" && "session" in body))
      && !(this.deps.accept.laneSessionsSupported?.(label) ?? false)) {
      throw new RunnerUnavailable(label, "outdated", "a lane's sessions need a runner that announces lane-sessions-v1");
    }
    if (type === "q.lane.outputs" && !(this.deps.accept.laneOutputsSupported?.(label) ?? false)) {
      throw new RunnerUnavailable(label, "outdated", "q.lane.outputs needs a runner that announces lane-outputs-v1");
    }
    const allSessions = this.deps.accept.laneConversationAllSessionsSupported?.(label) ?? false;
    if (!allSessions && ((type === "q.lane.conversation" && "visit" in body) || (type === "q.lane.tool-output" && "session" in body))) {
      throw new RunnerUnavailable(label, "outdated", "a lane's earlier sessions need a runner that announces lane-conversation-all-sessions-v1");
    }
    if (type === "q.lane.dir" && !this.laneDirSupported(label)) {
      throw new RunnerUnavailable(label, "outdated", "q.lane.dir needs a runner that announces lane-dir-v1");
    }
    if (type === "q.lane.commands" && !this.laneCommandsSupported(label)) {
      throw new RunnerUnavailable(label, "outdated", "q.lane.commands needs a runner that announces lane-commands-v1");
    }
    // A conversation cursor goes only to a connection that announced the stream now, and only then waits for a held
    // answer; an older runner reads at once without it. The asks for tool statuses, titles and progress and for entry
    // and thinking times, for the session's status line, for the time the message being written thought, for what the
    // assistant thought, for older pages, for outputs on demand and for whether the session can be forked go only to a
    // connection that announced them, as an older runner's schema refuses the fields.
    let held = false;
    let sending: object = body;
    if (type === "q.lane.conversation" && "after" in body) {
      if (this.laneConversationStreamSupported(label)) held = true;
      else {
        const { after: _after, ...rest } = body;
        sending = rest;
      }
    }
    if (type === "q.lane.conversation" && "toolStatus" in sending && !this.laneConversationToolStatusSupported(label)) {
      const { toolStatus: _toolStatus, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "toolTitle" in sending && !this.laneConversationToolTitleSupported(label)) {
      const { toolTitle: _toolTitle, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "toolProgress" in sending && !this.laneConversationToolProgressSupported(label)) {
      const { toolProgress: _toolProgress, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "entryTime" in sending && !this.laneConversationEntryTimeSupported(label)) {
      const { entryTime: _entryTime, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "thinkingTime" in sending && !this.laneConversationThinkingTimeSupported(label)) {
      const { thinkingTime: _thinkingTime, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "sessionStatus" in sending && !this.laneConversationStatusSupported(label)) {
      const { sessionStatus: _sessionStatus, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "liveThought" in sending && !this.laneConversationLiveThoughtSupported(label)) {
      const { liveThought: _liveThought, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "thinkingText" in sending
      && !this.laneConversationThinkingTextSupported(label)) {
      const { thinkingText: _thinkingText, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "olderPages" in sending && !this.laneConversationOlderSupported(label)) {
      const { olderPages: _olderPages, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "outputOnDemand" in sending && !this.laneToolOutputSupported(label)) {
      const { outputOnDemand: _outputOnDemand, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "forkSource" in sending && !this.laneConversationForkSupported(label)) {
      const { forkSource: _forkSource, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "sessionId" in sending
      && !(this.deps.accept.laneConversationSessionSupported?.(label) ?? false)) {
      const { sessionId: _sessionId, ...rest } = sending;
      sending = rest;
    }
    if (type === "q.lane.conversation" && "allSessions" in sending && !allSessions) {
      const { allSessions: _allSessions, ...rest } = sending;
      sending = rest;
    }
    this.n += 1;
    const qid = `q:${this.deps.now()}:${this.n}`;
    const timeoutMs = opts.timeoutMs ?? (held ? LANE_CONVERSATION_HELD_TIMEOUT_MS : QUERY_TIMEOUTS[type] ?? QUERY_TIMEOUT_MS);
    const answer = this.wait(this.queryWaiters, qid, label, timeoutMs,
      () => new RunnerUnavailable(label, "timeout", `no q.result for ${type} ${qid} within ${timeoutMs} ms`));
    let sent;
    try { sent = this.deps.accept.control(label, type, { ...sending, qid } as QueryBodies[T]); }
    catch (e) {
      for (const waiter of [...(this.queryWaiters.get(qid) ?? [])]) this.dropWaiter(this.queryWaiters, qid, waiter);
      throw e;
    }
    if (!sent) {
      for (const waiter of [...(this.queryWaiters.get(qid) ?? [])]) this.dropWaiter(this.queryWaiters, qid, waiter);
      answer.catch(() => undefined);
      throw new RunnerUnavailable(label, "disconnected", `${type} was not sent`);
    }
    const result = await answer;
    if (!result.ok) throw new QueryFailed(label, result.detail);
    return result.result as unknown as QueryResults[T];
  }

  /**
   * Asks `label` what it knows of `cmdId` (`cmd.status`). Throws RunnerUnavailable when it is not connected, its
   * connection drops before the answer, or it does not answer within `timeoutMs`.
   */
  async status(label: string, cmdId: string, timeoutMs = QUERY_TIMEOUT_MS): Promise<CommandStatusState> {
    if (!this.deps.accept.connected(label) || !this.deps.accept.status) throw new RunnerUnavailable(label, "disconnected", `no admitted connection for cmd.status ${cmdId}`);
    const id = `${label} ${cmdId}`;
    const answer = this.wait(this.statusWaiters, id, label, timeoutMs,
      () => new RunnerUnavailable(label, "timeout", `no cmd.status.result for ${cmdId} within ${timeoutMs} ms`));
    if (!this.deps.accept.status(label, cmdId)) {
      for (const waiter of [...(this.statusWaiters.get(id) ?? [])]) this.dropWaiter(this.statusWaiters, id, waiter);
      answer.catch(() => undefined);
      throw new RunnerUnavailable(label, "disconnected", `cmd.status ${cmdId} was not sent`);
    }
    return answer;
  }

  /** Hub hook: a received `cmd.status.result`. */
  onStatus(label: string, frame: RunnerControl<"cmd.status.result">): void {
    const id = `${label} ${frame.body.cmdId}`;
    const waiters = [...(this.statusWaiters.get(id) ?? [])];
    if (!waiters.length) return this.noteLate(`status=${frame.body.cmdId}`, label);
    for (const waiter of waiters) {
      this.dropWaiter(this.statusWaiters, id, waiter);
      waiter.resolve(frame.body.state);
    }
  }

  /**
   * Hub hook: resolves the waiters of a committed `cmd.result` and settles its attempt record; a result nobody waits
   * for is logged `RUNNER_CALL_LATE cmdId=` once.
   */
  onEvent(label: string, frame: AnyRunnerEvent): void {
    if (frame.type !== "cmd.result") return;
    const body = frame.body as CmdResultBody;
    this.deps.attempts?.settle(label, body.cmdId);
    const waiters = [...(this.cmdWaiters.get(body.cmdId) ?? [])].filter((w) => w.label === label);
    if (!waiters.length) return this.noteLate(`cmdId=${body.cmdId}`, label);
    for (const waiter of waiters) {
      this.dropWaiter(this.cmdWaiters, body.cmdId, waiter);
      waiter.resolve(body);
    }
  }

  /** Hub hook: a received `q.result`. */
  onControl(label: string, frame: RunnerControl<"q.result">): void {
    const waiters = [...(this.queryWaiters.get(frame.body.qid) ?? [])].filter((waiter) => waiter.label === label);
    if (!waiters.length) return this.noteLate(`qid=${frame.body.qid}`, label);
    for (const waiter of waiters) {
      this.dropWaiter(this.queryWaiters, frame.body.qid, waiter);
      waiter.resolve(frame.body);
    }
  }

  /** Rejects every pending query of `label`; pending calls keep waiting for the replayed result until their timeout. */
  disconnected(label: string): void {
    for (const [qid, waiters] of [...this.queryWaiters]) {
      for (const waiter of [...waiters]) {
        if (waiter.label !== label) continue;
        this.dropWaiter(this.queryWaiters, qid, waiter);
        waiter.reject(new RunnerUnavailable(label, "disconnected", "connection lost before q.result"));
      }
    }
    for (const [id, set] of [...this.statusWaiters]) {
      for (const waiter of [...set]) {
        if (waiter.label !== label) continue;
        this.dropWaiter(this.statusWaiters, id, waiter);
        waiter.reject(new RunnerUnavailable(label, "disconnected", "connection lost before cmd.status.result"));
      }
    }
  }

  pending(): number {
    let n = this.queryWaiters.size;
    for (const set of this.cmdWaiters.values()) n += set.size;
    for (const set of this.statusWaiters.values()) n += set.size;
    return n;
  }

  private dropWaiter<V>(map: Map<string, Set<Waiter<V>>>, key: string, waiter: Waiter<V>): void {
    this.deps.timers.clear(waiter.timer);
    const set = map.get(key);
    if (!set) return;
    set.delete(waiter);
    if (!set.size) map.delete(key);
  }

  private rejectCmd(cmdId: string, label: string, error: Error): void {
    for (const waiter of [...(this.cmdWaiters.get(cmdId) ?? [])]) {
      if (waiter.label !== label) continue;
      this.dropWaiter(this.cmdWaiters, cmdId, waiter);
      waiter.reject(error);
    }
  }

  private noteLate(what: string, label: string): void {
    if (this.late.has(what)) return;
    if (this.late.size >= LATE_REMEMBERED) this.late.delete(this.late.values().next().value as string);
    this.late.add(what);
    this.deps.log(`RUNNER_CALL_LATE ${what} runner=${label}`);
  }
}
