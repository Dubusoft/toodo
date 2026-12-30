import { existsSync, readFileSync } from "node:fs";

import type { DoriConfig } from "./config.ts";
import { eventKind } from "./event-policy.ts";
import { sessionDirFor } from "./session-id.ts";
import type { JournalStore } from "./store.ts";
import type { Tunables } from "./tunables.ts";

/**
 * Lead wake metrics (design 1.7). A wake is a delivery that starts a lead turn: events appended for an idle warm lead,
 * or a confirmed cold start. Each wake records the kinds that caused it (`trigger`: its urgent events, else the overdue
 * digest ones) and every kind it carried. When the next wake starts, the open one is closed with its model calls: the
 * assistant records its lead session wrote since the wake.
 */
export type Wake = {
  readonly at: number;
  /** The lead session id, or its session file path when the warm lookup resolved one. */
  readonly session: string;
  readonly trigger: readonly string[];
  readonly kinds: Readonly<Record<string, number>>;
  /** Set when the wake is closed; absent while open, or when the session file could not be read. */
  readonly calls?: number;
  readonly closed?: true;
};

/** The trigger of a wake that carried no event (a lead restart by request, or to make owner messages readable). */
const RESTART_TRIGGER = "(restart)";

/**
 * Who a wake was for: `owner` (a person's message, its reminder, or an event-less restart), `lane` (lane work: reports,
 * panes, PRs, merges, waits, outcomes and decisions), or `noise` (everything else: host guard, runner links,
 * gateway, issues). A wake with several triggers counts for the first of owner, lane, noise that any of them names.
 */
export type WakeSource = "owner" | "lane" | "noise";
export const WAKE_SOURCES: readonly WakeSource[] = ["owner", "lane", "noise"];
const OWNER_EVENTS = new Set(["INBOUND", RESTART_TRIGGER]);
const LANE_EVENTS = new Set([
  "DEAD_PANE", "UNRECOGNISED_PANE", "IDLE-ESCALATE", "LAUNCH_READY", "WORKING-WHILE-PAUSED",
  "WAIT_DONE", "WAIT_DONE_DIGEST", "WAIT_TIMEOUT", "WAIT_FAILED", "UNREPORTED", "UNRESOLVED", "CI_MERGED", "CI_CONFLICT", "GH_PR",
  "MERGE_UNVERIFIED", "MERGE_STALLED", "MERGE_VERIFIED", "CI_FOLLOW_STUCK", "RUNNER_LANE_DEAD", "RUNNER_LAUNCH_FAILED", "RUNNER_RECOVER_FAILED",
  "AUTOPILOT_LANE_FAILED", "AUTOPILOT_LANE_DONE",
  "OWNER_DECISION_ANSWERED", "OWNER_DECISION_OPENED", "OWNER_DECISION_STUCK", "OWNER_DECISION_THREAD_GONE",
]);

export const wakeSource = (trigger: readonly string[]): WakeSource => {
  const names = trigger.map((kind) => kind.split(" ", 1)[0] as string);
  if (names.some((name) => OWNER_EVENTS.has(name))) return "owner";
  if (names.some((name) => name.startsWith("LANE_") || LANE_EVENTS.has(name))) return "lane";
  return "noise";
};

type SessionRecord = { readonly type?: unknown; readonly message?: { readonly role?: unknown; readonly content?: unknown } };

/**
 * The timestamped records of an omo session file whose raw line passes `keep` (a cheap substring prefilter), with the
 * time they were written; lines that do not parse are skipped.
 */
function* sessionRecords(file: string, keep: (line: string) => boolean): Generator<{ readonly at: number; readonly line: string; readonly record: SessionRecord }> {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!keep(line)) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    const record = entry as (SessionRecord & { readonly timestamp?: unknown }) | null;
    if (typeof record?.timestamp !== "string") continue;
    yield { at: Date.parse(record.timestamp), line, record };
  }
}

const isAssistant = (record: SessionRecord): boolean => record.type === "message" && record.message?.role === "assistant";

/** Assistant records (model calls) in an omo session file at or after `since`. */
const callsSince = (file: string, since: number): number => {
  let calls = 0;
  for (const { at, record } of sessionRecords(file, (line) => line.includes('"assistant"'))) if (isAssistant(record) && at >= since) calls++;
  return calls;
};

/**
 * The Toodo MCP tools that read task state, as the lead calls them directly, as `tool.<name>(` inside an eval cell, or
 * through its own raw helper, `mcp("<tool>", ...)`, in eval code.
 */
const TOODO_READ_TOOLS = new Set(["mcp_toodo_get_task", "mcp_toodo_get_task_context", "mcp_toodo_list_tasks", "mcp_toodo_search_tasks", "mcp_toodo_current_task"]);
const TOODO_READ_IN_CODE = /\btool\.mcp_toodo_(?:get_task(?:_context)?|list_tasks|search_tasks|current_task)\s*\(|\bmcp\(\s*(['"`])(?:get_task(?:_context)?|list_tasks|search_tasks|current_task)\1/;

const readsToodo = (item: unknown): boolean => {
  const call = item as { type?: unknown; name?: unknown; arguments?: { code?: unknown } } | null;
  if (call?.type !== "toolCall" || typeof call.name !== "string") return false;
  if (TOODO_READ_TOOLS.has(call.name)) return true;
  return call.name === "eval" && typeof call.arguments?.code === "string" && TOODO_READ_IN_CODE.test(call.arguments.code);
};

/** Whether an assistant record of an omo session file at or after `since` calls a Toodo read tool (TOODO_READ_TOOLS), directly or through the raw `mcp("<tool>", ...)` helper in eval code. */
export const toodoReadSince = (file: string, since: number): boolean => {
  for (const { at, record } of sessionRecords(file, (line) => line.includes("mcp_toodo_") || line.includes("mcp("))) {
    if (!isAssistant(record) || !(at >= since)) continue;
    const content = record.message?.content;
    if (Array.isArray(content) && content.some(readsToodo)) return true;
  }
  return false;
};

/** The Toodo MCP tools that show a task's own record, and the one whose reply is the task the lead wrote. */
const TASK_BODY_TOOLS = new Set(["mcp_toodo_get_task", "mcp_toodo_get_task_context"]);
const TASK_CREATE_TOOL = "mcp_toodo_create_task";
const TASK_BODY_IN_CODE = /\bmcp\(\s*(['"`])get_task(?:_context)?\1/;

type ToolCall = { readonly name?: unknown; readonly arguments?: unknown; readonly status?: unknown };

const numbersIn = (value: unknown): number[] => (JSON.stringify(value ?? "").match(/\d+/g) ?? []).map(Number);

/**
 * The tasks whose record this omo session file shows as read: `get_task` or `get_task_context` answered for them,
 * called directly or in an eval cell (omo records a cell's own calls as the result's `nestedCalls`), or named in a cell
 * that reads through the raw `mcp("get_task", ...)` helper, whose calls omo does not see. A task `create_task` returned
 * counts too: the lead wrote it.
 */
export const tasksReadIn = (file: string): ReadonlySet<number> => {
  const read = new Set<number>();
  const calls = new Map<unknown, ToolCall>();
  for (const { record } of sessionRecords(file, (line) => line.includes('"toolCall"') || line.includes('"toolResult"'))) {
    const message = record.message as { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown; nestedCalls?: { calls?: unknown } } | undefined;
    if (isAssistant(record) && Array.isArray(message?.content)) {
      for (const item of message.content as (ToolCall & { type?: unknown; id?: unknown })[]) if (item?.type === "toolCall") calls.set(item.id, item);
    }
    if (message?.role !== "toolResult") continue;
    const call = calls.get(message.toolCallId);
    const nested = Array.isArray(message.nestedCalls?.calls) ? message.nestedCalls.calls as ToolCall[] : [];
    const answered = [...(call && message.isError !== true ? [call] : []), ...nested.filter((c) => c.status === "ok")];
    for (const { name, arguments: args } of answered) {
      const { id, code } = (args ?? {}) as { id?: unknown; code?: unknown };
      if (typeof name !== "string") continue;
      if (TASK_BODY_TOOLS.has(name)) read.add(Number(id));
      else if (name === TASK_CREATE_TOOL) for (const n of numbersIn(message.content)) read.add(n);
      else if (name === "eval" && typeof code === "string" && TASK_BODY_IN_CODE.test(code)) for (const n of numbersIn(code)) read.add(n);
    }
  }
  return read;
};

/** When the first record of an omo session file holding one of `needles` (not followed by a digit) was written. */
export const firstMentionAt = (file: string, needles: readonly string[]): number | undefined => {
  const mentions = (line: string): boolean => needles.some((needle) => {
    for (let i = line.indexOf(needle); i !== -1; i = line.indexOf(needle, i + 1)) if (!/\d/.test(line[i + needle.length] ?? "")) return true;
    return false;
  });
  for (const { at } of sessionRecords(file, mentions)) if (Number.isFinite(at)) return at;
  return undefined;
};

export class WakeMeter {
  constructor(private readonly store: JournalStore, private readonly deps: () => { readonly config: DoriConfig; readonly tunables: Tunables }, private readonly now: () => number) {}

  /**
   * Closes the open wake, then opens one for `events` handed to `session`, triggered by `trigger`. Called after the
   * delivery: a failure here is logged and never undoes or retries it.
   */
  record(session: string, events: readonly { readonly line: string }[], trigger: readonly { readonly line: string }[]): void {
    try { this.open(session, events, trigger); } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_WAKE_RECORD_FAILED ${session} ${e.message}`);
    }
  }

  /** Like record, for a turn started by a push pointer: `kinds` are the kinds the pointer named, each once per item. */
  recordKinds(session: string, kinds: readonly string[]): void {
    try { this.start(session, kinds, kinds); } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_WAKE_RECORD_FAILED ${session} ${e.message}`);
    }
  }

  private open(session: string, events: readonly { readonly line: string }[], trigger: readonly { readonly line: string }[]): void {
    const policy = this.deps().tunables.eventPolicy;
    this.start(session, events.map((event) => eventKind(event.line, policy)), trigger.map((event) => eventKind(event.line, policy)));
  }

  private start(session: string, carried: readonly string[], trigger: readonly string[]): void {
    const kinds: Record<string, number> = {};
    for (const kind of carried) kinds[kind] = (kinds[kind] ?? 0) + 1;
    const triggers = [...new Set(trigger)];
    this.close();
    this.store.recordWake({ at: this.now(), session, trigger: triggers.length ? triggers : [RESTART_TRIGGER], kinds });
  }

  private close(): void {
    const open = this.store.openWake();
    if (!open) return;
    let calls: number | undefined;
    try {
      const file = this.sessionFile(open.session);
      calls = file ? callsSince(file, open.at) : undefined;
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      console.error(`LEAD_WAKE_CALLS_UNREADABLE ${open.session} ${e.message}`);
    }
    this.store.closeWake(open.at, calls);
  }

  private sessionFile(session: string): string | undefined {
    if (session.includes("/")) return existsSync(session) ? session : undefined;
    const { config, tunables } = this.deps();
    const dir = sessionDirFor(tunables.sessionsDir, config.leadCwd);
    if (!existsSync(dir)) return undefined;
    return Array.from(new Bun.Glob(`*${session}.jsonl`).scanSync({ cwd: dir, absolute: true, onlyFiles: true }))
      .find((path) => path.endsWith(`_${session}.jsonl`) || path.endsWith(`/${session}.jsonl`));
  }
}
