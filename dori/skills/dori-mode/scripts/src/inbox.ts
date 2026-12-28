import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { firstMentionAt, toodoReadSince } from "./lead-wakes.ts";
import { outcomeLane } from "./lane-outcomes.ts";
import { toodoChatEventId } from "./messenger/toodo-chat.ts";
import { dropFile, publishReceipt, receiptPaths, writeDurable } from "./receipts.ts";
import { type Lane, statusOf } from "./registry.ts";

/**
 * The lead's read path for delivered events (`dori inbox take`). It prints lead-events.log from the take cursor to the
 * last complete line, at most `maxBytes` of whole lines, and records a pending take for exactly what it printed under a
 * fresh `take-<hex>` token named on the output's last line. `dori confirm <token>` publishes it as the immutable take
 * receipt; until then the next take prints the same events again, so an output cut off loses nothing. The supervisor
 * consumes the receipts (supervise-journal.ts consumeTakes), moves its cursor and publishes it
 * as state/inbox-cursor.json, so this CLI never opens the supervisor's store or lock.
 */

export const EVENT_LOG = "lead-events.log";
const CURSOR_FILE = "inbox-cursor.json";

const TAKES_DIR = "takes";
export const takesDir = (stateDir: string): string => join(stateDir, TAKES_DIR);
const cursorPath = (stateDir: string): string => join(stateDir, CURSOR_FILE);

export class InboxError extends Error {}

type TakeReceipt = { readonly path: string; readonly offset: number; readonly at: number };

const offsetOk = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Take receipts waiting for the supervisor; unreadable or malformed files are skipped (and never dropped). */
export const pendingTakes = (stateDir: string): TakeReceipt[] => {
  return receiptPaths(takesDir(stateDir)).flatMap((path) => {
    try {
      const { offset, at } = JSON.parse(readFileSync(path, "utf8")) as { offset?: unknown; at?: unknown };
      if (!offsetOk(offset)) return [];
      return [{ path, offset, at: typeof at === "number" && Number.isFinite(at) ? at : statSync(path).mtimeMs }];
    } catch { return []; }
  });
};

export const dropTake = dropFile;

export const readCursorFile = (stateDir: string): number | undefined => {
  try {
    const { offset } = JSON.parse(readFileSync(cursorPath(stateDir), "utf8")) as { offset?: unknown };
    return offsetOk(offset) ? offset : undefined;
  } catch { return undefined; }
};

export const writeCursorFile = (stateDir: string, offset: number): void => {
  writeDurable(cursorPath(stateDir), JSON.stringify({ offset }));
};

/**
 * Where the next take starts: the published cursor or any receipt the supervisor has not consumed yet, whichever is
 * further. Receipts are dropped only after the cursor file covers them, so this never goes backwards.
 */
export const takeCursor = (stateDir: string): number | undefined => {
  const cursor = readCursorFile(stateDir);
  if (cursor === undefined) return undefined;
  return Math.max(cursor, ...pendingTakes(stateDir).map((receipt) => receipt.offset));
};

type LogLine = { readonly text: string; readonly end: number };

/** The complete lines (ending in a newline) of `path` from byte `from`; a partial last line is left out. */
export const completeLines = (path: string, from: number): LogLine[] => {
  let size: number;
  try { size = statSync(path).size; } catch { return []; }
  if (size <= from) return [];
  const data = Buffer.alloc(size - from);
  const fd = openSync(path, "r");
  try {
    let at = 0;
    while (at < data.length) {
      const read = readSync(fd, data, at, data.length - at, from + at);
      if (read === 0) break;
      at += read;
    }
  } finally { closeSync(fd); }
  const lines: LogLine[] = [];
  let start = 0;
  for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, start)) {
    lines.push({ text: data.subarray(start, nl).toString("utf8"), end: from + nl + 1 });
    start = nl + 1;
  }
  return lines;
};

export type TakenEvent = { readonly id: string; readonly line: string; readonly meta?: { readonly lane?: string; readonly thread?: string; readonly cwd?: string } };

/** The string lane/thread/cwd of a log line's `meta` field; undefined when it has none (or only malformed parts). */
const metaOf = (value: unknown): TakenEvent["meta"] => {
  if (typeof value !== "object" || value === null) return undefined;
  const { lane, thread, cwd } = value as Record<string, unknown>;
  const meta = {
    ...(typeof lane === "string" && lane ? { lane } : {}),
    ...(typeof thread === "string" && thread ? { thread } : {}),
    ...(typeof cwd === "string" && cwd ? { cwd } : {}),
  };
  return Object.keys(meta).length ? meta : undefined;
};

/** One delivery log line as `{id, line, meta?}`; a line that does not parse keeps its raw text under the id `?`. */
export const parseLogLine = (text: string): TakenEvent => {
  try {
    const event = JSON.parse(text) as { id?: unknown; line?: unknown; meta?: unknown };
    if (typeof event.id === "string" && typeof event.line === "string") {
      const meta = metaOf(event.meta);
      return { id: event.id, line: event.line, ...(meta ? { meta } : {}) };
    }
  } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  return { id: "?", line: text };
};

export type Take = {
  readonly events: readonly TakenEvent[];
  /** The end of the last printed line: what the receipt covers. */
  readonly offset: number;
  /** Complete lines (and their bytes) left past `offset` because of the byte bound. */
  readonly more?: { readonly lines: number; readonly bytes: number };
  /** The `take-<hex>` token whose `dori confirm` publishes the receipt for the printed range. */
  readonly token?: string;
};

/** Takes printed but not confirmed yet: `<stateDir>/take-pending/<token>.json`, the receipt payload as written. */
const TAKE_PENDING_DIR = "take-pending";
export const TAKE_TOKEN = /^take-[0-9a-f]{8}$/;
const PENDING_MAX_AGE_MS = 24 * 60 * 60_000;
const pendingDir = (stateDir: string): string => join(stateDir, TAKE_PENDING_DIR);
const pendingPath = (stateDir: string, token: string): string => join(pendingDir(stateDir), `${token}.json`);

/** Drops pending takes older than a day: their events were printed again by every later take. */
const prunePending = (stateDir: string, now: number): void => {
  let names: string[];
  try { names = readdirSync(pendingDir(stateDir)); } catch { return; }
  for (const name of names) {
    const path = join(pendingDir(stateDir), name);
    try { if (now - statSync(path).mtimeMs > PENDING_MAX_AGE_MS) dropFile(path); } catch { /* gone meanwhile */ }
  }
};

/** What a take printed, as its pending record and then its receipt hold it; `places` as pendPlacesShown added them. */
type TakePayload = { readonly offset: number; readonly ids: readonly string[]; readonly at: number; readonly session: string; readonly places?: readonly string[] };

const pendTake = (stateDir: string, payload: TakePayload): string => {
  prunePending(stateDir, payload.at);
  mkdirSync(pendingDir(stateDir), { recursive: true });
  const token = `take-${randomBytes(4).toString("hex")}`;
  writeDurable(pendingPath(stateDir, token), JSON.stringify(payload));
  return token;
};

export const TAKE_UNKNOWN_NEXT = "run dori inbox take again; it reprints every event not confirmed, then run the dori confirm command on its last line";

/**
 * `dori confirm take-<hex>`: publishes the pending take as its take receipt (the payload unchanged, so the supervisor
 * consumes it as before), records its chat places as shown to its session, and removes the pending file. Returns the
 * receipt path; an unknown or used token throws.
 */
export const confirmTake = (stateDir: string, token: string): string => {
  const path = pendingPath(stateDir, token);
  let payload: Partial<TakePayload>;
  try { payload = JSON.parse(readFileSync(path, "utf8")) as Partial<TakePayload>; } catch {
    throw new InboxError(`CONFIRM_TAKE_UNKNOWN ${token}: no pending take has this token (already confirmed, expired, or never printed); ${TAKE_UNKNOWN_NEXT}`);
  }
  recordPlacesShown(stateDir, payload.session, payload.places ?? []);
  const receipt = publishReceipt(stateDir, TAKES_DIR, typeof payload.at === "number" ? payload.at : Date.now(), payload);
  dropFile(path);
  return receipt;
};

/**
 * The chat places whose earlier conversation the current lead session was shown (chat-history.ts), as `{session, places}`.
 * Only the newest session is kept: another session starts with none. It is recorded when the take is confirmed, so a take
 * that was cut off prints the conversation again.
 */
const HISTORY_SHOWN_FILE = "history-shown.json";
export const placesShown = (stateDir: string, session: string | undefined): ReadonlySet<string> => {
  if (!session) return new Set();
  try {
    const shown = JSON.parse(readFileSync(join(stateDir, HISTORY_SHOWN_FILE), "utf8")) as { session?: unknown; places?: unknown } | null;
    return new Set(shown?.session === session && Array.isArray(shown.places) ? shown.places.filter((ref): ref is string => typeof ref === "string") : []);
  } catch { return new Set(); }
};
/** Adds the chat `places` whose earlier conversation the take of `token` prints to its pending record. */
export const pendPlacesShown = (stateDir: string, token: string, places: readonly string[]): void => {
  const path = pendingPath(stateDir, token);
  writeDurable(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as TakePayload), places }));
};
const recordPlacesShown = (stateDir: string, session: string | undefined, places: readonly string[]): void => {
  const shown = placesShown(stateDir, session);
  if (!session || places.every((ref) => shown.has(ref))) return;
  writeDurable(join(stateDir, HISTORY_SHOWN_FILE), JSON.stringify({ session, places: [...new Set([...shown, ...places])] }));
};

/**
 * Takes the delivered events past the cursor: whole lines only, at most `maxBytes` of them, but always at least one so
 * a single long line cannot block progress. Unless `peek`, records a pending take for exactly the printed range and
 * returns its token; `confirmTake` turns it into the receipt. Nothing new records nothing.
 */
export const take = (stateDir: string, options: { readonly maxBytes: number; readonly peek?: boolean; readonly now: number; readonly session?: string }): Take => {
  const from = takeCursor(stateDir);
  if (from === undefined) throw new InboxError(`INBOX_UNAVAILABLE the supervisor has not published ${cursorPath(stateDir)} yet; read the end of ${join(stateDir, EVENT_LOG)} instead`);
  const lines = completeLines(join(stateDir, EVENT_LOG), from);
  const printed: LogLine[] = [];
  let start = from;
  for (const line of lines) {
    if (printed.length && line.end - from > options.maxBytes) break;
    printed.push(line);
    start = line.end;
  }
  const events = printed.map((line) => parseLogLine(line.text));
  const rest = lines.slice(printed.length);
  const more = rest.length ? { lines: rest.length, bytes: (rest.at(-1)?.end ?? start) - start } : undefined;
  if (!printed.length || options.peek) return { events, offset: start, ...(more ? { more } : {}) };
  const token = pendTake(stateDir, { offset: start, ids: events.map((event) => event.id), at: options.now, session: options.session ?? "" });
  return { events, offset: start, ...(more ? { more } : {}), token };
};

/** Event ids the lead has seen without taking them (acked, or printed by SEND_STALE); the newest SEEN_MAX are kept. */
const SEEN_FILE = "seen-owner.json";
const SEEN_MAX = 500;
const readSeen = (stateDir: string): string[] => {
  try {
    const ids: unknown = JSON.parse(readFileSync(join(stateDir, SEEN_FILE), "utf8"));
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
};
export const recordSeen = (stateDir: string, ids: readonly string[]): void => {
  if (!ids.length) return;
  const merged = [...new Set([...readSeen(stateDir), ...ids])];
  writeDurable(join(stateDir, SEEN_FILE), JSON.stringify(merged.slice(-SEEN_MAX)));
};

/** When `dori ack` acked each owner message (event id -> ms), the time it reached the lead; the newest SEEN_MAX are kept. */
const ACKED_FILE = "acked-owner.json";
const readAcked = (stateDir: string): Map<string, number> => {
  try {
    const acked: unknown = JSON.parse(readFileSync(join(stateDir, ACKED_FILE), "utf8"));
    if (typeof acked !== "object" || acked === null || Array.isArray(acked)) return new Map();
    return new Map(Object.entries(acked).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
  } catch { return new Map(); }
};
/** Records `at` as the ack time of `ids`; a message acked again keeps its first ack time. */
export const recordAcked = (stateDir: string, ids: readonly string[], at: number): void => {
  if (!ids.length) return;
  const acked = readAcked(stateDir);
  for (const id of ids) if (!acked.has(id)) acked.set(id, at);
  writeDurable(join(stateDir, ACKED_FILE), JSON.stringify(Object.fromEntries([...acked].slice(-SEEN_MAX))));
};

/**
 * Owner messages `dori ack` acked that no reply has answered yet (event id -> {ref, at}), the newest SEEN_MAX kept.
 * `dori launch` refuses while any is here; `dori send` and `dori handled` clear them.
 */
const AWAITING_REPLY_FILE = "awaiting-reply.json";
type AwaitingReply = { readonly id: string; readonly ref: string; readonly at: number };
export const readAwaitingReply = (stateDir: string): AwaitingReply[] => {
  try {
    const entries: unknown = JSON.parse(readFileSync(join(stateDir, AWAITING_REPLY_FILE), "utf8"));
    if (typeof entries !== "object" || entries === null || Array.isArray(entries)) return [];
    return Object.entries(entries).flatMap(([id, value]) => {
      const { ref, at } = (value ?? {}) as { ref?: unknown; at?: unknown };
      return typeof ref === "string" && typeof at === "number" && Number.isFinite(at) ? [{ id, ref, at }] : [];
    });
  } catch { return []; }
};
const writeAwaitingReply = (stateDir: string, entries: readonly AwaitingReply[]): void => {
  writeDurable(join(stateDir, AWAITING_REPLY_FILE), JSON.stringify(Object.fromEntries(entries.slice(-SEEN_MAX).map((e) => [e.id, { ref: e.ref, at: e.at }]))));
};
/** Records acked owner messages (canonical chat ref, message id) as awaiting a reply; one acked again keeps its first time. */
export const recordAwaitingReply = (stateDir: string, pairs: readonly { readonly ref: string; readonly id: number }[], at: number): void => {
  if (!pairs.length) return;
  const entries = readAwaitingReply(stateDir);
  const known = new Set(entries.map((e) => e.id));
  for (const { ref, id } of pairs) {
    const eventId = toodoChatEventId(id);
    if (known.has(eventId)) continue;
    known.add(eventId);
    entries.push({ id: eventId, ref, at });
  }
  writeAwaitingReply(stateDir, entries);
};
/** A reply posted at `ref` answers every acked message there; `ids` (message ids) are cleared wherever they were. */
export const clearAwaitingReply = (stateDir: string, ref: string | undefined, ids: readonly number[] = []): void => {
  const entries = readAwaitingReply(stateDir);
  const handled = new Set(ids.map(toodoChatEventId));
  const rest = entries.filter((e) => e.ref !== ref && !handled.has(e.id));
  if (rest.length !== entries.length) writeAwaitingReply(stateDir, rest);
};
/** The `<ref> <messageId>` list and the next step for a refusal while acked messages await a reply; undefined when none do. */
export const unansweredOwnerMessages = (stateDir: string): string | undefined => {
  const entries = readAwaitingReply(stateDir);
  const message = (e: AwaitingReply): string => e.id.slice(e.id.indexOf(":") + 1);
  const [first] = entries;
  if (!first) return undefined;
  return `owner message(s) ${entries.map((e) => `${e.ref} ${message(e)}`).join(", ")} acked but not answered; reply first with dori send --to ${first.ref} --text TEXT --handles ${message(first)}, or mark it handled with dori handled ${first.ref} ${message(first)} --reply ID|--task N`;
};

/**
 * `dori send --handles`'s Toodo read check: the SEND_TOODO_UNREAD warning when the lead session (`sessionFile`, its omo
 * session .jsonl) called no Toodo read tool since the handled owner messages at `ref` arrived, else undefined. They
 * arrived at the earliest ack time among them; when none was acked, at the first session record naming `<ref> <id>`
 * (the INBOUND line), else at the session's start. No session file, or one that cannot be read: no warning. The check
 * applies only to a reply `text` that names a task (#N), since only such a reply can state task status.
 */
const NAMES_TASK = /(?<![\w&])#\d+/;
export const sendToodoUnread = (stateDir: string, ref: string, handled: readonly number[], text: string, sessionFile: string | undefined): string | undefined => {
  if (!handled.length || !sessionFile || !NAMES_TASK.test(text)) return undefined;
  const acked = readAcked(stateDir);
  const ackTimes = handled.flatMap((id) => acked.get(toodoChatEventId(id)) ?? []);
  try {
    const since = ackTimes.length ? Math.min(...ackTimes) : firstMentionAt(sessionFile, handled.map((id) => `${ref} ${id}`)) ?? 0;
    if (toodoReadSince(sessionFile, since)) return undefined;
  } catch (e) {
    if (e instanceof Error) return undefined;
    throw e;
  }
  const list = handled.join(",");
  return `SEND_TOODO_UNREAD ${ref} ${list}: this reply was written without reading Toodo since owner message(s) ${list} arrived; read the current state first with get_task {"id": N}, search_tasks {"query": "..."} or list_tasks before stating task status (the reply was posted)`;
};

/** How many unseen owner messages SEND_STALE prints, and how much of each it shows. */
const STALE_PREVIEW_MAX = 5;
const STALE_PREVIEW_CHARS = 160;
const OWNER_INBOUND = /^INBOUND (toodo:(?:channel|thread)\/\d+) (\d+) owner(?: (.*))?$/s;

/** The owner chat messages among `events` (INBOUND owner lines), in order. */
export const ownerMessages = (events: readonly TakenEvent[]): { readonly ref: string; readonly id: number }[] =>
  events.flatMap((event) => {
    const m = OWNER_INBOUND.exec(event.line);
    if (!m || event.id !== toodoChatEventId(Number(m[2]))) return [];
    return [{ ref: m[1] ?? "", id: Number(m[2]) }];
  });

/** The owner chat messages among `events` not acked yet, in order: what `dori inbox take` acks. */
export const unackedOwnerMessages = (stateDir: string, events: readonly TakenEvent[]): { readonly ref: string; readonly id: number }[] => {
  const acked = readAcked(stateDir);
  return ownerMessages(events).filter((m) => !acked.has(toodoChatEventId(m.id)));
};

/**
 * `dori send`'s stale guard: owner messages at `ref` (a canonical Toodo chat ref) that reached the journal and the lead
 * has not seen. Seen = taken (at or before the take cursor), acked, printed by an earlier SEND_STALE, or among
 * `answered` (the messages the post marks handled). Returns their count and at most `max` lines
 * `UNREAD <ref> <messageId> <preview>` (then `UNREAD_MORE <ref> <n>`), and records the printed ones as seen, so a resend
 * after merging them goes through. No published cursor: nothing to compare, not stale.
 */
export const staleOwnerMessages = (
  stateDir: string, ref: string, answered: readonly number[] = [], max = STALE_PREVIEW_MAX,
): { readonly count: number; readonly lines: string[] } => {
  const from = takeCursor(stateDir);
  if (from === undefined) return { count: 0, lines: [] };
  const seen = new Set([...readSeen(stateDir), ...answered.map(toodoChatEventId)]);
  const unseen: { readonly id: string; readonly text: string }[] = [];
  for (const { text } of completeLines(join(stateDir, EVENT_LOG), from)) {
    const event = parseLogLine(text);
    const m = OWNER_INBOUND.exec(event.line);
    if (!m || m[1] !== ref || event.id !== toodoChatEventId(Number(m[2])) || seen.has(event.id)) continue;
    const body = (m[3] ?? "").replace(/\s+/g, " ").trim();
    const preview = body.length > STALE_PREVIEW_CHARS ? `${body.slice(0, STALE_PREVIEW_CHARS)}...` : body;
    unseen.push({ id: event.id, text: `UNREAD ${ref} ${m[2]}${preview ? ` ${preview}` : ""}` });
  }
  if (!unseen.length) return { count: 0, lines: [] };
  const shown = unseen.slice(0, max);
  recordSeen(stateDir, shown.map((event) => event.id));
  return {
    count: unseen.length,
    lines: [...shown.map((event) => event.text), ...(unseen.length > max ? [`UNREAD_MORE ${ref} ${unseen.length - max}`] : [])],
  };
};

/** Held launches carried across a cold start, printed until the launch queue clears. */
const CARRIED_FILE = "carried.json";
type Carried = { readonly kind: "held"; readonly id: string; readonly line: string };

export const readCarried = (stateDir: string): Carried[] => {
  let list: unknown;
  try { list = JSON.parse(readFileSync(join(stateDir, CARRIED_FILE), "utf8")); } catch { return []; }
  return Array.isArray(list)
    ? list.filter((item: Partial<Carried>) => item?.kind === "held" && typeof item.id === "string" && typeof item.line === "string")
    : [];
};

/** Durable like the cursor file; an empty list removes the file. */
export const writeCarried = (stateDir: string, items: readonly Carried[]): void => {
  if (items.length) writeDurable(join(stateDir, CARRIED_FILE), JSON.stringify(items));
  else dropTake(join(stateDir, CARRIED_FILE));
};

export const takeCarriedReminders = (stateDir: string): string[] =>
  readCarried(stateDir).map((item) => `${item.id}\t${item.line}`);

/** Owner chat lines. */
const OWNER_LINE = /^INBOUND\b/;
/** The owner's sticky notes: listed right after the owner chat, under `## memo`, and never counted as chat to answer. */
const MEMO_LINE = /^STICKY_NOTE\b/;

const metaHeader = (meta: TakenEvent["meta"]): string =>
  `## ${[meta?.lane ? `lane ${meta.lane}` : "", meta?.thread ? `thread ${meta.thread}` : "", meta?.cwd ? `cwd ${meta.cwd}` : ""].filter(Boolean).join("  ")}`;

/**
 * The CLI's output for a take: one `id<TAB>line` per event, then `INBOX_MORE <lines> <bytes> <token>` when more wait or
 * `INBOX_END <token>` when none do (a peek has no token: INBOX_MORE without it, no INBOX_END), or INBOX_EMPTY when there
 * was nothing.
 * When any event carries meta, the events are grouped under `## lane <lane>  thread <thread>  cwd <cwd>` headers in
 * first-seen order (absent parts omitted), and the events without meta follow under `## other`. Owner chat leads under
 * `## owner` and the owner's sticky notes follow under `## memo`, ahead of the lane groups. An event `resolves`
 * accepts (one that opens a decision obligation) reads `id<TAB>[resolve] line`.
 */
export const takeOutput = (result: Take, resolves: (line: string) => boolean = () => false): string[] => {
  if (!result.events.length) return ["INBOX_EMPTY"];
  const text = (event: TakenEvent): string => `${event.id}\t${resolves(event.line) ? "[resolve] " : ""}${event.line}`;
  // Owner chat leads, whatever lane groups follow: it never hides behind lane output (log order kept within each part).
  const ownerEvents: TakenEvent[] = [];
  const memoEvents: TakenEvent[] = [];
  const rest: TakenEvent[] = [];
  for (const event of result.events) (OWNER_LINE.test(event.line) ? ownerEvents : MEMO_LINE.test(event.line) ? memoEvents : rest).push(event);
  const events = [...ownerEvents, ...memoEvents, ...rest];
  let body: string[];
  if (events.some((event) => event.meta)) {
    const groups = new Map<string, string[]>();
    const owner = ownerEvents.map(text);
    const memo = memoEvents.map(text);
    const other: string[] = [];
    for (const event of rest) {
      if (!event.meta) { other.push(text(event)); continue; }
      const header = metaHeader(event.meta);
      const lines = groups.get(header);
      if (lines) lines.push(text(event));
      else groups.set(header, [text(event)]);
    }
    body = [...(owner.length ? ["## owner", ...owner] : []), ...(memo.length ? ["## memo", ...memo] : []), ...[...groups].flatMap(([header, lines]) => [header, ...lines]), ...(other.length ? ["## other", ...other] : [])];
  } else body = events.map(text);
  return [
    ...body,
    ...(result.more ? [`INBOX_MORE ${result.more.lines} ${result.more.bytes}${result.token ? ` ${result.token}` : ""}`] : result.token ? [`INBOX_END ${result.token}`] : []),
  ];
};

/**
 * One `PAUSED_LANE <ref> <key>: ...` line per (owner chat ref in the batch, paused open lane whose thread is that ref), in event order,
 * so the lead resumes the lane when the owner says to go on instead of reading its stall as an answer. Lane threads are stored
 * in the same canonical `toodo:thread/<id>` form INBOUND lines use.
 */
export const pausedLaneNotices = (events: readonly { readonly line: string }[], lanes: readonly Pick<Lane, "key" | "thread" | "closedAt" | "status">[]): string[] => {
  const notices: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const ref = OWNER_INBOUND.exec(event.line)?.[1];
    if (ref === undefined) continue;
    for (const lane of lanes) {
      const id = `${ref} ${lane.key}`;
      if (lane.thread !== ref || statusOf(lane) !== "paused" || seen.has(id)) continue;
      seen.add(id);
      notices.push(`PAUSED_LANE ${id}: lane ${lane.key} in this thread is paused; when the owner says to go on, run dori resume ${lane.key} (dori resume --blocker TEXT resumes every lane that reported the same blocker)`);
    }
  }
  return notices;
};

/**
 * The one-line checklist for a taken batch that mixes owner chat (INBOUND) with lane outcome obligations (an
 * outcome event, a REPORT_OPEN listing, or an UNREPORTED warning): `checklist:<first id>\tCHECKLIST this batch owes: ...`, in the same
 * id<TAB>line shape as the other lines. `lines` are id<TAB>line texts (events plus reminders). Undefined unless both
 * kinds are present.
 */
export const checklistLine = (lines: readonly string[]): string | undefined => {
  const owners = new Set<string>();
  const lanes: string[] = [];
  let firstId: string | undefined;
  for (const text of lines) {
    const tab = text.indexOf("\t");
    if (tab < 0) continue;
    const id = text.slice(0, tab);
    const line = text.slice(tab + 1);
    firstId ??= id;
    if (OWNER_LINE.test(line)) owners.add(id);
    const lane = outcomeLane(line) ?? (line.startsWith("UNREPORTED ") || line.startsWith("REPORT_OPEN ") ? line.split(" ")[1] : undefined);
    if (lane && !lanes.includes(lane)) lanes.push(lane);
  }
  const owner = owners.size;
  if (!owner || !lanes.length || firstId === undefined) return undefined;
  return `checklist:${firstId}\tCHECKLIST this batch owes: reply to ${owner} owner message(s); report lane ${lanes.join(", ")} (dori reported <key> --text SUBJECT --owner ... --next ...)`;
};
