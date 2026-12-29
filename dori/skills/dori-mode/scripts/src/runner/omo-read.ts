import { createHash } from "node:crypto";
import { type FileHandle, open, readdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import {
  LANE_CONVERSATION_MAX_ENTRIES, LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_TITLE_MAX,
  type LaneConversation, type LaneConversationEntry,
} from "../../../../../../src/lib/lane-conversation.ts";
import type { Runner } from "../run.ts";
import { isLaneLaunchPrompt } from "./lane-launch.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";

/**
 * Reading a lane's omo session for the web app's Conversation tab (`q.lane.conversation`): the subscribed terminal's
 * messages or `omo thread read`, sanitized here so only the user and assistant text and each tool call's name,
 * output and, when asked, one-line title, how long each assistant message thought and what, ever leave it. The title is
 * read from a few descriptive arguments only (TITLE_KEYS); every other tool call argument, thinking signatures, and
 * system items are dropped before anything is answered. The window comes from the session's JSONL file
 * (`sessionWindow`) whenever that file can be read and gives entries: it holds every message, those delivered to the
 * session (`omo thread send`, or a `steer` on Windows: the owner's and the lead's) included, and says where each one
 * starts. The live read then gives only the session's state. Its own window is answered only while the file gives none:
 * omo counts what no entry shows (a tool result's details, its text past the cut, omo's own notes) against its byte
 * budget, so its window can be short, and call itself truncated, in a session the file holds whole. A session too long
 * for omo's live read window (`message_too_large`), read while the omo host is down (`host_unavailable`, as on an idle
 * machine) or no omo host can be reached (`device_unavailable`),
 * or whose live read timed out (the host stalls: after OMO_READ_FALLBACK_TIMEOUT_MS when the file can answer) is read
 * from that file alone (`sessionWindow`), as are closed lanes and pages of older entries, each page ending at the byte
 * offset where the newer one's oldest message starts (LaneConversation `older`).
 */

/** How long each CLI attempt may take without a transcript, after any terminal read. */
export const OMO_READ_TIMEOUT_MS = 10_000;
/**
 * The limit per CLI attempt when the session's file can answer instead (`transcript`): the file answers in
 * milliseconds, while a stalled omo host would hold the tab for the full OMO_READ_TIMEOUT_MS. A read with no
 * `transcript` keeps OMO_READ_TIMEOUT_MS, since nothing else can answer it.
 */
export const OMO_READ_FALLBACK_TIMEOUT_MS = 2_000;
/** The byte budget of `omo thread read`: the largest `--max-bytes` omo takes (it refuses more). */
export const OMO_READ_MAX_BYTES = 1_048_576;
/**
 * The most bytes the answer's JSON may take: the `q.result` frame around it must stay under MAX_FRAME_BYTES, so the
 * oldest entries are dropped past this (200 entries of 8000 characters each would not fit). The 96 KiB left are for
 * the frame and for what a watched read adds on top of the entries: the live text and the live thinking text, each up
 * to LANE_CONVERSATION_TEXT_MAX characters (queries.ts), and the status line.
 */
export const CONVERSATION_MAX_BYTES = MAX_FRAME_BYTES - 96 * 1024;

/**
 * The most bytes read from the end of a session's JSONL file for one window or page: many times CONVERSATION_MAX_BYTES,
 * since the file also holds what no entry shows (tool results past their cut, image data, session bookkeeping), which
 * must not leave a window short.
 */
export const SESSION_TAIL_MAX_BYTES = 32 * 1_048_576;

/**
 * `failed`: the ids of the tool calls a live watch saw end in an error (omo-watch.ts), whose entries say so. `titles`:
 * whether tool entries carry their call's one-line title (`toolTitle`); without it they are as they were before titles.
 * `messages`: the subscribed terminal's raw messages, with `busy` when the watch saw work in progress.
 * `runCwd`: an alternate CLI working directory; titles stay relative to the lane's `cwd`.
 * `transcript`: the tail of the session's JSONL file (`readSessionTail`), which gives the window, or undefined when
 * it cannot be read; without it the window is the live read's, with no deliveries or times, and a session omo refuses
 * as too large (or cannot read without its host) fails. `progress`: the output so far of the calls a live watch sees
 * running, by call id (omo-watch.ts), which their entries carry while they wait for their result (`toolProgress`).
 * `times`: whether entries carry the time the session's file recorded their message (`entryTime`); without it they
 * are as they were before entry times. `thinking`: whether an assistant message that thought gives a `thinking` entry
 * with how long (`thinkingTime`); without it the window has none, as before thinking times. `thinkingText`: whether
 * those entries also carry what the message thought (`thinkingText`), which does nothing without `thinking`. `older`:
 * whether the answer says where in the session's file its oldest message starts (`olderPages`); without it the answer
 * has no `older`.
 */
type OmoReadInput = {
  readonly session: string; readonly cwd: string; readonly runCwd?: string; readonly failed?: ReadonlySet<string>;
  readonly messages?: () => Promise<unknown[] | undefined>; readonly busy?: boolean;
  readonly titles?: boolean; readonly transcript?: () => Promise<SessionSlice | undefined>;
  readonly progress?: ReadonlyMap<string, string>; readonly times?: boolean; readonly thinking?: boolean;
  readonly thinkingText?: boolean; readonly older?: boolean;
};

/**
 * A run of whole lines of a session's JSONL file: `text`, which starts at byte offset `from` of the file (0: the file's
 * start).
 */
export type SessionSlice = { readonly text: string; readonly from: number };

/**
 * One item of `omo thread read --json`: `content` is a JSON string (a string, or an array of blocks). `timestamp`,
 * `offset` and `line` are never in omo's answer, only on an item read from the session's file (`sessionWindow`):
 * `timestamp`, when asked, is the one its line recorded, `offset` the byte offset of that line, where a page of older
 * entries would end, and `line` the same offset, which its entries' ids hash instead of how many identical items came
 * earlier, so they stay the same in every read that holds the line and never collide between pages.
 */
export type OmoItem = {
  readonly role: string; readonly content: string; readonly timestamp?: string; readonly offset?: number;
  readonly line?: number;
};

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
 * thinking blocks that carry both as finite numbers, or undefined when it has none. Only the times are read; what it
 * thought is `thinkingTextOf`'s.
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
 * What an assistant message thought, as its `thinking` entry carries it: the text of its thinking blocks joined and cut
 * to LANE_CONVERSATION_TEXT_MAX. A block without text (some models give only a signature) or marked `redacted` adds
 * none, and a message with no text at all gives no key. A block's signature is never read.
 */
const thinkingTextOf = (value: unknown): { readonly text?: string; readonly truncated?: true } => {
  if (!Array.isArray(value)) return {};
  const { text, truncated } = cut(value.flatMap((block) => {
    const b = record(block);
    return b?.type === "thinking" && b.redacted !== true && typeof b.thinking === "string" && b.thinking.trim() !== ""
      ? [b.thinking] : [];
  }).join("\n\n"), LANE_CONVERSATION_TEXT_MAX);
  return text.trim() === "" ? {} : { text, ...(truncated ? { truncated: true as const } : {}) };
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
 * `sessionWindow` puts among them too) give their text, except the lane's launch prompt (`isLaneLaunchPrompt`,
 * matched on its full text before any cut), which gives no entry; assistant items their joined text blocks and one
 * `tool` entry per tool call (its name, and its title when `titles` gives the lane's cwd); each tool item's text is
 * the output of the next unanswered call of the assistant message before it, in order, so a call without one yet has
 * output null and carries its call's output so far from `progress`, if any. A tool entry whose output came is marked
 * `failed` when its call's id is in `failed`, and never carries progress. With `thinking`, an assistant item whose
 * thinking blocks carry their start and end times first gives one `thinking` entry with how long they took
 * (`thinkingMsOf`), its id hashing the item's id and `thinking`, and with `thinkingText` what they say as well
 * (`thinkingTextOf`). System items, what the thinking blocks say otherwise, and tool call arguments other than the
 * title's are dropped. An entry's id hashes its item's role, raw content, and how many
 * identical items came earlier in the window, so the same item keeps its id in an overlapping window; a tool entry's id
 * hashes its assistant item's id and the call's index. An item with a `timestamp` gives its entries, its tool entries
 * included, that time as `at` (milliseconds since the epoch); an item without one gives none. An item read from the
 * session's file (`line`) hashes that line's offset instead of how many identical items came earlier.
 * Only the newest LANE_CONVERSATION_MAX_ENTRIES entries that fit CONVERSATION_MAX_BYTES are kept; `more` says older ones
 * exist (in the session, dropped here, or before `older`: omo may call a window whole that the file shows has more).
 * With `earlier` (whether entries may come from the session file's lines
 * before a byte offset), the answer's `older` is the `offset` of the oldest kept entry's item, set only when entries
 * were dropped here or `earlier` says so; the rest of that item's entries are then dropped too when some of them were,
 * so a page never splits one message. Nor does a page split a tool call from its result: when entries exist before the
 * page, it starts at the first later entry that neither splits a message nor lies between a call and its result (a
 * message delivered while the call waited, or any entry before a result whose call lies before the window), and what
 * it skips comes with the older page; when there is no such entry it starts where the newest entries do. An oldest
 * kept item without an `offset` (a live read's) gives no `older`.
 */
export const sanitizeConversation = (
  items: readonly OmoItem[], truncated: boolean, state: string | null, failed: ReadonlySet<string> = new Set(),
  titles?: { readonly cwd: string }, progress: ReadonlyMap<string, string> = new Map(), thinking = false,
  earlier?: (offset: number) => boolean, thinkingText = false,
): LaneConversation => {
  const seen = new Map<string, number>();
  const entries: LaneConversationEntry[] = [];
  /** The `offset` of the item each entry of `entries` came from, at the same index. */
  const offsets: (number | undefined)[] = [];
  const add = (entry: LaneConversationEntry, offset: number | undefined): number => {
    offsets.push(offset);
    return entries.push(entry) - 1;
  };
  /** The indexes of `entries` that lie between a tool call and its result, where no page may start. */
  const between = new Set<number>();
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
    const id = item.line !== undefined
      ? hash(item.role, item.content, `@${item.line}`) : hash(item.role, item.content, String(occurrence));
    const value = parsed(item.content);
    const recorded = item.timestamp === undefined ? NaN : Date.parse(item.timestamp);
    const time = Number.isFinite(recorded) ? { at: recorded } : {};
    if (item.role === "tool") {
      const call = pending.shift();
      for (let i = call === undefined ? 0 : call.at + 1; i < entries.length; i += 1) between.add(i);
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
    if (thought !== undefined) {
      add({
        kind: "thinking", id: hash(id, "thinking"), ...time, ms: thought,
        ...(thinkingText ? thinkingTextOf(value) : {}),
      }, item.offset);
    }
    const text = cut(full, LANE_CONVERSATION_TEXT_MAX);
    if (text.text.trim() !== "") {
      add({ kind: item.role, id, text: text.text, ...(text.truncated ? { truncated: true as const } : {}), ...time }, item.offset);
    }
    if (item.role !== "assistant") continue;
    pending = toolCallsOf(value, titles).map(({ name, title, callId }, index) => ({
      at: add({
        kind: "tool", id: hash(id, String(index)), ...time, name, ...(title !== undefined ? { title } : {}), output: null,
        ...(callId !== undefined && progress.has(callId) ? { progress: progress.get(callId)! } : {}),
      }, item.offset),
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
  let start = entries.length - kept;
  let older: number | undefined;
  if (earlier !== undefined) {
    let whole = start;
    const first = offsets[start];
    if (start > 0 || (first !== undefined && earlier(first))) {
      while (offsets[whole] !== undefined && (between.has(whole) || offsets[whole] === offsets[whole - 1])) whole += 1;
    }
    if (whole < entries.length) start = whole;
    const at = offsets[start];
    if (at !== undefined && (start > 0 || earlier(at))) older = at;
  }
  return {
    entries: entries.slice(start), more: truncated || start > 0 || older !== undefined, ...(older !== undefined ? { older } : {}),
    state,
  };
};

/** The roles of the session file's messages as `omo thread read` names them. */
const ITEM_ROLES: Readonly<Record<string, string>> = { user: "user", assistant: "assistant", toolResult: "tool" };

/** The `From <workspace> / <project>` line omo puts before a delivered message's text. */
const DELIVERY_HEADER = /^From [^\n]+ \/ [^\n]+$/;

/** The start of what `omo thread send` has the model read: the header line with the gateway's provenance in it. */
const GATEWAY_CONTENT = /^From [^\n]+ \/ [^\n]+ \[OMO_GATEWAY /;

/**
 * The text of a delivered message (a `session_control_delivery`): its `display_text` without the sender header line.
 * A message to a Windows lane steered through the terminal's endpoint (omo-watch.ts `OmoWatch.steer`) has an external
 * Toodo sender and carries the text as sent in `display_text`; older versions that steered it have no `display_text`,
 * and their content is the text as sent. Other displayed messages have the sender header removed. Undefined when it has
 * neither, as a `display_text`-less one whose content is the gateway's wrapped text.
 */
const deliveryText = (message: Obj): string | undefined => {
  const details = record(message.details);
  const shown = details?.display_text;
  if (typeof shown !== "string") {
    const sent = textOf(message.content);
    return sent === "" || GATEWAY_CONTENT.test(sent) ? undefined : sent;
  }
  const sender = record(details?.sender);
  if (sender?.kind === "external" && sender.platform === "Toodo") return shown;
  const at = shown.indexOf("\n");
  const first = at < 0 ? shown : shown.slice(0, at);
  return DELIVERY_HEADER.test(first) ? (at < 0 ? "" : shown.slice(at + 1)) : shown;
};

/**
 * The properties omo's session file keeps on the blocks of a message's content that are bookkeeping, not content (each
 * tool call block carries a `runtimeItemKey`), so an entry's id does not depend on them.
 */
const FILE_ONLY_BLOCK_PROPERTIES: ReadonlySet<string> = new Set(["runtimeItemKey"]);

/** A file message's `content` as its item carries it: JSON without FILE_ONLY_BLOCK_PROPERTIES. */
const itemContent = (content: unknown): string =>
  JSON.stringify(Array.isArray(content)
    ? content.map((block) => {
      const fields = record(block);
      if (fields === undefined) return block;
      return Object.fromEntries(Object.entries(fields).filter(([name]) => !FILE_ONLY_BLOCK_PROPERTIES.has(name)));
    })
    : content);

/**
 * One line of a session's JSONL file that may give entries, with the byte offset where it starts and the `timestamp`
 * the file recorded: a message (user, assistant and toolResult lines, by the role `omo thread read` names it, its
 * content as `itemContent`), or a message delivered to the session (`deliveriesOf`) by its text.
 */
type SessionLine = { readonly offset: number; readonly timestamp?: string } & (
  | { readonly role: string; readonly content: string } | { readonly delivery: string }
);

/**
 * The messages delivered to the session that a line of its file records: a `session_control_delivery` entry, the one a
 * `work-custody` entry's payload carries, which omo writes as soon as it queues a message behind a running tool, long
 * before that entry, or the held ones of a `session-notice`, which omo writes when a message reaches a session its user
 * stopped. When the session goes on, omo either writes a held message again as its own entry or only folds it into a
 * `session-resumed` one. Custody of other work, and its later states, which have no payload, give none.
 */
const deliveriesOf = (entry: Obj): Obj[] => {
  const data = entry.type === "custom" ? record(entry.data) : undefined;
  const carried: unknown[] = entry.type === "custom_message" ? [entry]
    : entry.customType === "work-custody" ? [record(data?.payload)?.message]
    : entry.customType === "session-notice" && Array.isArray(data?.notices)
    ? data.notices.map((notice) => record(notice)?.message) : [];
  return carried.flatMap((value) => {
    const message = record(value);
    return message?.customType === "session_control_delivery" ? [message] : [];
  });
};

/**
 * The messages and deliveries of `slice`, oldest first; other lines (bookkeeping, other custom entries, a cut line)
 * give none. A delivery the file records more than once (`delivery_id`) is given where it came first.
 */
const sessionLines = (slice: SessionSlice): SessionLine[] => {
  const lines: SessionLine[] = [];
  const delivered = new Set<string>();
  let next = slice.from;
  for (const line of slice.text.split("\n")) {
    const offset = next;
    next += Buffer.byteLength(line, "utf8") + 1;
    if (line.trim() === "") continue;
    let entry: Obj | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    const timestamp = typeof entry?.timestamp === "string" ? { timestamp: entry.timestamp } : {};
    if (entry?.type === "message") {
      const message = record(entry.message);
      const role = typeof message?.role === "string" ? ITEM_ROLES[message.role] : undefined;
      if (role !== undefined && message?.content !== undefined) {
        lines.push({ offset, ...timestamp, role, content: itemContent(message.content) });
      }
      continue;
    }
    for (const message of entry === undefined ? [] : deliveriesOf(entry)) {
      const id = record(message.details)?.delivery_id;
      if (typeof id === "string") {
        if (delivered.has(id)) continue;
        delivered.add(id);
      }
      const text = deliveryText(message);
      if (text !== undefined) lines.push({ offset, ...timestamp, delivery: text });
    }
  }
  return lines;
};

/**
 * Whether entries may come from `lines` (of a slice starting at `from`) before byte offset `offset`: a delivery, an
 * assistant message, or a user message other than the lane's launch prompt lies before it, or the file holds lines
 * before the slice. A tool result alone gives no entry.
 */
const earlierIn = (lines: readonly SessionLine[], from: number) => (offset: number): boolean =>
  from > 0 || lines.some((line) => line.offset < offset && ("delivery" in line || line.role === "assistant"
    || (line.role === "user" && !isLaneLaunchPrompt(textOf(parsed(line.content))))));

/**
 * The window of `slice`, read from the session's file, or a page of older entries when the slice ends before one:
 * its messages and deliveries become items at their place, each with its line's offset as
 * `line` (so their ids hash it) and, with `times`, its line's time, sanitized as an omo window is
 * (`sanitizeConversation`), with `more` when the file holds lines before the slice and `older` when `older` asks.
 * A slice that gives no entry yet starts after the file's start (it holds only bookkeeping, or nothing: its line is
 * too long to read, see `readSessionTail`) gives `slice.from` as `older` when asked, so the next page reads before it.
 * The state is unknown (`null`), as only a live read tells it.
 */
export const sessionWindow = (
  slice: SessionSlice,
  input: Pick<OmoReadInput, "cwd" | "failed" | "titles" | "progress" | "times" | "thinking" | "thinkingText" | "older">,
): LaneConversation => {
  const lines = sessionLines(slice);
  const items = lines.map((line): OmoItem => ({
    ...("role" in line ? { role: line.role, content: line.content } : { role: "user", content: JSON.stringify(line.delivery) }),
    ...(input.times === true && line.timestamp !== undefined ? { timestamp: line.timestamp } : {}),
    offset: line.offset, line: line.offset,
  }));
  const window = sanitizeConversation(
    items, slice.from > 0, null, input.failed, input.titles === true ? { cwd: input.cwd } : undefined, input.progress,
    input.thinking === true, input.older === true ? earlierIn(lines, slice.from) : undefined,
    input.thinkingText === true,
  );
  return input.older === true && window.entries.length === 0 && slice.from > 0 ? { ...window, older: slice.from } : window;
};

/** How many bytes `lineStart` reads at a time while it looks back for a line's start. */
const LINE_SCAN_BYTES = 1_048_576;

/**
 * The byte offset of `file` where the line holding the byte before `at` starts: just after the last newline before
 * `at`, or 0 when there is none. It reads back LINE_SCAN_BYTES at a time, so a line of any length costs no more memory.
 */
const lineStart = async (file: FileHandle, at: number): Promise<number> => {
  const buffer = Buffer.alloc(Math.min(LINE_SCAN_BYTES, at));
  for (let end = at; end > 0;) {
    const from = Math.max(0, end - LINE_SCAN_BYTES);
    const { bytesRead } = await file.read(buffer, 0, end - from, from);
    const newline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (newline >= 0) return from + newline + 1;
    end = from;
  }
  return 0;
};

/**
 * Up to SESSION_TAIL_MAX_BYTES of omo session `session`'s JSONL file in session directory `dir`
 * (`<timestamp>_<session>.jsonl`), ending at the file's end, or at byte offset `before` for a page of older entries,
 * from the first whole line. When no whole line fits in the read (the line ending there is longer than
 * SESSION_TAIL_MAX_BYTES), the slice is empty and starts where that line starts (`lineStart`), so a page of older
 * entries can read before it (`sessionWindow`). Undefined when the file is missing or cannot be read.
 */
export const readSessionTail = async (dir: string, session: string, before?: number): Promise<SessionSlice | undefined> => {
  try {
    const name = (await readdir(dir)).find((n) => n.endsWith(`_${session}.jsonl`));
    if (name === undefined) return undefined;
    const file = await open(join(dir, name), "r");
    try {
      const size = (await file.stat()).size;
      const end = before === undefined ? size : Math.min(Math.max(0, before), size);
      const from = Math.max(0, end - SESSION_TAIL_MAX_BYTES);
      const buffer = Buffer.alloc(end - from);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
      const bytes = buffer.subarray(0, bytesRead);
      if (from === 0) return { text: bytes.toString("utf8"), from: 0 };
      // The read starts inside a line: drop it. When the only newline (if any) ends the read, the line ending there
      // starts before the read: answer nothing from its start, or the whole read when it starts exactly at `from`.
      const newline = bytes.indexOf(0x0a);
      if (newline >= 0 && newline < bytes.length - 1) {
        return { text: bytes.subarray(newline + 1).toString("utf8"), from: from + newline + 1 };
      }
      const start = await lineStart(file, from);
      return start === from ? { text: bytes.toString("utf8"), from } : { text: "", from: start };
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
};

/**
 * One read's ok answer, or why it failed (`scoped` when omo did not find the thread in the caller's workspace,
 * `fromFile` when omo cannot answer the live read: the session does not fit its window at any limit, its host is
 * down or cannot be reached, or the read timed out).
 */
type Read = { readonly answer: Obj } | { readonly error: string; readonly scoped?: true; readonly fromFile?: true };

/** Match omo's item content exactly: even an error block omitted from display contributes to the entry id. */
const messageItem = (value: unknown, index: number) => {
  const message = record(value);
  const role = message?.role;
  const content = message?.content;
  const error = message?.stopReason === "error" ? message.errorMessage : undefined;
  const blocks = content === undefined ? [] : Array.isArray(content) ? content : [content];
  return {
    seq: index + 1,
    role: role === "user" || role === "assistant" ? role : role === "toolResult" ? "tool" : "system",
    content: JSON.stringify(typeof error === "string" ? [...blocks, { type: "error", text: error.slice(0, 500) }]
      : content ?? value),
  };
};

/**
 * The newest LANE_CONVERSATION_MAX_ENTRIES messages of the subscribed terminal, in omo's item form. A watch joining
 * mid-turn may have missed the start, so silence does not prove idle.
 */
const terminalRead = async (input: OmoReadInput): Promise<Read | undefined> => {
  const messages = await input.messages?.();
  if (!Array.isArray(messages)) return undefined;
  return { answer: {
    kind: "ok", items: messages.slice(-LANE_CONVERSATION_MAX_ENTRIES).map(messageItem),
    truncated: messages.length > LANE_CONVERSATION_MAX_ENTRIES, state: input.busy ? "running" : null,
  } };
};

const once = async (run: Runner, input: OmoReadInput, allScope: boolean): Promise<Read> => {
  const argv = [
    "omo", "thread", "read", input.session, "--limit", String(LANE_CONVERSATION_MAX_ENTRIES), "--max-bytes", String(OMO_READ_MAX_BYTES), "--json",
    ...(allScope ? ["--all-scope"] : []),
  ];
  const timeoutMs = input.transcript !== undefined ? OMO_READ_FALLBACK_TIMEOUT_MS : OMO_READ_TIMEOUT_MS;
  let ran;
  try {
    ran = await run(argv, { cwd: input.runCwd ?? input.cwd, timeoutMs });
  } catch (e) {
    return { error: `omo not run: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (ran.timedOut) return { error: `omo thread read timed out after ${timeoutMs} ms`, fromFile: true as const };
  let answer: Obj | undefined;
  try { answer = record(JSON.parse(ran.out)); } catch { answer = undefined; }
  const error = record(answer?.error);
  if (answer?.kind === "error" && error) {
    const code = typeof error.code === "string" ? error.code : "unknown";
    const message = typeof error.message === "string" ? `: ${error.message.slice(0, 200)}` : "";
    return {
      error: `omo ${code}${message}`, ...(code === "not_found" || code === "scope_denied" ? { scoped: true as const } : {}),
      ...(code === "message_too_large" || code === "host_unavailable" || code === "device_unavailable"
        ? { fromFile: true as const } : {}),
    };
  }
  if (ran.code !== 0) return { error: `omo exit ${ran.code}${ran.err ? `: ${ran.err.slice(0, 160)}` : ""}` };
  if (answer?.kind !== "ok" || !Array.isArray(answer.items)) return { error: "omo answered no ok JSON with items" };
  return { answer };
};

/**
 * Reads the session from its subscribed terminal first, avoiding the CLI's discovery of unrelated endpoints.
 * If unavailable, runs `omo thread read --limit --max-bytes --json` in the lane's `cwd` (omo resolves
 * threads in the caller's workspace), retrying once with `--all-scope` when omo finds no such thread there
 * (`not_found`) or finds it outside that workspace (`scope_denied`). The read gives the session's state, and the
 * transcript the window (`sessionWindow`), whenever it is readable and gives an entry or, with `older`, an offset to
 * page back from: so with `older` an answer that says more exist always says where. Only without that is the read's own
 * window sanitized (`sanitizeConversation`), with no deliveries, times or `older`; whether more exist is then what a
 * readable transcript says, else what the read does.
 * A session omo refuses as too large for its live read (`message_too_large`, at any limit), or cannot read because
 * its host is down (`host_unavailable`) or cannot be reached (`device_unavailable`), or whose read timed out (after
 * OMO_READ_FALLBACK_TIMEOUT_MS when there is a transcript, else OMO_READ_TIMEOUT_MS), is answered from the transcript
 * alone, with no state. Throws an error saying why on a missing binary, a non-zero exit, a timeout,
 * unparsable output, or an omo error (a timeout or one of those three is answered from the transcript when it is
 * readable).
 */
export const omoThreadRead = async (run: Runner, input: OmoReadInput): Promise<LaneConversation> => {
  const live = await terminalRead(input).catch(() => undefined);
  let read = live ?? await once(run, input, false);
  if ("scoped" in read) read = await once(run, input, true);
  if ("error" in read) {
    const slice = read.fromFile === true ? await input.transcript?.().catch(() => undefined) : undefined;
    if (slice === undefined) throw new Error(read.error);
    return sessionWindow(slice, input);
  }
  const state = typeof read.answer.state === "string" ? read.answer.state : null;
  const slice = await input.transcript?.().catch(() => undefined);
  if (slice !== undefined) {
    const window = sessionWindow(slice, input);
    if (window.entries.length > 0 || window.older !== undefined) return { ...window, state };
  }
  const items = (read.answer.items as unknown[]).flatMap((item) => {
    const i = record(item);
    return i && typeof i.role === "string" && typeof i.content === "string" ? [{ role: i.role, content: i.content }] : [];
  });
  return sanitizeConversation(
    items, slice === undefined ? read.answer.truncated === true : slice.from > 0, state, input.failed,
    input.titles === true ? { cwd: input.cwd } : undefined, input.progress, input.thinking === true, undefined,
    input.thinkingText === true,
  );
};
