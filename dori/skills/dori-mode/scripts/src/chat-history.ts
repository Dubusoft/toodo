import { readFileSync } from "node:fs";

import { ownerMessages, placesShown, type TakenEvent } from "./inbox.ts";
import { parseToodoRef, type ToodoChat, type ToodoChatMessage, toodoRef } from "./messenger/toodo-chat.ts";

/**
 * The earlier conversation `dori inbox take` prints above the owner's messages, so a lead on a new session knows what a
 * short answer refers to: the messages before them in the same channel or thread, once per session and place. They are
 * printed for reference and are no events: nothing here acks them.
 */

/** The most earlier messages shown for one channel or thread. */
const PLACE_MESSAGES = 10;
/** The most bytes one take adds, headers included, whatever the number of places. */
export const HISTORY_MAX_BYTES = 8192;
/** The most bytes of one message's text; a longer one keeps its start and its end, where a question usually is. */
const MESSAGE_BYTES = 3072;
/** A message that fits only when cut below this is left out. */
const MESSAGE_MIN_BYTES = 64;
/** Text is wrapped at this many characters, since omo clamps longer lines of a tool's output. */
const LINE_CHARS = 350;

const HEADER = "HISTORY The indented messages below are the earlier conversation, for reference only: they were delivered before, so never ack, answer or carry out one of them again. The owner's new messages are the INBOUND lines. \"dori\" is you, in this session or an earlier one.";

const size = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);

/** `text` with its middle left out when it is over `max` bytes. */
const cut = (text: string, max: number): string => {
  const data = Buffer.from(text);
  if (data.length <= max) return text;
  const half = Math.floor(max / 2);
  // A character split at either edge decodes to U+FFFD, which is dropped.
  const head = data.subarray(0, half).toString("utf8").replace(/\uFFFD+$/, "");
  const tail = data.subarray(data.length - half).toString("utf8").replace(/^\uFFFD+/, "");
  return `${head}\n[... ${text.length - head.length - tail.length} characters left out ...]\n${tail}`;
};

/** `m` as a head line and its indented text in at most `room` bytes; undefined when not even a short cut fits. */
const messageLines = (m: ToodoChatMessage, room: number): string[] | undefined => {
  const at = m.at === undefined ? "" : ` ${new Date(m.at * 1000).toISOString().slice(0, 16)}Z`;
  const author = { user: "owner", agent: "dori", system: "toodo" }[m.author];
  const files = m.attachments.length ? ` [${m.attachments.length} file(s): ${m.attachments.map((a) => a.name.replace(/\s+/g, "_").slice(0, 40)).join(", ")}]` : "";
  for (let max = MESSAGE_BYTES; max >= MESSAGE_MIN_BYTES; max = Math.floor(max / 2)) {
    const text = cut(m.body, max).split(/\s*[\r\n]\s*/).flatMap((line) => line.match(new RegExp(`.{1,${LINE_CHARS}}`, "gu")) ?? []);
    const lines = [`HISTORY ${toodoRef(m.place)} ${m.id}${at} ${author}${files}`, ...text.map((line) => `  | ${line}`)];
    if (size(lines) <= room) return lines;
  }
  return undefined;
};

/** Whether the lead session of `sessionFile` posted a message itself: its `dori send` printed `SENT toodo:<id>`. */
const sentBy = (sessionFile: string | undefined): ((id: number) => boolean) => {
  let text = "";
  try { if (sessionFile) text = readFileSync(sessionFile, "utf8"); } catch { /* unreadable: nothing is known as sent */ }
  return (id) => text.includes(`SENT toodo:${id} `);
};

/**
 * The lines to print above the taken `events`: for each channel or thread of their owner messages that `session` has not
 * been shown yet, the latest messages before its newest owner message. No lines when there is nothing to add; `places`
 * are the channels and threads now shown. Throws when Toodo cannot be read.
 */
export const chatHistoryLines = async (
  chat: Pick<ToodoChat, "history">, stateDir: string, events: readonly TakenEvent[], session: { readonly id?: string; readonly file?: string },
): Promise<{ readonly lines: string[]; readonly places: string[] }> => {
  const inbound = ownerMessages(events);
  const shown = placesShown(stateDir, session.id);
  const places = [...new Set(inbound.map((m) => m.ref))].filter((ref) => !shown.has(ref));
  if (!places.length) return { lines: [], places };
  const sent = sentBy(session.file);
  const earlier = await Promise.all(places.map(async (ref) => {
    const batch = new Set(inbound.filter((m) => m.ref === ref).map((m) => m.id));
    // The owner messages of this batch come back too; they are left out, but what was posted between them is not.
    const messages = await chat.history(parseToodoRef(ref), Math.max(...batch) + 1, PLACE_MESSAGES + batch.size);
    return { ref, messages: messages.filter((m) => !batch.has(m.id) && !sent(m.id)).slice(-PLACE_MESSAGES) };
  }));
  const lines: string[] = [];
  const listed = earlier.filter((e) => e.messages.length);
  const done = earlier.filter((e) => !e.messages.length).map((e) => e.ref);
  let room = HISTORY_MAX_BYTES - size([HEADER]);
  for (const [i, { ref, messages }] of listed.entries()) {
    const place = parseToodoRef(ref);
    const where = place.kind === "channel" ? `"channel_id": ${place.id}` : `"thread_id": ${place.id}`;
    const head = (oldest: number): string =>
      `HISTORY ${ref}: to read further back, call the Toodo MCP tool list_chat {${where}, "before": ${oldest}}, or search_chat {"query": "...", ${where}}`;
    let oldest = (messages.at(-1)?.id ?? 0) + 1;
    // Every place gets an equal share of what is left; newest first, so what a short answer refers to is kept.
    let share = Math.floor(room / (listed.length - i)) - size([head(oldest)]);
    if (share < 0) break;
    const block: string[] = [];
    for (const m of messages.toReversed()) {
      const text = messageLines(m, share);
      if (!text) break;
      block.unshift(...text);
      share -= size(text);
      oldest = m.id;
    }
    const added = [head(oldest), ...block];
    lines.push(...added);
    room -= size(added);
    done.push(ref);
  }
  return { lines: lines.length ? [HEADER, ...lines] : [], places: done };
};
