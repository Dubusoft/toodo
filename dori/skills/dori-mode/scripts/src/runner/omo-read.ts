import { createHash } from "node:crypto";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import {
  LANE_CONVERSATION_MAX_ENTRIES, LANE_CONVERSATION_OUTPUT_MAX, LANE_CONVERSATION_TEXT_MAX, LANE_CONVERSATION_TITLE_MAX,
  type LaneConversation, type LaneConversationEntry,
} from "../../../../../../src/lib/lane-conversation.ts";
import { laneTodos, type LaneTodoPhase } from "../../../../../../src/lib/lane-todos.ts";
import type { Runner } from "../run.ts";
import { isLaneLaunchPrompt } from "./lane-launch.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";

/**
 * Reading a lane's omo session for the web app's Conversation tab (`q.lane.conversation`): the subscribed terminal's
 * messages or `omo thread read`, sanitized here so only the user and assistant text and each tool call's name,
 * output and, when asked, one-line title, how long each assistant message thought and what, ever leave it. The title is
 * read from a few descriptive arguments only (TITLE_KEYS); every other tool call argument, thinking signatures, and
 * system items are dropped before anything is answered. While a live watch follows the session, the messages that
 * ended under it come from the session itself (`LiveMessages`, omo-watch.ts), without waiting for omo to write them,
 * and the session's JSONL file gives the ones before them (`withLive`): it holds every message, also those before a
 * compaction and those delivered to the session (`omo thread send`, or a `steer` on Windows: the owner's and the
 * lead's), and says where each one starts. The whole history is never asked of a watched session, as omo would send
 * all of it for every read. Without a watch the file gives the window whenever it can be read and gives entries, and
 * the live read only the session's state. Its own window is answered only while the file gives none:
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
 * `live`: the messages a live watch saw end (`LiveMessages`), taken once the file was read so that none ends unseen
 * between the two; undefined once the watch lost the session. `messages`: the subscribed terminal's raw messages, read
 * only when the file cannot be, with `busy` when the watch saw work in progress.
 * `runCwd`: an alternate CLI working directory; titles stay relative to the lane's `cwd`.
 * `transcript`: the newest items of the session's JSONL file (`SessionFiles`), which give the window, or undefined when
 * it cannot be read; without it the window is the live read's, with no deliveries or times, and a session omo refuses
 * as too large (or cannot read without its host) fails. `progress`: the output so far of the calls a live watch sees
 * running, by call id (omo-watch.ts), which their entries carry while they wait for their result (`toolProgress`).
 * `times`: whether entries carry the time the session's file recorded their message (`entryTime`); without it they
 * are as they were before entry times. `thinking`: whether an assistant message that thought gives a `thinking` entry
 * with how long (`thinkingTime`); without it the window has none, as before thinking times. `thinkingText`: whether
 * those entries also carry what the message thought (`thinkingText`), which does nothing without `thinking`. `older`:
 * whether the answer says where in the session's file its oldest message starts (`olderPages`); without it the answer
 * has no `older`. `onDemand`: whether the answer leaves out what the finished calls put out, which a reader then asks
 * for one call at a time (`outputOnDemand`, omo-tool-output.ts), and says instead how each ended. `since`: when the
 * lane opened the session (epoch ms), if it had another one open before; the answer then holds nothing older
 * (`openedItems`).
 */
type OmoReadInput = {
  readonly session: string; readonly cwd: string; readonly runCwd?: string; readonly failed?: ReadonlySet<string>;
  readonly messages?: () => Promise<unknown[] | undefined>; readonly busy?: boolean;
  readonly live?: () => LiveMessages | undefined;
  readonly titles?: boolean; readonly transcript?: () => Promise<SessionItems | undefined>;
  readonly progress?: ReadonlyMap<string, string>; readonly times?: boolean; readonly thinking?: boolean;
  readonly thinkingText?: boolean; readonly older?: boolean; readonly onDemand?: boolean; readonly since?: number;
};

/**
 * A run of whole lines of a session's JSONL file: `text`, which starts at byte offset `from` of the file (0: the file's
 * start).
 */
export type SessionSlice = { readonly text: string; readonly from: number };

/** The items of a run of a session's JSONL file from byte offset `from` on (0: the file's start), oldest first. */
export type SessionItems = { readonly items: readonly OmoItem[]; readonly from: number };

/**
 * What a live watch saw end in the session (omo-watch.ts): `items`, the newest messages, oldest first, and `results`,
 * by call id, those of the calls that ended while omo has not given their result messages yet, as it gives the results
 * of parallel calls only once all of them ended. `version` is the watch's change counter as the newest assistant
 * message ended: what a snapshot of an earlier version says of the message being written is over.
 */
export type LiveMessages = {
  readonly items: readonly OmoItem[]; readonly results: ReadonlyMap<string, OmoItem>; readonly version: number;
};

/**
 * One item of `omo thread read --json`: `content` is a JSON string (a string, or an array of blocks). The other fields
 * are never in omo's answer, only on an item of a session's message (`itemOf`). `key` tells the message from every
 * other of the session, the same whether it came live or from the file, and its entries' ids hash it instead of its
 * content and how many identical items came earlier, so that they stay the same in every read and never collide between
 * pages. `callId` is the call a tool result answers, and `failed` says that it is an error. `timestamp` is when the
 * file recorded the message, and `offset` the byte offset of its line, where a page of older entries would end; a live
 * one has no `offset`.
 */
export type OmoItem = {
  readonly role: string; readonly content: string; readonly timestamp?: string; readonly offset?: number;
  readonly key?: string; readonly callId?: string; readonly failed?: true;
};

type Obj = Record<string, unknown>;
export const record = (value: unknown): Obj | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Obj : undefined;

/** The first 16 hex digits of the SHA-256 of `parts` joined by NUL. */
const hash = (...parts: readonly string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);

/** Cuts `text` to `max` characters without splitting a surrogate pair. */
const cut = (text: string, max: number): { readonly text: string; readonly truncated: boolean } => {
  if (text.length <= max) return { text, truncated: false };
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return { text: text.slice(0, end), truncated: true };
};

/** The id of `item`'s own entry: by its `key`, else by its content and how many identical items came before it. */
export const itemId = (item: OmoItem, occurrence = 0): string =>
  item.key !== undefined ? hash(item.role, item.key) : hash(item.role, item.content, String(occurrence));

/** The id of the entry of the call at `index` of the assistant item whose id is `id`. */
export const callEntryId = (id: string, index: number): string => hash(id, String(index));

/** An item's content as omo stored it: parsed JSON, or the raw string when it is not JSON. */
export const parsed = (content: string): unknown => {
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

/** The questions a call of omo's question tool asks its owner. */
const questionsOf = (args: Obj): { readonly question: string }[] =>
  !Array.isArray(args.questions) ? [] : args.questions.flatMap((value) => {
    const question = record(value)?.question;
    return typeof question === "string" ? [{ question }] : [];
  });

/**
 * A tool call's one-line title from its `arguments`: the questions it asks, else the first of TITLE_KEYS that holds
 * text, or undefined when none does. A string `op` is
 * put before another key's value (a todo's `done X`), and a path inside the lane's `cwd` is shown relative to it. Runs
 * of whitespace become one space, and the line is cut to LANE_CONVERSATION_TITLE_MAX.
 */
export const titleOf = (args: Obj | undefined, cwd?: string): string | undefined => {
  if (!args) return undefined;
  const asked = cwd === undefined ? "" : questionsOf(args).map(({ question }) => question).join(" / ").replace(/\s+/g, " ").trim();
  if (asked !== "") return cut(asked, LANE_CONVERSATION_TITLE_MAX).text;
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
export const toolCallsOf = (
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

/** A message that calls a skill as omo stores it: the skill's whole text first, longer than an entry may be. */
const SKILL_CALL = /^The user explicitly invoked the "[^"]+" skill\.[\s\S]*<\/skill-instruction>\s*<user-request>\n([\s\S]*)\n<\/user-request>\s*$/;

/** What the user wrote in a user message, without the skill text omo puts before it. */
const userWords = (text: string): string => SKILL_CALL.exec(text)?.[1] ?? text;

/**
 * Sanitizes one window of omo items, oldest first, into conversation entries. User items (the delivered messages
 * `sessionWindow` puts among them too) give their text, except the lane's launch prompt (`isLaneLaunchPrompt`,
 * matched on its full text before any cut), which gives no entry; assistant items their joined text blocks and one
 * `tool` entry per tool call (its name, and its title when `titles` gives the lane's cwd); each tool item's text is
 * the output of the call it names (`callId`), or, naming none, of the next unanswered call of the assistant message
 * before it, in order, so a call without one yet has
 * output null and carries its call's output so far from `progress`, if any. A tool entry whose output came is marked
 * `failed` when its call's id is in `failed`, and never carries progress. With `onDemand` such an entry gives
 * instead of its output whether there is any (`result`), and is also marked `failed` when its result is an error; each
 * tool entry then says where in the file its message starts (`line`), if it is there, and the answer carries the
 * to-do list the entries show (`todos`). With `thinking`, an assistant item whose
 * thinking blocks carry their start and end times first gives one `thinking` entry with how long they took
 * (`thinkingMsOf`), its id hashing the item's id and `thinking`, and with `thinkingText` what they say as well
 * (`thinkingTextOf`). System items, what the thinking blocks say otherwise, and tool call arguments other than the
 * title's are dropped. An entry's id is its item's (`itemId`), so the same item keeps its id in an overlapping window;
 * a tool entry's id hashes its assistant item's id and the call's index. An item with a `timestamp` gives its entries,
 * its tool entries included, that time as `at` (milliseconds since the epoch); an item without one gives none.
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
  earlier?: (offset: number) => boolean, thinkingText = false, onDemand = false,
): LaneConversation => {
  const seen = new Map<string, number>();
  const entries: LaneConversationEntry[] = [];
  /** The newest to-do list a `todo` call answered with. */
  let todos: readonly LaneTodoPhase[] | null = null;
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
  /** Every call still waiting for its output, by id: a result names its call, however many messages came since. */
  const waiting = new Map<string, { readonly at: number; readonly callId?: string }>();
  for (const item of items) {
    if (item.role !== "user" && item.role !== "assistant" && item.role !== "tool") continue;
    const same = `${item.role}\0${item.content}`;
    const occurrence = seen.get(same) ?? 0;
    seen.set(same, occurrence + 1);
    const id = itemId(item, occurrence);
    const value = parsed(item.content);
    const recorded = item.timestamp === undefined ? NaN : Date.parse(item.timestamp);
    const time = Number.isFinite(recorded) ? { at: recorded } : {};
    if (item.role === "tool") {
      const call = item.callId === undefined ? pending.shift() : waiting.get(item.callId);
      if (item.callId !== undefined) waiting.delete(item.callId);
      for (let i = call === undefined ? 0 : call.at + 1; i < entries.length; i += 1) between.add(i);
      if (call === undefined) continue;
      const entry = entries[call.at];
      if (entry?.kind !== "tool") continue;
      const output = cut(textOf(value), LANE_CONVERSATION_OUTPUT_MAX);
      const error = (call.callId !== undefined && failed.has(call.callId)) || (onDemand && item.failed === true);
      const { progress: _progress, ...rest } = entry;
      const answered: LaneConversationEntry = {
        ...rest, output: output.text, ...(output.truncated ? { truncated: true as const } : {}),
        ...(error ? { failed: true as const } : {}),
      };
      if (onDemand) todos = laneTodos([answered]) ?? todos;
      entries[call.at] = onDemand
        ? { ...rest, output: null, result: output.text === "" ? "empty" : "text", ...(error ? { failed: true as const } : {}) }
        : answered;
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
    const text = cut(item.role === "user" ? userWords(full) : full, LANE_CONVERSATION_TEXT_MAX);
    if (text.text.trim() !== "") {
      add({ kind: item.role, id, text: text.text, ...(text.truncated ? { truncated: true as const } : {}), ...time }, item.offset);
    }
    if (item.role !== "assistant") continue;
    pending = toolCallsOf(value, titles).map(({ name, title, callId }, index) => ({
      at: add({
        kind: "tool", id: callEntryId(id, index), ...time, name, ...(title !== undefined ? { title } : {}), output: null,
        ...(onDemand && item.offset !== undefined ? { line: item.offset } : {}),
        ...(callId !== undefined && progress.has(callId) ? { progress: progress.get(callId)! } : {}),
      }, item.offset),
      callId,
    }));
    for (const call of pending) if (call.callId !== undefined) waiting.set(call.callId, call);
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
    ...(todos !== null ? { todos } : {}), state,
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
 * A message's `content` as its item keeps it: JSON of what an entry may show, since the items of a long session stay in
 * memory (`SessionFiles`). A tool result keeps its text up to just past the cut; a tool call only the arguments a title
 * is read from; images, signatures and omo's bookkeeping go.
 */
const itemContent = (role: string, content: unknown): string => {
  if (role === "tool") return JSON.stringify(textOf(content).slice(0, LANE_CONVERSATION_OUTPUT_MAX + 1));
  if (!Array.isArray(content)) return JSON.stringify(content);
  return JSON.stringify(content.flatMap((block): Obj[] => {
    const b = record(block);
    if (b?.type === "text") return [{ type: b.type, text: b.text }];
    if (b?.type === "thinking") {
      return [{ type: b.type, thinking: b.thinking, redacted: b.redacted, startedAt: b.startedAt, endedAt: b.endedAt }];
    }
    if (b?.type !== "toolCall") return [];
    const args = record(b.arguments);
    const questions = args ? questionsOf(args) : [];
    const kept = args && {
      ...Object.fromEntries(TITLE_KEYS.flatMap((key) => typeof args[key] === "string" ? [[key, args[key]]] : [])),
      ...(questions.length ? { questions } : {}),
    };
    return [{ type: b.type, id: b.id, name: b.name, arguments: kept }];
  }));
};

/**
 * The item of a session's message as omo records it, in its file or in a live row: a user, assistant or tool result
 * message under the role `omo thread read` names it, or one delivered to the session (`session_control_delivery`) as a
 * user item with its text. Undefined for any other message. Its `key` is the delivery's id, or the message's own time
 * with what tells it from another of that time: a user's text, an assistant's call ids, or the call a result answers. A
 * message without them has none.
 */
export const itemOf = (message: Obj): OmoItem | undefined => {
  if (message.customType === "session_control_delivery") {
    const text = deliveryText(message);
    const id = record(message.details)?.delivery_id;
    return text === undefined ? undefined
      : { role: "user", content: JSON.stringify(text), ...(typeof id === "string" ? { key: `delivery\0${id}` } : {}) };
  }
  const role = typeof message.role === "string" ? ITEM_ROLES[message.role] : undefined;
  if (role === undefined || message.content === undefined) return undefined;
  const callId = role === "tool" && typeof message.toolCallId === "string" ? message.toolCallId : undefined;
  const mark = role === "user" ? hash(textOf(message.content))
    : callId ?? toolCallsOf(message.content, undefined).map((call) => call.callId).join("\0");
  return {
    role, content: itemContent(role, message.content),
    ...(typeof message.timestamp === "number" ? { key: `${message.timestamp}\0${mark}` } : {}),
    ...(callId !== undefined ? { callId } : {}), ...(role === "tool" && message.isError === true ? { failed: true as const } : {}),
  };
};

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
 * The items of the messages and deliveries of `slice` (`itemOf`), oldest first, each with its line's offset and time;
 * other lines (bookkeeping, other custom entries, a cut line) give none. One the file records more than once (its
 * `key`, also when among `known`, those of the lines before the slice) is given where it came first. One without a key
 * takes its line's offset as one.
 */
export const sessionItems = (slice: SessionSlice, known: ReadonlySet<string> = new Set()): SessionItems => {
  const items: OmoItem[] = [];
  const seen = new Set<string>();
  let next = slice.from;
  for (const line of slice.text.split("\n")) {
    const offset = next;
    next += Buffer.byteLength(line, "utf8") + 1;
    if (line.trim() === "") continue;
    let entry: Obj | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; }
    const timestamp = typeof entry?.timestamp === "string" ? { timestamp: entry.timestamp } : {};
    const message = entry?.type === "message" ? record(entry.message) : undefined;
    for (const [index, recorded] of (message ? [message] : entry ? deliveriesOf(entry) : []).entries()) {
      const item = itemOf(recorded);
      if (item === undefined) continue;
      const key = item.key ?? `@${offset}.${index}`;
      if (known.has(key) || seen.has(key)) continue;
      seen.add(key);
      items.push({ ...item, ...timestamp, offset, key });
    }
  }
  return { items, from: slice.from };
};

/**
 * Whether entries may come from `items` (of a slice starting at `from`) before byte offset `offset`: an assistant
 * message, or a user message other than the lane's launch prompt lies before it, or the file holds lines before the
 * slice. A tool result alone gives no entry.
 */
const earlierIn = ({ items, from }: SessionItems) => (offset: number): boolean =>
  from > 0 || items.some((item) => item.offset !== undefined && item.offset < offset && (item.role === "assistant"
    || (item.role === "user" && !isLaneLaunchPrompt(textOf(parsed(item.content))))));

/**
 * The items of `session` recorded from `since` on and before `until` (epoch ms), while a lane had it open. A session
 * resumed from elsewhere holds other work before that, and a fork the messages of the one it came from with their own
 * times. An item without a time, which only a live watch gave, goes with those around it. Once an older item lies in
 * the slice, nothing before the slice is asked for.
 */
export const openedItems = (
  { items, from }: SessionItems, { since, until = Infinity }: { readonly since: number; readonly until?: number },
): SessionItems => {
  const at = (item: OmoItem): number => item.timestamp === undefined ? NaN : Date.parse(item.timestamp);
  const start = items.findLastIndex((item) => at(item) < since) + 1;
  const opened = items.slice(start);
  const end = opened.findIndex((item) => at(item) >= until);
  return { items: end < 0 ? opened : opened.slice(0, end), from: start > 0 ? 0 : from };
};

/**
 * How many tokens of context the session held after its newest assistant message, as the model's usage counted them,
 * read from the tail of its file; undefined when the tail holds no usage or a compaction came after it.
 */
export const contextTokens = ({ text }: SessionSlice): number | undefined => {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"usage"') && !line.includes('"compaction"')) continue;
    const entry = record(parsed(line));
    if (entry?.type === "compaction") return undefined;
    const message = entry?.type === "message" ? record(entry.message) : undefined;
    const usage = message?.role === "assistant" ? record(message.usage) : undefined;
    const tokens = [usage?.input, usage?.cacheRead, usage?.cacheWrite, usage?.output]
      .reduce<number>((sum, n) => sum + (typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0), 0);
    if (tokens > 0) return tokens;
  }
  return undefined;
};

/**
 * The window of `session`, the items of the session's file, or a page of older entries when they end before one,
 * sanitized as an omo window is (`sanitizeConversation`), with their times when `times` asks, with `more` when the file
 * holds lines before them and `older` when `older` asks. Items that give no entry yet start after the file's start (it
 * holds only bookkeeping, or nothing: its line is too long to read, see `readSessionTail`) give their `from` as `older`
 * when asked, so the next page reads before it. The state is unknown (`null`), as only a live read tells it.
 */
export const sessionWindow = (
  session: SessionItems,
  input: Pick<
    OmoReadInput, "cwd" | "failed" | "titles" | "progress" | "times" | "thinking" | "thinkingText" | "older" | "onDemand"
  >,
): LaneConversation => {
  const { items, from } = session;
  const window = sanitizeConversation(
    input.times === true ? items : items.map(({ timestamp: _timestamp, ...item }) => item), from > 0, null, input.failed,
    input.titles === true ? { cwd: input.cwd } : undefined, input.progress, input.thinking === true,
    input.older === true ? earlierIn(session) : undefined, input.thinkingText === true, input.onDemand === true,
  );
  return input.older === true && window.entries.length === 0 && from > 0 ? { ...window, older: from } : window;
};

/**
 * `file`, the items of the session's file, with what a live watch saw end that the file does not hold, told by their
 * `key`: each message right after the ones that ended before it, and the results of the calls whose result message has
 * not come. omo may write a message late, or never when the write fails, so one the file lacks shows although the file
 * holds later ones. A delivery stands in the file from when it was queued, before messages that ended ahead of it, so
 * the place only moves forward. What ended before the first message the file holds lies before the file's items, and is
 * left to the older pages. A compaction changes nothing: the file keeps every line, and the watch what it saw.
 */
const withLive = (file: SessionItems, live: LiveMessages): SessionItems => {
  const held = new Map(file.items.map((item, index) => [item.key, index]));
  const known = live.items.some((item) => held.has(item.key));
  const missing = new Map<number, OmoItem[]>();
  let place = known ? -1 : file.items.length - 1;
  for (const item of live.items) {
    const at = held.get(item.key);
    if (at !== undefined) place = Math.max(place, at);
    else if (place >= 0 || !known) missing.set(place, [...(missing.get(place) ?? []), item]);
  }
  const items = [...(missing.get(-1) ?? []), ...file.items.flatMap((item, index) => [item, ...(missing.get(index) ?? [])])];
  const answered = new Set(items.map((item) => item.callId));
  return { ...file, items: [...items, ...[...live.results.values()].filter((result) => !answered.has(result.callId))] };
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

/** The JSONL file of omo session `session` in session directory `dir`, undefined when there is none. */
export const sessionPath = async (dir: string, session: string): Promise<string | undefined> => {
  const name = (await readdir(dir)).find((n) => n.endsWith(`_${session}.jsonl`));
  return name === undefined ? undefined : join(dir, name);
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
    const path = await sessionPath(dir, session);
    if (path === undefined) return undefined;
    const file = await open(path, "r");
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

/** The most items kept of one followed session: several windows of LANE_CONVERSATION_MAX_ENTRIES. */
const SESSION_ITEMS_MAX = 1_000;
/** How many sessions are followed at once; past it the one read longest ago is dropped. */
const SESSION_FILES_MAX = 8;

/**
 * A session file followed so far: its `path` and inode, the byte offset after its last whole line read (`end`), its
 * newest items, and the keys of all its items read.
 */
type Followed = SessionItems & {
  readonly path: string; readonly ino: number; readonly end: number; readonly keys: ReadonlySet<string>;
};

/**
 * What `known` became: the lines the file gained since are read and added. Undefined when the file is no longer the one
 * read (replaced, shorter, or with no line end where the last line read ended), or cannot be read.
 */
const readOn = async (known: Followed): Promise<Followed | undefined> => {
  if (known.end === 0) return undefined;
  let file: FileHandle;
  try { file = await open(known.path, "r"); } catch { return undefined; }
  try {
    const { ino, size } = await file.stat();
    if (ino !== known.ino || size < known.end) return undefined;
    if (size === known.end) return known;
    const buffer = Buffer.alloc(size - known.end + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, known.end - 1);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes[0] !== 0x0a) return undefined;
    // The last line may still be on its way: it is read once it ends.
    const added = bytes.subarray(1, bytes.lastIndexOf(0x0a) + 1);
    if (added.length === 0) return known;
    const { items } = sessionItems({ text: added.toString("utf8"), from: known.end }, known.keys);
    return newest({ ...known, items: [...known.items, ...items], end: known.end + added.length, keys: keysOf(items, known.keys) });
  } finally {
    await file.close();
  }
};

const keysOf = (items: readonly OmoItem[], known: ReadonlySet<string> = new Set()): ReadonlySet<string> =>
  items.length === 0 ? known : new Set([...known, ...items.flatMap((item) => item.key ?? [])]);

/** `followed` with its newest SESSION_ITEMS_MAX items alone; the ones before them are read as pages. */
const newest = (followed: Followed): Followed => {
  if (followed.items.length <= SESSION_ITEMS_MAX) return followed;
  const items = followed.items.slice(-SESSION_ITEMS_MAX);
  return { ...followed, items, from: items[0]!.offset! };
};

/** Session `session`'s file in `dir`, read from its tail (`readSessionTail`), to follow from there. */
const follow = async (dir: string, session: string): Promise<Followed | undefined> => {
  try {
    const path = await sessionPath(dir, session);
    if (path === undefined) return undefined;
    const { ino } = await stat(path);
    const slice = await readSessionTail(dir, session);
    if (slice === undefined) return undefined;
    const text = slice.text.slice(0, slice.text.lastIndexOf("\n") + 1);
    const { items, from } = sessionItems({ text, from: slice.from });
    return newest({ path, ino, items, from, end: slice.from + Buffer.byteLength(text, "utf8"), keys: keysOf(items) });
  } catch {
    return undefined;
  }
};

/**
 * The newest items of the session files whose conversations are read, kept between reads: a working lane's is read
 * several times a second and only grows, so each read takes the lines added since the last one rather than the whole
 * tail again. Reads of one session follow each other.
 */
export class SessionFiles {
  private readonly files = new Map<string, Promise<Followed | undefined>>();

  read(dir: string, session: string): Promise<SessionItems | undefined> {
    const key = join(dir, session);
    const before = this.files.get(key) ?? Promise.resolve(undefined);
    const reading = before.then(async (known) => (known && await readOn(known)) ?? follow(dir, session));
    this.files.delete(key);
    this.files.set(key, reading);
    if (this.files.size > SESSION_FILES_MAX) this.files.delete(this.files.keys().next().value!);
    return reading;
  }
}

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
 * Reads a watched session (`live`) from its file and what the watch saw end since (`withLive`), asking omo nothing: its
 * state is `running` while the watch sees it work. Else, or while the file gives no window, reads the session from its
 * subscribed terminal, avoiding the CLI's discovery of unrelated endpoints. If unavailable, runs
 * `omo thread read --limit --max-bytes --json` in the lane's `cwd` (omo resolves
 * threads in the caller's workspace), retrying once with `--all-scope` when omo finds no such thread there
 * (`not_found`) or finds it outside that workspace (`scope_denied`). The read gives the session's state, and the
 * transcript the window (`sessionWindow`), whenever it is readable and gives an entry or, with `older`, an offset to
 * page back from: so with `older` an answer that says more exist always says where. Only without that is the read's own
 * window sanitized (`sanitizeConversation`), with no deliveries, times or `older`; whether more exist is then what a
 * readable transcript says, else what the read does.
 * A session omo refuses as too large for its live read (`message_too_large`, at any limit), or cannot read because
 * its host is down (`host_unavailable`) or cannot be reached (`device_unavailable`), or whose read timed out (after
 * OMO_READ_FALLBACK_TIMEOUT_MS when there is a transcript, else OMO_READ_TIMEOUT_MS), is answered from the transcript
 * alone, with no state. With `since` only the file and the watch give entries, none when neither has any yet: omo's own
 * reads give no times to tell the lane's messages by. Throws an error saying why on a missing binary, a non-zero exit,
 * a timeout,
 * unparsable output, or an omo error (a timeout or one of those three is answered from the transcript when it is
 * readable).
 */
export const omoThreadRead = async (run: Runner, input: OmoReadInput): Promise<LaneConversation> => {
  const { since } = input;
  const transcript = async (): Promise<SessionItems | undefined> =>
    await input.transcript?.().catch(() => undefined) ?? (since === undefined ? undefined : { items: [], from: 0 });
  const windowOf = (session: SessionItems): LaneConversation =>
    sessionWindow(since === undefined ? session : openedItems(session, { since }), input);
  const gives = (window: LaneConversation): boolean =>
    since !== undefined || window.entries.length > 0 || window.older !== undefined;
  if (input.live !== undefined) {
    const file = await transcript();
    const live = input.live();
    if (file !== undefined && live !== undefined) {
      const window = windowOf(withLive(file, live));
      if (gives(window)) return { ...window, state: input.busy ? "running" : null };
    }
  }
  const terminal = await terminalRead(input).catch(() => undefined);
  let read = terminal ?? await once(run, input, false);
  if ("scoped" in read) read = await once(run, input, true);
  if ("error" in read) {
    const slice = read.fromFile === true ? await transcript() : undefined;
    if (slice === undefined) throw new Error(read.error);
    return windowOf(slice);
  }
  const state = typeof read.answer.state === "string" ? read.answer.state : null;
  const slice = await transcript();
  if (slice !== undefined) {
    const window = windowOf(slice);
    if (gives(window)) return { ...window, state };
  }
  const items = (read.answer.items as unknown[]).flatMap((item) => {
    const i = record(item);
    return i && typeof i.role === "string" && typeof i.content === "string" ? [{ role: i.role, content: i.content }] : [];
  });
  return sanitizeConversation(
    items, slice === undefined ? read.answer.truncated === true : slice.from > 0, state, input.failed,
    input.titles === true ? { cwd: input.cwd } : undefined, input.progress, input.thinking === true, undefined,
    input.thinkingText === true, input.onDemand === true,
  );
};
