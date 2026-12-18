import { readdir, readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import type { ChatActivity, ChatActivityDoing } from "../../../../../../src/lib/api.ts";
import {
  LANE_CONVERSATION_FAILED_CALLS_MAX, LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_WAIT_MS,
} from "../../../../../../src/lib/lane-conversation.ts";
import { isRecord } from "../guards.ts";
import { activityStep, toolDoing } from "../lead-activity.ts";
import { realTimers, type Timers } from "./call.ts";
import { LineSplitter } from "./protocol.ts";

/**
 * Watching a lane's omo session live for the web app's Conversation tab (`q.lane.conversation` with `after`): the
 * lane's omo TUI serves a control endpoint on this host, authenticated by the secret file beside its socket, and an
 * observer subscribed to its one session gets the session's records as they happen, without attaching to it or
 * changing it.
 * Only a change counter, the text deltas of the message being written, the ids of the tool calls whose result was an
 * error, the output each running call has written so far (its newest LANE_CONVERSATION_OUTPUT_MAX characters), and
 * when the assistant started thinking while it thinks now are kept; the records, what it thinks, tool call arguments
 * and the secret never leave this module, and the ids leave the runner
 * only as the `failed` marks and `progress` of the entries they answer (omo-read.ts).
 */

/** The records that change what the tab shows at once; text deltas and tool progress are batched (`TEXT_BATCH_MS`). */
const changes = ["agent_start", "message_end", "tool_execution_start", "tool_execution_end", "turn_end", "agent_end"];
/**
 * How long text deltas and tool progress gather before held readers wake: each wake costs the runner an `omo thread
 * read`, so a message being written or a command's output is re-read about twice a second rather than per update.
 */
const TEXT_BATCH_MS = 500;
const mirror = ["message_update", "tool_execution_update", ...changes];
/** The most running calls whose progress is kept; past it the oldest updated is dropped. */
const PROGRESS_CALLS_MAX = 32;

/** What the watch reaches outside itself, injected by tests: the agent dir, its files, sockets, timers and clock. */
export type OmoWatchDeps = {
  readonly timers?: Timers;
  /** The time in milliseconds a thinking run is measured by; `Date.now` by default. */
  readonly now?: () => number;
  readonly agentDir?: string;
  readonly list?: (dir: string) => Promise<string[]>;
  readonly read?: (file: string) => Promise<Buffer>;
  readonly connect?: (path: string) => Socket;
};

/**
 * `failed`: the ids of the calls seen ending in an error, the newest LANE_CONVERSATION_FAILED_CALLS_MAX. `progress`:
 * the output each running call has written so far by its id, the newest LANE_CONVERSATION_OUTPUT_MAX characters of it.
 * `thinking`: how long the assistant has been thinking when the reader woke, in milliseconds, only while it thinks.
 */
type Snapshot = {
  readonly version: number; readonly live?: string; readonly failed: ReadonlySet<string>;
  readonly progress: ReadonlyMap<string, string>; readonly thinking?: number;
  readonly activity?: ChatActivity;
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
  private busy = false;
  private step: string | null = null;
  private readonly running = new Map<string, ChatActivityDoing>();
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
      accept: (socket) => generation === this.generation && this.accept(socket),
      record: (row) => this.record(row),
    };
    await Promise.allSettled(Array.from(paths, (path) => probe(this.deps, path, observer)));
    if (this.stopped || this.socket || generation !== this.generation) return;
    // A lane with no terminal should cost nothing between plain reads. Retry only a lost subscription.
    if (generation === 1) return this.expire();
    this.notify();
    this.retry = this.timers.set(() => { void this.discover(); }, 2_000);
  }

  private accept(socket: Socket): boolean {
    if (this.stopped || this.socket) return false;
    this.socket = socket;
    socket.once("close", () => {
      if (this.stopped) return;
      this.socket = undefined;
      this.resetAgent(false);
      this.version++;
      this.clearBatch();
      void this.discover();
    });
    this.notify();
    return true;
  }

  /** No work survives the agent or the connection that observed it. */
  private resetAgent(busy: boolean): void {
    this.busy = busy;
    this.step = null;
    this.running.clear();
    this.text = "";
    this.progress.clear();
    this.thinkingSince = undefined;
  }

  private record(row: Record<string, unknown>): void {
    if (row.type === "message_update") {
      const event = row.assistantMessageEvent;
      // A thinking run's start and end wake readers at once; its deltas, what it thinks, are never read.
      if (isRecord(event) && (event.type === "thinking_start" || event.type === "thinking_end")) {
        const since = event.type === "thinking_start" ? this.now() : undefined;
        if (since === undefined && this.thinkingSince === undefined) return;
        // An observer that joined mid-turn saw no agent_start: any sign of work says the agent works.
        if (since !== undefined) this.busy = true;
        this.thinkingSince = since;
        this.version++;
        this.notify();
        return;
      }
      if (!isRecord(event) || event.type !== "text_delta" || typeof event.delta !== "string" || !event.delta) return;
      this.text += event.delta.slice(0, LANE_CONVERSATION_TEXT_MAX - this.text.length);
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
    } else if (typeof row.type === "string" && changes.includes(row.type)) {
      if (row.type === "agent_start" || row.type === "agent_end") {
        this.resetAgent(row.type === "agent_start");
      } else if (row.type === "message_end" || row.type === "turn_end") {
        this.text = "";
        this.thinkingSince = undefined;
      } else if (row.type === "tool_execution_start" && typeof row.toolCallId === "string"
        && typeof row.toolName === "string") {
        this.busy = true;
        const doing = toolDoing(row.toolName, row.args);
        if (doing) this.running.set(row.toolCallId, doing);
      } else if (row.type === "tool_execution_end" && typeof row.toolCallId === "string") {
        this.progress.delete(row.toolCallId);
        this.running.delete(row.toolCallId);
        if (row.toolName === "todo" && row.isError === false) {
          // Only the marked line of the final list matters here, not the full phase tree the lane tab renders.
          const output = resultText(row.result);
          const list = output.slice(Math.max(0, output.lastIndexOf("\nActive phase ")));
          const marked = list.matchAll(/^    - \[ \] (.+) \(in progress\)$/gm);
          this.step = activityStep(Array.from(marked).at(-1)?.[1] ?? "");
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
        if (!this.readers.size && !this.stopped) this.idle = this.timers.set(this.expire, 60_000);
        const live = this.text.replace(/[\uD800-\uDBFF]$/, "");
        const thinking = this.thinkingSince === undefined ? {} : { thinking: Math.max(0, this.now() - this.thinkingSince) };
        const doing = [...this.running.values()].at(-1) ??
          (this.thinkingSince !== undefined ? "thinking" : this.text ? "writing" : "working");
        resolve(this.socket ? {
          version: this.version, ...(live ? { live } : {}), failed: new Set(this.failed), progress: new Map(this.progress),
          ...thinking, ...(this.busy ? { activity: { doing, step: this.step } } : {}),
        } : undefined);
      };
      const deadline = this.timers.set(finish, ms);
      this.readers.add(finish);
      if (this.socket ? after !== this.version : this.retry !== undefined) finish();
    });
  }

  close(): void {
    this.stopped = true;
    this.timers.clear(this.idle);
    this.timers.clear(this.retry);
    this.socket?.destroy();
    this.socket = undefined;
    this.notify();
  }
}

/** Shares a session across tabs and successive polls. Unavailable observers leave the plain thread read intact. */
export class OmoWatch {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: OmoWatchDeps = {}) {}

  wait(id: string, after?: number, ms = LANE_CONVERSATION_WAIT_MS): Promise<Snapshot | undefined> {
    let session = this.sessions.get(id);
    if (!session) {
      session = new Session(id, this.deps, () => {
        this.sessions.get(id)?.close();
        this.sessions.delete(id);
      });
      this.sessions.set(id, session);
    }
    return session.wait(after, ms);
  }

  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}

/** Long socket paths move to a private temporary directory, so consult the registry as well as rpc/tui. */
const endpoints = async (deps: OmoWatchDeps): Promise<Set<string>> => {
  const root = deps.agentDir ?? (process.env.OMO_CODING_AGENT_DIR || join(homedir(), ".omo", "agent"));
  const tui = join(root, "rpc", "tui");
  const registry = join(root, "rpc-host-daemon");
  const list = deps.list ?? readdir;
  const [files, dirs] = await Promise.all([list(tui).catch(() => []), list(registry).catch(() => [])]);
  const paths = new Set(files.filter((name) => name.endsWith(".sock")).map((name) => join(tui, name)));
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

type Observer = {
  readonly id: string;
  readonly accept: (socket: Socket) => boolean;
  readonly record: (row: Record<string, unknown>) => void;
};

/** Authenticate before sending any lines. Only a confirmed observer ever receives mirrored records. */
const probe = async (deps: OmoWatchDeps, path: string, observer: Observer): Promise<void> => {
  const secret = await (deps.read ?? readFile)(`${path}.secret`);
  if (secret.length !== 32) return;
  const socket = (deps.connect ?? createConnection)(path);
  const lines = new LineSplitter();
  const send = (id: string, type: string, options = {}) => socket.write(`${JSON.stringify({ id, type, ...options })}\n`);
  const subscribe = (all: boolean) => send(all ? "all" : "s", "subscribe_sessions", {
    observe: true, sessions: { ids: [observer.id] }, mirror: all ? "all" : mirror,
  });
  let phase = "p";
  const matches = (row: unknown) => isRecord(row) && row.sessionId === observer.id;
  return new Promise<void>((resolve) => {
    const deadline = setTimeout(() => socket.destroy(), 1_500);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { clearTimeout(deadline); resolve(); });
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
            if (!Array.isArray(data.snapshot) || !data.snapshot.some(matches) || !observer.accept(socket)) {
              return socket.destroy();
            }
            phase = "live";
            clearTimeout(deadline);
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
