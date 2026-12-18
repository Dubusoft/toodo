import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";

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
 * output and, when asked, one-line title ever leave it. The title is read from a few descriptive arguments only
 * (TITLE_KEYS); the assistant's thinking, every other tool call argument, and system items are dropped before anything
 * is answered.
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
 * `failed`: the ids of the tool calls a live watch saw end in an error (omo-watch.ts), whose entries say so. `titles`:
 * whether tool entries carry their call's one-line title (`toolTitle`); without it they are as they were before titles.
 * `runCwd`: where omo runs when the lane's `cwd` is gone (a closed lane's removed worktree); titles stay relative to
 * `cwd`.
 */
export type OmoReadInput = {
  readonly session: string; readonly cwd: string; readonly runCwd?: string; readonly failed?: ReadonlySet<string>;
  readonly titles?: boolean;
};

/** One item of `omo thread read --json`: `content` is a JSON string (a string, or an array of blocks). */
export type OmoItem = { readonly role: string; readonly content: string };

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
const textOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap((block) => {
    const b = record(block);
    return b?.type === "text" && typeof b.text === "string" && b.text !== "" ? [b.text] : [];
  }).join("\n\n");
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
const titleOf = (args: Obj | undefined, cwd: string): string | undefined => {
  if (!args) return undefined;
  const key = TITLE_KEYS.find((k) => typeof args[k] === "string" && args[k].trim() !== "");
  if (key === undefined) return undefined;
  let value = args[key] as string;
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
 * Sanitizes one window of omo items, oldest first, into conversation entries. User items give their text, except the
 * lane's launch prompt (`isLaneLaunchPrompt`, matched on its full text before any cut), which gives no entry; assistant
 * items their joined text blocks and one `tool` entry per tool call (its name, and its title when `titles` gives the
 * lane's cwd); each tool item's text is the output of the next unanswered call of the assistant message before it, in
 * order, so a call without one yet has output null. A tool entry whose output came is marked `failed` when its call's
 * id is in `failed`. System items, thinking blocks and tool call arguments other than the title's are dropped. An
 * entry's id hashes its item's role, raw content, and how many identical items came earlier in the window, so the same
 * item keeps its id in an overlapping window; a tool entry's id hashes its assistant item's id and the call's index.
 * Only the newest LANE_CONVERSATION_MAX_ENTRIES entries that fit CONVERSATION_MAX_BYTES are kept; `more` says older ones
 * exist (in the session or dropped here).
 */
export const sanitizeConversation = (
  items: readonly OmoItem[], truncated: boolean, state: string | null, failed: ReadonlySet<string> = new Set(),
  titles?: { readonly cwd: string },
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
    if (item.role === "tool") {
      const call = pending.shift();
      if (call === undefined) continue;
      const entry = entries[call.at];
      if (entry?.kind !== "tool") continue;
      const output = cut(textOf(value), LANE_CONVERSATION_OUTPUT_MAX);
      entries[call.at] = {
        kind: "tool", id: entry.id, name: entry.name, ...(entry.title !== undefined ? { title: entry.title } : {}),
        output: output.text, ...(output.truncated ? { truncated: true as const } : {}),
        ...(call.callId !== undefined && failed.has(call.callId) ? { failed: true as const } : {}),
      };
      continue;
    }
    const full = textOf(value);
    if (item.role === "user" && isLaneLaunchPrompt(full)) continue;
    const text = cut(full, LANE_CONVERSATION_TEXT_MAX);
    if (text.text.trim() !== "") entries.push({ kind: item.role, id, text: text.text, ...(text.truncated ? { truncated: true as const } : {}) });
    if (item.role !== "assistant") continue;
    pending = toolCallsOf(value, titles).map(({ name, title, callId }, index) => ({
      at: entries.push({
        kind: "tool", id: hash(id, String(index)), name, ...(title !== undefined ? { title } : {}), output: null,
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
 * (`not_found`) or finds it outside that workspace (`scope_denied`), and sanitizes the window (`sanitizeConversation`,
 * marking the calls in `failed`). Throws an error saying why on a missing binary, a non-zero exit, a timeout,
 * unparsable output, or an omo error.
 */
export const omoThreadRead = async (run: Runner, input: OmoReadInput): Promise<LaneConversation> => {
  let read = await once(run, input, false);
  if ("scoped" in read) read = await once(run, input, true);
  if ("error" in read) throw new Error(read.error);
  const items = (read.answer.items as unknown[]).flatMap((item) => {
    const i = record(item);
    return i && typeof i.role === "string" && typeof i.content === "string" ? [{ role: i.role, content: i.content }] : [];
  });
  return sanitizeConversation(
    items, read.answer.truncated === true, typeof read.answer.state === "string" ? read.answer.state : null, input.failed,
    input.titles === true ? { cwd: input.cwd } : undefined,
  );
};
