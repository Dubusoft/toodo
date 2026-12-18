import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import {
  LANE_CONVERSATION_MAX_ENTRIES, LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_TITLE_MAX,
  type LaneConversation, type LaneConversationEntry,
} from "../../../../../../src/lib/lane-conversation.ts";
import type { Runner } from "../run.ts";
import { isLaneLaunchPrompt } from "./lane-launch.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";

/**
 * Reading a lane's omo session for the web app's Conversation tab (`q.lane.conversation`): `omo thread read` of the
 * newest window, sanitized here on the runner's host so only the user and assistant text and each tool call's name,
 * output and, when asked, one-line title and how long each assistant message thought ever leave it. The title is read
 * from a few descriptive arguments only (TITLE_KEYS); what the assistant thought, every other tool call argument, and
 * system items are dropped before anything is answered. `omo thread read` leaves out the messages delivered to the
 * session (`omo thread send`: the owner's and the lead's), so they are read from the tail of the session's JSONL file
 * and put back at their place in the window (`withDeliveries`).
 */

/** How long one `omo thread read` may take; like `omo thread send` (omo-send.ts OMO_SEND_TIMEOUT_MS). */
export const OMO_READ_TIMEOUT_MS = 10_000;
/**
 * The most bytes of items omo is asked for: the largest `--max-bytes` omo takes (1 MiB; more is refused as
 * `invalid_arguments`), far wider than its default 64KB window. omo counts the items' full content against it (images
 * and long tool results included), so a busy session's window holds a few dozen turns at this size and only a handful
 * at a fraction of it.
 */
export const OMO_READ_MAX_BYTES = 1_048_576;
/**
 * The most bytes the answer's JSON may take: the `q.result` frame around it must stay under MAX_FRAME_BYTES, so the
 * oldest entries are dropped past this (200 entries of 8000 characters each would not fit).
 */
export const CONVERSATION_MAX_BYTES = MAX_FRAME_BYTES - 64 * 1024;

/**
 * The most bytes read from the end of a session's JSONL file to find the deliveries in the window: several times
 * OMO_READ_MAX_BYTES, since the file also holds lines omo never answers (session bookkeeping, custom entries).
 */
export const SESSION_TAIL_MAX_BYTES = 8 * 1_048_576;

/**
 * `failed`: the ids of the tool calls a live watch saw end in an error (omo-watch.ts), whose entries say so. `titles`:
 * whether tool entries carry their call's one-line title (`toolTitle`); without it they are as they were before titles.
 * `runCwd`: where omo runs when the lane's `cwd` is gone (a closed lane's removed worktree); titles stay relative to
 * `cwd`. `transcript`: the tail of the session's JSONL file (`readSessionTail`), or undefined when it cannot be read;
 * without it the window has no deliveries. `progress`: the output so far of the calls a live watch sees running, by call
 * id (omo-watch.ts), which their entries carry while they wait for their result (`toolProgress`). `times`: whether
 * entries carry the time the session's file recorded their message (`entryTime`); without it they are as they were
 * before entry times. `thinking`: whether an assistant message that thought gives a `thinking` entry with how long
 * (`thinkingTime`); without it the window has none, as before thinking times.
 */
export type OmoReadInput = {
  readonly session: string; readonly cwd: string; readonly runCwd?: string; readonly failed?: ReadonlySet<string>;
  readonly titles?: boolean; readonly transcript?: () => Promise<string | undefined>;
  readonly progress?: ReadonlyMap<string, string>; readonly times?: boolean; readonly thinking?: boolean;
};

/**
 * One item of `omo thread read --json`: `content` is a JSON string (a string, or an array of blocks). `timestamp` is
 * never in omo's answer: `withDeliveries` sets it, when asked, to the `timestamp` of the session file's line the item
 * was placed at.
 */
export type OmoItem = { readonly role: string; readonly content: string; readonly timestamp?: string };

type Obj = Record<string, unknown>;
const record = (value: unknown): Obj | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Obj : undefined;

/** The first 16 hex digits of the SHA-256 of `parts` joined by NUL. */
const hash = (...parts: readonly string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);

/** Cuts `text` to `max` characters without splitting a surrogate pair. */
const cut = (text: string, max: number): { readonly text: string; readonly truncated: boolean } => {
  if (text.length <= max) return { text, truncated: false };
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return { text: text.slice(0, end), truncated: true };
};

/** An item's content as omo stored it: parsed JSON, or the raw string when it is not JSON. */
const parsed = (content: string): unknown => {
  try { return JSON.parse(content); } catch { return content; }
};

/** The joined `text` blocks of a block array, or the string itself; thinking, tool calls and other blocks add none. */
export const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap((block) => {
    const b = record(block);
    return b?.type === "text" && typeof b.text === "string" && b.text !== "" ? [b.text] : [];
  }).join("\n\n");
};

/**
 * How long an assistant message thought: the summed `endedAt - startedAt` (milliseconds, never negative) of its
 * thinking blocks that carry both as finite numbers, or undefined when it has none. Only the times are read, never the
 * thinking itself.
 */
const thinkingMsOf = (value: unknown): number | undefined => {
  if (!Array.isArray(value)) return undefined;
  let ms: number | undefined;
  for (const block of value) {
    const b = record(block);
    if (b?.type !== "thinking" || typeof b.startedAt !== "number" || typeof b.endedAt !== "number") continue;
    if (!Number.isFinite(b.startedAt) || !Number.isFinite(b.endedAt)) continue;
    ms = (ms ?? 0) + Math.max(0, b.endedAt - b.startedAt);
  }
  return ms;
};

/**
 * The arguments a tool call's title is read from, in order of preference: the first that holds a non-empty string
 * wins. They are the line a terminal shows for the call (an eval step's summary, a command, a file's path); no other
 * argument is ever read.
 */
const TITLE_KEYS = [
  "summary", "task_summary", "description", "command", "query", "url", "path", "file_path", "pattern", "objective",
  "task", "phase", "to", "op",
] as const;

/**
 * A tool call's one-line title from its `arguments`, or undefined when none of TITLE_KEYS holds text. A string `op` is
 * put before another key's value (a todo's `done X`), and a path inside the lane's `cwd` is shown relative to it. Runs
 * of whitespace become one space, and the line is cut to LANE_CONVERSATION_TITLE_MAX.
 */
export const titleOf = (args: Obj | undefined, cwd?: string): string | undefined => {
  if (!args) return undefined;
  const key = TITLE_KEYS.find((k) => typeof args[k] === "string" && args[k].trim() !== "");
  if (key === undefined) return undefined;
  const raw = args[key];
  if (typeof raw !== "string") return undefined;
  // Without a cwd the caller wants a public activity title. Never take a command or path, even a bare word,
  // and leave the full description for the caller to check before cutting it.
  if (cwd === undefined) {
    return key === "summary" || key === "task_summary" || key === "description" ? raw : undefined;
  }
  let value = raw;
  if ((key === "path" || key === "file_path") && cwd !== "" && isAbsolute(value)) {
    const inside = relative(cwd, value);
    if (inside !== "" && !inside.startsWith("..") && !isAbsolute(inside)) value = inside;
  }
  if (key !== "op" && typeof args.op === "string" && args.op.trim() !== "") value = `${args.op} ${value}`;
  const line = value.replace(/\s+/g, " ").trim();
  return line === "" ? undefined : cut(line, LANE_CONVERSATION_TITLE_MAX).text;
};

/**
 * The names and ids of an assistant message's tool calls, in order, and their titles when `titles` gives the lane's
 * cwd; no other argument is read. The id only finds a call's failure and never goes into an entry.
 */
const toolCallsOf = (
  value: unknown, titles: { readonly cwd: string } | undefined,
): { readonly name: string; readonly title?: string; readonly callId?: string }[] =>
  !Array.isArray(value) ? [] : value.flatMap((block) => {
    const b = record(block);
    if (b?.type !== "toolCall") return [];
    const title = titles ? titleOf(record(b.arguments), titles.cwd) : undefined;
    return [{
      name: typeof b.name === "string" ? b.name : "tool", ...(title !== undefined ? { title } : {}),
      ...(typeof b.id === "string" ? { callId: b.id } : {}),
    }];
  });

/** The JSON bytes one entry adds to the answer (its separating comma included). */
const entryBytes = (entry: LaneConversationEntry): number => Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;

/**
 * Sanitizes one window of omo items, oldest first, into conversation entries. User items (the delivered messages
 * `withDeliveries` put back among them too) give their text, except the lane's launch prompt (`isLaneLaunchPrompt`,
 * matched on its full text before any cut), which gives no entry; assistant items their joined text blocks and one
 * `tool` entry per tool call (its name, and its title when `titles` gives the lane's cwd); each tool item's text is
 * the output of the next unanswered call of the assistant message before it, in order, so a call without one yet has
 * output null and carries its call's output so far from `progress`, if any. A tool entry whose output came is marked
 * `failed` when its call's id is in `failed`, and never carries progress. With `thinking`, an assistant item whose
 * thinking blocks carry their start and end times first gives one `thinking` entry with how long they took
 * (`thinkingMsOf`), its id hashing the item's id and `thinking`. System items, what the thinking blocks say, and tool
 * call arguments other than the title's are dropped. An entry's id hashes its item's role, raw content, and how many
 * identical items came earlier in the window, so the same item keeps its id in an overlapping window; a tool entry's id
 * hashes its assistant item's id and the call's index. An item with a `timestamp` gives its entries, its tool entries
 * included, that time as `at` (milliseconds since the epoch); an item without one gives none.
 * Only the newest LANE_CONVERSATION_MAX_ENTRIES entries that fit CONVERSATION_MAX_BYTES are kept; `more` says older ones
 * exist (in the session or dropped here).
 */
export const sanitizeConversation = (
  items: readonly OmoItem[], truncated: boolean, state: string | null, failed: ReadonlySet<string> = new Set(),
  titles?: { readonly cwd: string }, progress: ReadonlyMap<string, string> = new Map(), thinking = false,
): LaneConversation => {
  const seen = new Map<string, number>();
  const entries: LaneConversationEntry[] = [];
  /**
   * The tool entries (`at`, an index into `entries`) of the latest assistant item still waiting for their output, with
   * their calls' ids.
   */
  let pending: { readonly at: number; readonly callId?: string }[] = [];
  for (const item of items) {
    if (item.role !== "user" && item.role !== "assistant" && item.role !== "tool") continue;
    const same = `${item.role}\0${item.content}`;
    const occurrence = seen.get(same) ?? 0;
    seen.set(same, occurrence + 1);
    const id = hash(item.role, item.content, String(occurrence));
    const value = parsed(item.content);
    const recorded = item.timestamp === undefined ? NaN : Date.parse(item.timestamp);
    const time = Number.isFinite(recorded) ? { at: recorded } : {};
    if (item.role === "tool") {
      const call = pending.shift();
      if (call === undefined) continue;
      const entry = entries[call.at];
      if (entry?.kind !== "tool") continue;
      const output = cut(textOf(value), LANE_CONVERSATION_OUTPUT_MAX);
      entries[call.at] = {
        kind: "tool", id: entry.id, ...(entry.at !== undefined ? { at: entry.at } : {}), name: entry.name,
        ...(entry.title !== undefined ? { title: entry.title } : {}), output: output.text, ...(output.truncated ? { truncated: true as const } : {}),
        ...(call.callId !== undefined && failed.has(call.callId) ? { failed: true as const } : {}),
      };
      continue;
    }
    const full = textOf(value);
    if (item.role === "user" && isLaneLaunchPrompt(full)) continue;
    const thought = thinking && item.role === "assistant" ? thinkingMsOf(value) : undefined;
    if (thought !== undefined) entries.push({ kind: "thinking", id: hash(id, "thinking"), ...time, ms: thought });
    const text = cut(full, LANE_CONVERSATION_TEXT_MAX);
    if (text.text.trim() !== "") {
      entries.push({ kind: item.role, id, text: text.text, ...(text.truncated ? { truncated: true as const } : {}), ...time });
    }
    if (item.role !== "assistant") continue;
    pending = toolCallsOf(value, titles).map(({ name, title, callId }, index) => ({
      at: entries.push({
        kind: "tool", id: hash(id, String(index)), ...time, name, ...(title !== undefined ? { title } : {}), output: null,
        ...(callId !== undefined && progress.has(callId) ? { progress: progress.get(callId)! } : {}),
      }) - 1,
      callId,
    }));
  }
  let kept = 0;
  let bytes = 0;
  for (let i = entries.length - 1; i >= 0 && kept < LANE_CONVERSATION_MAX_ENTRIES; i -= 1) {
    const size = entryBytes(entries[i]!);
    if (bytes + size > CONVERSATION_MAX_BYTES) break;
    bytes += size;
    kept += 1;
  }
  return { entries: entries.slice(entries.length - kept), more: truncated || kept < entries.length, state };
};

/** The roles of the session file's messages as `omo thread read` names them. */
const ITEM_ROLES: Readonly<Record<string, string>> = { user: "user", assistant: "assistant", toolResult: "tool" };

/** The `From <workspace> / <project>` line omo puts before a delivered message's text. */
const DELIVERY_HEADER = /^From [^\n]+ \/ [^\n]+$/;

/** A delivered message's text: its `display_text` without the sender header line, or undefined when it has none. */
const deliveryText = (details: Obj | undefined): string | undefined => {
  const shown = details?.display_text;
  if (typeof shown !== "string") return undefined;
  const at = shown.indexOf("\n");
  const first = at < 0 ? shown : shown.slice(0, at);
  return DELIVERY_HEADER.test(first) ? (at < 0 ? "" : shown.slice(at + 1)) : shown;
};

/**
 * The properties omo's session file keeps on the blocks of a message's content that a live `omo thread read` leaves
 * out (each tool call block carries a `runtimeItemKey` in the file only). They are bookkeeping, not content, so they
 * are dropped before an item is compared with a file message.
 */
const FILE_ONLY_BLOCK_PROPERTIES: ReadonlySet<string> = new Set(["runtimeItemKey"]);

/** `content` (a message's parsed content) as the string items and file messages are compared by. */
const comparableContent = (content: unknown): string =>
  JSON.stringify(Array.isArray(content)
    ? content.map((block) => {
      const fields = record(block);
      if (fields === undefined) return block;
      return Object.fromEntries(Object.entries(fields).filter(([name]) => !FILE_ONLY_BLOCK_PROPERTIES.has(name)));
    })
    : content);

/** The comparison key of a window item: its role and its content as `comparableContent` (raw when not JSON). */
const itemKey = (item: OmoItem): string => {
  let content: string;
  try { content = comparableContent(JSON.parse(item.content)); } catch { content = item.content; }
  return `${item.role}\0${content}`;
};

/**
 * The window `items` with the messages delivered to the session (`session_control_delivery` entries of its JSONL file,
 * whose tail is `transcript`) put back as `user` items, each right after the item it follows in the file. The file's
 * messages (user, assistant and toolResult lines, their `content` as JSON) are matched to the window's items to find
 * where the window sits; the newest place that matches wins, since the file may have grown since the read. A live
 * session's read differs from its file: it also lists the session's other custom messages as `system` items, which
 * the file's messages do not include, and its tool call blocks lack the file's bookkeeping properties
 * (`FILE_ONLY_BLOCK_PROPERTIES`). So only the non-system items are placed, compared without those properties; every
 * item, system ones included, stays in its order. A delivery after the window's last placed item is kept, one before
 * its first item is left out. When the window cannot be placed in the file the window is answered as it is. With
 * `times`, each placed item takes the `timestamp` of the file line it matched and each delivery that of its own line,
 * so an item left unplaced has none.
 */
export const withDeliveries = (items: readonly OmoItem[], transcript: string, times = false): readonly OmoItem[] => {
  if (items.length === 0) return items;
  /**
   * The file's messages as `role\0content` keys with their lines' timestamps, and the deliveries after each one
   * (index -1: before the first).
   */
  const keys: string[] = [];
  const stamps: (string | undefined)[] = [];
  const after = new Map<number, OmoItem[]>();
  for (const line of transcript.split("\n")) {
    if (line.trim() === "") continue;
    let entry: Obj | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    if (entry?.type === "message") {
      const message = record(entry.message);
      const role = typeof message?.role === "string" ? ITEM_ROLES[message.role] : undefined;
      if (role !== undefined && message?.content !== undefined) {
        keys.push(`${role}\0${comparableContent(message.content)}`);
        stamps.push(typeof entry.timestamp === "string" ? entry.timestamp : undefined);
      }
    } else if (entry?.type === "custom_message" && entry.customType === "session_control_delivery") {
      const text = deliveryText(record(entry.details));
      if (text === undefined) continue;
      const at = keys.length - 1;
      const timestamp = times && typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {};
      after.set(at, [...(after.get(at) ?? []), { role: "user", content: JSON.stringify(text), ...timestamp }]);
    }
  }
  const placed = items.filter((item) => item.role !== "system");
  const window = placed.map(itemKey);
  let start = -1;
  for (let s = keys.length - window.length; s >= 0 && start < 0; s -= 1) {
    if (window.every((key, i) => keys[s + i] === key)) start = s;
  }
  if (start < 0) return items;
  let next = 0;
  return items.flatMap((item) => {
    if (item.role === "system") return [item];
    const at = start + next++;
    const timestamp = times ? stamps[at] : undefined;
    return [timestamp === undefined ? item : { ...item, timestamp }, ...(after.get(at) ?? [])];
  });
};

/**
 * The tail of omo session `session`'s JSONL file in session directory `dir` (`<timestamp>_<session>.jsonl`): its last
 * SESSION_TAIL_MAX_BYTES, from the first whole line. Undefined when the file is missing or cannot be read.
 */
export const readSessionTail = async (dir: string, session: string): Promise<string | undefined> => {
  try {
    const name = (await readdir(dir)).find((n) => n.endsWith(`_${session}.jsonl`));
    if (name === undefined) return undefined;
    const file = await open(join(dir, name), "r");
    try {
      const size = (await file.stat()).size;
      const from = Math.max(0, size - SESSION_TAIL_MAX_BYTES);
      const buffer = Buffer.alloc(size - from);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      return from === 0 ? text : text.slice(text.indexOf("\n") + 1);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
};

/** One read's ok answer, or why it failed (`scoped` when omo did not find the thread in the caller's workspace). */
type Read = { readonly answer: Obj } | { readonly error: string; readonly scoped?: true };

const once = async (run: Runner, input: OmoReadInput, allScope: boolean): Promise<Read> => {
  const argv = [
    "omo", "thread", "read", input.session, "--limit", String(LANE_CONVERSATION_MAX_ENTRIES), "--max-bytes", String(OMO_READ_MAX_BYTES), "--json",
    ...(allScope ? ["--all-scope"] : []),
  ];
  let ran;
  try {
    ran = await run(argv, { cwd: input.runCwd ?? input.cwd, timeoutMs: OMO_READ_TIMEOUT_MS });
  } catch (e) {
    return { error: `omo not run: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (ran.timedOut) return { error: `omo thread read timed out after ${OMO_READ_TIMEOUT_MS} ms` };
  let answer: Obj | undefined;
  try { answer = record(JSON.parse(ran.out)); } catch { answer = undefined; }
  const error = record(answer?.error);
  if (answer?.kind === "error" && error) {
    const code = typeof error.code === "string" ? error.code : "unknown";
    const message = typeof error.message === "string" ? `: ${error.message.slice(0, 200)}` : "";
    return { error: `omo ${code}${message}`, ...(code === "not_found" || code === "scope_denied" ? { scoped: true as const } : {}) };
  }
  if (ran.code !== 0) return { error: `omo exit ${ran.code}${ran.err ? `: ${ran.err.slice(0, 160)}` : ""}` };
  if (answer?.kind !== "ok" || !Array.isArray(answer.items)) return { error: "omo answered no ok JSON with items" };
  return { answer };
};

/**
 * Reads omo session `session` with `omo thread read --limit --max-bytes --json` in the lane's `cwd` (omo resolves
 * threads in the caller's workspace), retrying once with `--all-scope` when omo finds no such thread there
 * (`not_found`) or finds it outside that workspace (`scope_denied`), puts the delivered messages of `transcript` back
 * into the window (`withDeliveries`; a missing or unreadable transcript only leaves them out), with the times the file
 * recorded when `times` asks, and sanitizes it (`sanitizeConversation`, marking the calls in `failed`, giving the
 * running ones their `progress`, and the thinking times when `thinking` asks). Throws an
 * error saying why on a missing binary, a non-zero exit, a timeout, unparsable output, or an omo error.
 */
export const omoThreadRead = async (run: Runner, input: OmoReadInput): Promise<LaneConversation> => {
  let read = await once(run, input, false);
  if ("scoped" in read) read = await once(run, input, true);
  if ("error" in read) throw new Error(read.error);
  const items = (read.answer.items as unknown[]).flatMap((item) => {
    const i = record(item);
    return i && typeof i.role === "string" && typeof i.content === "string" ? [{ role: i.role, content: i.content }] : [];
  });
  const transcript = await input.transcript?.().catch(() => undefined);
  return sanitizeConversation(
    transcript === undefined ? items : withDeliveries(items, transcript, input.times === true), read.answer.truncated === true,
    typeof read.answer.state === "string" ? read.answer.state : null, input.failed,
    input.titles === true ? { cwd: input.cwd } : undefined, input.progress, input.thinking === true,
  );
};
