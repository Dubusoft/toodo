import type { LaneConversation, LaneConversationEntry } from "../../../../../src/lib/lane-conversation.ts";
import type { LaneOps } from "./lane-ops.ts";
import type { LaneSessionVisit } from "./lane-sessions.ts";
import type { Lane } from "./registry.ts";
import { redactSecrets } from "./redact.ts";

/*
 * The conversation of a closed lane as the numbered text its recording lane reads (session-record.ts). Every entry has
 * an ID that says who wrote it, so a record can name the entry each statement rests on and the supervisor can check it:
 * `U` the owner, `Q` the owner's answer to the agent's question form, `S` an automatic message, `A` the agent, `T` a
 * tool call. Secrets are masked before the text is written anywhere.
 */

/** The most bytes of a transcript: with the task list it stays below FILE_LIMITS (lane-file-contract.ts). */
export const TRANSCRIPT_MAX_BYTES = 240 * 1024;

/** The most characters of one agent message while the whole transcript does not fit. */
const SHORT_MESSAGE = 1_200;

/** Fewer characters than this from the owner, with no tool run, is a greeting or an exit rather than work. */
const SMALL_TALK_MAX = 10;

type EntryKind = "U" | "Q" | "S" | "A" | "T";
export type TranscriptEntry = { readonly id: string; readonly kind: EntryKind; readonly text: string; readonly at?: number };

export type Transcript = {
  readonly entries: readonly TranscriptEntry[];
  /** The session the conversation was read from, the lane's first when it had several open; when its runner says so. */
  readonly session?: string;
};

/** Lines of a tool's output that name what the work produced: a pull request, an issue, a commit, a push. */
const RESULT_LINE = /https:\/\/github\.com\/\S+\/(?:pull|commit|issues|releases)\/|^\[[^\]\n]+ [0-9a-f]{7,40}\]|^(?:\+ )?[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40} .*->/;
const RESULT_LINES_MAX = 6;

/** Messages the supervisor, the lead or omo put into a session under the user's role. */
const AUTOMATIC = /^\s*(?:\[(?:LEAD|system|dori)\]|<system-reminder>)/;
/** The owner's answer to a question of the lane's that reached it through the chat (decision-delivery.ts). */
const RELAYED_ANSWER = /^\s*\[dori\] Owner answered /;

/** What omo's question tool says once the owner answered; it also answers that a question was accepted or refused. */
const ANSWERED = /^The user (?:answered|responded)\b/;

const toolText = (entry: Extract<LaneConversationEntry, { kind: "tool" }>): string => {
  const results = (entry.output ?? "").split("\n").map((line) => line.trim())
    .filter((line) => RESULT_LINE.test(line)).slice(0, RESULT_LINES_MAX).map((line) => `  ${line.slice(0, 300)}`);
  return [`${entry.name}${entry.title ? `: ${entry.title}` : ""}${entry.failed ? " (failed)" : ""}`, ...results].join("\n");
};

const entryOf = (entry: LaneConversationEntry): Omit<TranscriptEntry, "id"> | undefined => {
  const time = entry.at === undefined ? {} : { at: entry.at };
  switch (entry.kind) {
    case "user": return {
      kind: RELAYED_ANSWER.test(entry.text) ? "Q" : AUTOMATIC.test(entry.text) ? "S" : "U", text: entry.text.trim(), ...time,
    };
    case "assistant": return { kind: "A", text: entry.text.trim(), ...time };
    case "tool": return entry.name.endsWith("ask_user_question") && ANSWERED.test(entry.output ?? "")
      ? { kind: "Q", text: `${entry.title ? `Asked: ${entry.title}\n` : ""}${entry.output!.trim()}`, ...time }
      : { kind: "T", text: toolText(entry), ...time };
    case "thinking": return undefined;
  }
};

/** All entries of a conversation, read back page by page (`older`) from its newest window. */
const readEntries = async (
  newest: LaneConversation, older: (before: number) => Promise<LaneConversation>,
): Promise<LaneConversationEntry[]> => {
  const pages = [newest.entries];
  for (let before = newest.older; before !== undefined;) {
    const page = await older(before);
    pages.unshift(page.entries);
    before = page.older;
  }
  return pages.flat();
};

const numbered = (entries: readonly LaneConversationEntry[]): TranscriptEntry[] => entries.flatMap((raw) => {
  const entry = entryOf(raw);
  return entry?.text ? [entry] : [];
}).map((entry, index) => ({ ...entry, id: `${entry.kind}${index + 1}`, text: redactSecrets(entry.text) }));

/** Reads the whole conversation of one session from its newest window. */
export const readTranscript = async (
  newest: LaneConversation, older: (before: number) => Promise<LaneConversation>,
): Promise<Transcript> => ({
  entries: numbered(await readEntries(newest, older)), ...(newest.fork ? { session: newest.fork.session } : {}),
});

/** Tells the reader of a transcript that what follows was said in another session. */
const SESSION_CHANGE = "[system] The owner went on in another session of this lane.";

/**
 * Reads what was said in the sessions a lane had open (`visits`), in the order they were open. Of each session only what
 * it gained while the lane had it open is the lane's: one resumed from elsewhere holds other work before that, and a
 * fork repeats the messages of the session it came from with their own times.
 */
export const readVisits = async (
  visits: readonly LaneSessionVisit[], read: (session: string, before?: number) => Promise<LaneConversation>,
): Promise<Transcript> => {
  const sessions = [...new Set(visits.flatMap(({ session }) => session || []))];
  const held = new Map<string, readonly LaneConversationEntry[]>();
  for (const session of sessions) held.set(session, await readEntries(await read(session), (before) => read(session, before)));
  const entries: LaneConversationEntry[] = [];
  let last: string | undefined;
  for (const [index, { session, at }] of visits.entries()) {
    const end = visits[index + 1]?.at ?? Infinity;
    const said = (held.get(session) ?? []).filter((entry) => entry.at !== undefined && entry.at >= at && entry.at < end);
    if (said.length === 0) continue;
    if (last !== undefined && last !== session) entries.push({ kind: "user", id: "", text: SESSION_CHANGE, at: said[0]!.at! });
    entries.push(...said);
    last = session;
  }
  return { entries: numbered(entries), ...(sessions[0] === undefined ? {} : { session: sessions[0] }) };
};

/** Reads what was said in `lane` through its runner: in the sessions it had open (`visits`), else in its newest one. */
export const laneTranscript = (ops: Pick<LaneOps, "conversation">, lane: Lane, visits: readonly LaneSessionVisit[]): Promise<Transcript> => {
  if (visits.length > 0) return readVisits(visits, (session, before) => ops.conversation(lane, undefined, before, false, false, session));
  const read = (before?: number): Promise<LaneConversation> => ops.conversation(lane, undefined, before, false, before === undefined);
  return read().then((newest) => readTranscript(newest, read));
};

/** Whether nothing happened in the session that a record could hold: no word of the owner's, or only small talk. */
export const isIdle = ({ entries }: Transcript): boolean => {
  const said = entries.filter((e) => e.kind === "U" || e.kind === "Q").map((e) => e.text.replace(/\s/g, "")).join("");
  return said.length === 0 || (said.length <= SMALL_TALK_MAX && !entries.some((e) => e.kind === "T"));
};

const LABELS: Readonly<Record<EntryKind, string>> = {
  U: "owner", Q: "owner's answer to the agent's question", S: "automatic message, not the owner", A: "agent", T: "tool",
};

const heading = ({ id, kind, at }: TranscriptEntry): string =>
  `[${id}] ${LABELS[kind]}${at === undefined ? "" : ` ${new Date(at).toISOString().slice(0, 16)}Z`}`;

const render = (entries: readonly TranscriptEntry[], text: (entry: TranscriptEntry) => string | undefined): string =>
  entries.flatMap((entry) => {
    const shown = text(entry);
    return shown === undefined ? [] : [`${heading(entry)}\n${shown}\n`];
  }).join("\n");

const shorten = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max / 2)}\n[... ${text.length - max} characters left out ...]\n${text.slice(-max / 2)}`;

/**
 * The transcript as text within TRANSCRIPT_MAX_BYTES. One that does not fit first loses the tool calls that produced
 * nothing, then the middle of long agent messages, then its oldest agent and tool entries; what the owner said is kept.
 */
export const renderTranscript = ({ entries }: Transcript): string => {
  const fits = (text: string): boolean => Buffer.byteLength(text) <= TRANSCRIPT_MAX_BYTES;
  const whole = render(entries, (e) => e.text);
  if (fits(whole)) return whole;
  const kept = entries.filter((e) => e.kind !== "T" || e.text.includes("\n"));
  const lean = render(kept, (e) => e.text);
  if (fits(lean)) return lean;
  const short = (e: TranscriptEntry): string => (e.kind === "U" || e.kind === "Q" ? e.text : shorten(e.text, SHORT_MESSAGE));
  const sizes = kept.map((e) => Buffer.byteLength(`${heading(e)}\n${short(e)}\n\n`));
  let excess = sizes.reduce((sum, size) => sum + size, 0) - TRANSCRIPT_MAX_BYTES;
  const dropped = new Set<TranscriptEntry>();
  for (const [index, entry] of kept.entries()) {
    if (excess <= 0) break;
    if (entry.kind === "U" || entry.kind === "Q") continue;
    dropped.add(entry);
    excess -= sizes[index]!;
  }
  const text = render(kept, (e) => (dropped.has(e) ? undefined : short(e)));
  if (!fits(text)) throw new Error(`the owner's messages alone exceed ${TRANSCRIPT_MAX_BYTES} bytes`);
  return text;
};
