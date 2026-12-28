import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  NO_CAPABILITIES, type ToodoAttachment, type ToodoCapabilities, type ToodoClientConfig, type ToodoFetch, type ToodoFile, ToodoMcp, TOODO_TOOL_NOT_FOUND, ToodoWriteFailed, toAttachment,
} from "../toodo-client.ts";
import { isRecord } from "../guards.ts";
import type { ChatForm, ChatFormState } from "../../../../../../src/lib/api.ts";
import { parseFormAnswers, parseFormItems, type FormAnswer } from "../runner/interview-form.ts";
import { guardText } from "./http.ts";

/*
 * The Toodo chat, where the owner talks to Dori. Dori is the agent of the chat (toodo-server's MCP chat tools, with
 * the `mcp-token`): it takes the owner's messages, acknowledges them, answers, and keeps one thread per task.
 *
 * A place in the chat is a ref: `toodo:channel/<id>` (the channel itself; channel 1 is the default room every chat has)
 * or `toodo:thread/<id>` (a thread, which may follow a task). `toodo` alone names the default room.
 *
 * Everything Dori writes goes through those tools, so the stored values are the ones the Rust server already reads: the
 * agent's messages are stored with author `lead`, a task thread is a `chat_threads` row with its `task_id`.
 */

export class ToodoChatError extends Error {}

export type ToodoPlace = { readonly kind: "channel" | "thread"; readonly id: number };

/** The chat's first channel, which cannot be removed: the default room. */
export const TOODO_DEFAULT_ROOM: ToodoPlace = { kind: "channel", id: 1 };

export const toodoRef = (place: ToodoPlace): string => `toodo:${place.kind}/${place.id}`;

export const isToodoRef = (ref: string): boolean => ref === "toodo" || ref.startsWith("toodo:");

/** A ref naming a thread of the chat, `toodo:thread/<id>`. */
export const TOODO_THREAD_REF = /^toodo:thread\/[1-9]\d*$/;

/** The place a ref names; ToodoChatError for anything else. */
export const parseToodoRef = (ref: string): ToodoPlace => {
  const value = ref.trim();
  if (value === "toodo") return TOODO_DEFAULT_ROOM;
  const m = /^toodo:(channel|thread)\/([1-9]\d*)$/.exec(value);
  const id = m ? Number(m[2]) : NaN;
  if (!m || !Number.isSafeInteger(id)) throw new ToodoChatError(`bad Toodo chat ref "${ref}": use toodo:channel/<id>, toodo:thread/<id> or toodo`);
  return { kind: m[1] as ToodoPlace["kind"], id };
};

const placeArgs = (place: ToodoPlace): Record<string, number> => (place.kind === "channel" ? { channel_id: place.id } : { thread_id: place.id });

/** The message a person's message replies to, with what it says; `original` is null once it was deleted. */
type ToodoReplyTo = {
  readonly message: number;
  readonly original: { readonly author: ToodoChatMessage["author"]; readonly body: string } | null;
};

/**
 * A chat message as Dori reads it: where it is, who wrote it, its text and its attached files. A person's message that
 * records a choice names the agent's message and the action key in `choiceOf`.
 */
export type ToodoChatMessage = {
  readonly id: number;
  readonly place: ToodoPlace;
  readonly author: "user" | "agent" | "system";
  readonly body: string;
  /** When it was posted, in Unix seconds. */
  readonly at?: number;
  readonly attachments: readonly ToodoAttachment[];
  readonly choiceOf?: { readonly message: number; readonly key: string };
  readonly replyTo?: ToodoReplyTo;
  readonly form?: ChatFormState;
  /** A form submission: the agent's message, the answers, and the note the person added to the whole submission. */
  readonly formOf?: { readonly messageId: number; readonly answers: readonly FormAnswer[]; readonly note?: string };
};

/** The most files one message takes (`attachments` of `reply_in_chat`). */
export const TOODO_FILES_MAX = 10;

/** A button under Dori's message (toodo-server's chat action): `key` comes back in the choice, `label` is shown. */
type ToodoAction = { readonly key: string; readonly label: string; readonly style?: "default" | "primary" | "danger" };

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

const wireAnswers = (answers: FormAnswer[]): ChatFormState["draft"] =>
  answers.map(({ item, choice, text }) => ({ item, choice: choice ?? null, text: text ?? null }));

/**
 * A submission's note: trimmed, null for none (blank, or absent from a server older than notes); undefined when it is
 * neither a string nor null, which makes the submission unreadable.
 */
const parseNote = (raw: unknown): string | null | undefined =>
  raw === undefined || raw === null ? null : typeof raw === "string" ? raw.trim() || null : undefined;

const parseFormState = (raw: unknown): ChatFormState | undefined => {
  if (!isRecord(raw) || !isRecord(raw.form) || typeof raw.form.title !== "string"
    || (raw.draftAt !== null && typeof raw.draftAt !== "number")) return undefined;
  const items = parseFormItems(raw.form.items);
  const draft = parseFormAnswers(raw.draft);
  if (!items || !draft) return undefined;
  const form = { title: raw.form.title, items };
  if (raw.submitted === null) return { form, draft: wireAnswers(draft), draftAt: raw.draftAt, submitted: null };
  if (!isRecord(raw.submitted) || typeof raw.submitted.at !== "number" || !isId(raw.submitted.answerId)) return undefined;
  const answers = parseFormAnswers(raw.submitted.answers);
  const note = parseNote(raw.submitted.note);
  return answers && note !== undefined ? { form, draft: wireAnswers(draft), draftAt: raw.draftAt,
    submitted: { at: raw.submitted.at, answerId: raw.submitted.answerId, answers: wireAnswers(answers), note } } : undefined;
};

const isAuthor = (v: unknown): v is ToodoChatMessage["author"] => v === "user" || v === "agent" || v === "system";

/** `raw` as the message a reply answers; undefined when it is unreadable. */
const parseReplyTo = (raw: unknown): ToodoReplyTo | undefined => {
  if (!isRecord(raw) || !isId(raw.messageId)) return undefined;
  const original = raw.original;
  if (original === null) return { message: raw.messageId, original };
  return isRecord(original) && isAuthor(original.author) && typeof original.body === "string"
    ? { message: raw.messageId, original: { author: original.author, body: original.body } } : undefined;
};

const toMessage = (raw: unknown, tool: string): ToodoChatMessage => {
  const bad = (what: string): never => { throw new ToodoChatError(`toodo-server ${tool} returned a message with ${what}`); };
  if (!isRecord(raw) || !isId(raw.id)) return bad("no id");
  if (!isId(raw.channelId)) return bad(`no channelId (${raw.id})`);
  if (raw.threadId !== null && raw.threadId !== undefined && !isId(raw.threadId)) return bad(`an unreadable threadId (${raw.id})`);
  if (!isAuthor(raw.author)) return bad(`author ${JSON.stringify(raw.author)} (${raw.id})`);
  if (typeof raw.body !== "string") return bad(`no body (${raw.id})`);
  const files = Array.isArray(raw.attachments) ? raw.attachments : [];
  const choice = raw.choiceOf;
  if (choice !== null && choice !== undefined && !(isRecord(choice) && isId(choice.messageId) && typeof choice.key === "string")) return bad(`an unreadable choiceOf (${raw.id})`);
  const replyTo = raw.replyTo == null ? undefined : parseReplyTo(raw.replyTo) ?? bad(`an unreadable replyTo (${raw.id})`);
  const form = raw.form == null ? undefined : parseFormState(raw.form) ?? bad(`an unreadable form (${raw.id})`);
  const formOf = raw.formOf;
  const note = isRecord(formOf) ? parseNote(formOf.note) : undefined;
  const submission = formOf == null ? undefined : isRecord(formOf) && isId(formOf.messageId) && note !== undefined
    ? { messageId: formOf.messageId, answers: parseFormAnswers(formOf.answers) ?? bad(`unreadable form answers (${raw.id})`),
      ...(note ? { note } : {}) }
    : bad(`an unreadable formOf (${raw.id})`);
  return {
    id: raw.id, author: raw.author, body: raw.body,
    place: isId(raw.threadId) ? { kind: "thread", id: raw.threadId } : { kind: "channel", id: raw.channelId },
    ...(typeof raw.at === "number" ? { at: raw.at } : {}),
    attachments: files.map((f) => toAttachment(f) ?? bad(`an unreadable attachment (${raw.id})`)),
    ...(isRecord(choice) ? { choiceOf: { message: choice.messageId as number, key: choice.key as string } } : {}),
    ...(replyTo ? { replyTo } : {}), ...(form ? { form } : {}), ...(submission ? { formOf: submission } : {}),
  };
};

const toMessages = (raw: unknown, tool: string): ToodoChatMessage[] => {
  if (!Array.isArray(raw)) throw new ToodoChatError(`toodo-server ${tool} did not answer a message list`);
  return raw.map((m) => toMessage(m, tool));
};

/** A chat message the owner deleted: the place it was in and its id. */
type ToodoChatDeletion = { readonly id: number; readonly place: ToodoPlace };

const toDeletions = (raw: unknown, tool: string): ToodoChatDeletion[] => {
  if (!Array.isArray(raw)) throw new ToodoChatError(`toodo-server ${tool} did not answer a deletion list`);
  return raw.map((d): ToodoChatDeletion => {
    const bad = (what: string): never => { throw new ToodoChatError(`toodo-server ${tool} returned a deletion with ${what}`); };
    if (!isRecord(d) || !isId(d.id)) return bad("no id");
    if (!isId(d.channelId)) return bad(`no channelId (${d.id})`);
    if (d.threadId !== null && d.threadId !== undefined && !isId(d.threadId)) return bad(`an unreadable threadId (${d.id})`);
    return { id: d.id, place: isId(d.threadId) ? { kind: "thread", id: d.threadId } : { kind: "channel", id: d.channelId } };
  });
};

const TITLE_MAX = 100;

/**
 * A chat thread as the server holds it: `taskId` when it follows a task, `awaiting` for its waiting mark (`awaitingAt`
 * set), and `question` for what it waits on (`awaitingQuestion`), absent from a server that keeps none.
 */
export type ToodoThreadState = { readonly id: number; readonly status: string; readonly taskId?: number; readonly awaiting: boolean; readonly question?: string | null };

/** A task as `get_task` names it, or one of the tasks linked to it. */
export type ToodoTaskLink = { readonly id: number; readonly status: string; readonly resolution: string | null };

/** A task with the tasks that carry its work on: those that depend on it and those related to it, without duplicates. */
type ToodoTaskLinks = ToodoTaskLink & { readonly followUps: readonly ToodoTaskLink[] };

const toTaskLink = (raw: unknown): ToodoTaskLink | undefined =>
  isRecord(raw) && isId(raw.id) && typeof raw.status === "string"
    ? { id: raw.id, status: raw.status, resolution: typeof raw.resolution === "string" ? raw.resolution : null }
    : undefined;

/** Dori's posted message; `replayed` when the server answered a keyed post with the message that key posted before. */
type ToodoChatReply = ToodoChatMessage & { readonly replayed?: true };

/** The chat tools Dori calls, over one MCP connection; tests give the connection a fake fetch. */
export class ToodoChat {
  constructor(private readonly mcp: Pick<ToodoMcp, "call" | "uploadAttachment" | "attachment"> & Partial<Pick<ToodoMcp, "capabilities">>) {}

  /** What the server's chat tools take (ToodoMcp.capabilities); a connection without the probe has none of them. */
  async capabilities(): Promise<ToodoCapabilities> {
    return this.mcp.capabilities ? this.mcp.capabilities() : NO_CAPABILITIES;
  }

  /**
   * People's messages not taken yet, oldest first; `take` also marks them taken and delivered (the app's "read"): only
   * `ids` when given (a server whose capabilities have `takeIds`), else all of them.
   */
  async pending(take: boolean, ids?: readonly number[]): Promise<ToodoChatMessage[]> {
    const tool = take ? "take_pending" : "peek_pending";
    return toMessages(await this.mcp.call(tool, take && ids ? { ids: [...ids] } : {}), tool);
  }

  /** The owner's chat messages deleted and not taken yet, oldest first; `take` also marks them taken (only `ids` when given). */
  async deletions(take: boolean, ids?: readonly number[]): Promise<ToodoChatDeletion[]> {
    const tool = take ? "take_deleted_chat" : "peek_deleted_chat";
    return toDeletions(await this.mcp.call(tool, take && ids ? { ids: [...ids] } : {}), tool);
  }

  /** The latest `limit` messages of everyone at `place` itself (a channel without its threads) before message `before`, oldest first. */
  async history(place: ToodoPlace, before: number, limit: number): Promise<ToodoChatMessage[]> {
    return toMessages(await this.mcp.call("list_chat", { ...placeArgs(place), before, limit }), "list_chat");
  }

  /**
   * Posts Dori's message at `place`; `handles` are the people's messages it answers, which it marks handled, and
   * `attachments` the ids of files uploaded for it (`upload`). A message with files may have no text. `actions` are
   * buttons under it, of which a person may choose one; with `changeable` a person may choose another until the
   * actions are closed (closeActions). `effectKey` (a server whose capabilities have `effectKey`) makes the post
   * idempotent: the same key and content answer the message posted first, `replayed`.
   */
  async reply(
    place: ToodoPlace, body: string, handles: readonly number[] = [], attachments: readonly number[] = [], actions: readonly ToodoAction[] = [],
    changeable = false, form?: ChatForm, effectKey?: string,
  ): Promise<ToodoChatReply> {
    const text = guardText(body).trim();
    if (!text && !attachments.length) throw new ToodoChatError("a Toodo chat message needs text or a file");
    if (attachments.length > TOODO_FILES_MAX) throw new ToodoChatError(`a Toodo chat message takes at most ${TOODO_FILES_MAX} files`);
    const posted = await this.mcp.call("reply_in_chat", {
      body: text, ...placeArgs(place), handles: [...handles], ...(attachments.length ? { attachments: [...attachments] } : {}),
      ...(actions.length ? { actions: actions.map((a) => ({ ...a })) } : {}), ...(changeable ? { changeable: true } : {}),
      ...(form ? { form: { title: form.title, items: form.items.map(({ allowText, optionDescriptions, ...item }) => ({
        ...item, ...(optionDescriptions ? { option_descriptions: optionDescriptions } : {}), allow_text: allowText,
      })) } } : {}),
      ...(effectKey !== undefined ? { effect_key: effectKey } : {}),
    });
    const message = toMessage(posted, "reply_in_chat");
    return isRecord(posted) && posted.replayed === true ? { ...message, replayed: true } : message;
  }

  /**
   * Sets thread `thread`'s status line (one muted line under its title; empty clears it). The server keeps only a write
   * from another `source` or with a higher `version` than the stored one, and touches nothing else of the thread.
   */
  async statusLine(thread: number, text: string, source: string, version: number): Promise<void> {
    await this.mcp.call("update_thread", { id: thread, status_line: guardText(text).trim(), status_source: source, status_version: version });
  }

  /**
   * Locks the buttons of Dori's message `id`: no choice is taken after this, and the app shows the choice as applied.
   * `decided` (a server whose capabilities have `decided`) records what Dori itself settled when no person answered:
   * the action `key` it chose and the answer `note` it sent. Only the first close keeps them.
   */
  async closeActions(id: number, decided?: { readonly key?: string; readonly note?: string }): Promise<void> {
    await this.mcp.call("close_chat_actions", {
      id, ...(decided?.key !== undefined ? { decided_key: decided.key } : {}),
      ...(decided?.note !== undefined ? { decided_note: decided.note } : {}),
    });
  }

  /**
   * Sets the notice the form of Dori's message `id` shows, or clears it with null (a server whose capabilities have
   * `formNotice`).
   */
  async formNotice(id: number, notice: string | null): Promise<void> {
    await this.mcp.call("set_form_notice", { id, notice: notice === null ? null : guardText(notice).trim() });
  }

  /** Uploads a file for Dori's next message; `reply` takes the returned id. */
  upload(file: ToodoFile): Promise<ToodoAttachment> {
    return this.mcp.uploadAttachment(file);
  }

  /** The bytes of an attachment of a chat message. */
  download(id: number): Promise<Uint8Array> {
    return this.mcp.attachment(id);
  }

  /**
   * Marks thread `thread` as waiting on the people's answer (its task listed under Needs answer) or clears the mark;
   * `question`, with the mark, is what it waits on, which the app shows under it.
   */
  async awaiting(thread: number, on: boolean, question?: string): Promise<void> {
    await this.mcp.call("update_thread", { id: thread, awaiting: on, ...(on && question !== undefined ? { question } : {}) });
  }

  async ack(ids: readonly number[]): Promise<void> {
    await this.mcp.call("ack_chat", { ids: [...ids] });
  }

  /** Marks a person's message handled by Dori's reply or by the task made or updated for it. */
  async markHandled(id: number, link: { readonly replyId: number } | { readonly taskId: number }): Promise<void> {
    await this.mcp.call("mark_chat_handled", { id, ...("replyId" in link ? { reply_id: link.replyId } : { task_id: link.taskId }) });
  }

  /** Shows or stops the typing dots at `place`, where Dori's reply goes; the app shows them only there. */
  async typing(place: ToodoPlace, on: boolean): Promise<void> {
    await this.mcp.call("set_typing", { typing: on, ...placeArgs(place) });
  }

  /** Every chat thread's state as the server holds it (one `list_threads` read): its status and whether it waits on an answer. */
  async threads(): Promise<ToodoThreadState[]> {
    const threads = await this.mcp.call("list_threads", {});
    if (!Array.isArray(threads)) throw new ToodoChatError("toodo-server list_threads did not answer a thread list");
    return threads.filter((t): t is Record<string, unknown> => isRecord(t) && isId(t.id))
      .map((t) => ({
        id: t.id as number, status: String(t.status), awaiting: t.awaitingAt !== null && t.awaitingAt !== undefined,
        ...(isId(t.taskId) ? { taskId: t.taskId } : {}),
        ...(t.awaitingQuestion === undefined ? {} : { question: typeof t.awaitingQuestion === "string" ? t.awaitingQuestion : null }),
      }));
  }

  /** Reopens thread `thread` unless it is open, so a card posted there is not left in a closed thread. */
  async ensureOpen(thread: number): Promise<void> {
    const found = (await this.threads()).find((t) => t.id === thread);
    if (!found) throw new ToodoChatError(`toodo-server has no thread ${thread}`);
    await this.reopen(thread, found.status);
  }

  private async reopen(thread: number, status: unknown): Promise<void> {
    if (status !== "open") await this.mcp.call("update_thread", { id: thread, status: "open" });
  }

  /**
   * The thread of task `taskId`: its existing thread (reopened when closed), else a new one titled `title`. A task has
   * one thread (toodo-server refuses a second), so the existing one is looked up first.
   */
  async taskThread(taskId: number, title: string): Promise<ToodoPlace> {
    const threads = await this.mcp.call("list_threads", { task_id: taskId });
    if (!Array.isArray(threads)) throw new ToodoChatError("toodo-server list_threads did not answer a thread list");
    const found = threads.find((t): t is Record<string, unknown> => isRecord(t) && isId(t.id) && t.taskId === taskId);
    if (found) {
      await this.reopen(found.id as number, found.status);
      return { kind: "thread", id: found.id as number };
    }
    const created = await this.mcp.call("create_thread", { task_id: taskId, title: (title.trim() || `#${taskId}`).slice(0, TITLE_MAX) });
    if (!isRecord(created) || !isId(created.id)) throw new ToodoChatError("toodo-server create_thread returned no thread id");
    return { kind: "thread", id: created.id };
  }

  /** Task `taskId`'s status and its follow-up tasks (dependents, then related), as one `get_task` answers them. */
  async taskLinks(taskId: number): Promise<ToodoTaskLinks> {
    const read = await this.mcp.call("get_task", { id: taskId });
    const task = isRecord(read) ? toTaskLink(read.task) : undefined;
    if (!isRecord(read) || !task) throw new ToodoChatError(`toodo-server get_task ${taskId} answered no task`);
    const linked = [read.dependents, read.related].flatMap((list) => (Array.isArray(list) ? list : []).map(toTaskLink));
    const followUps = [...new Map(linked.flatMap((l) => (l && l.id !== taskId ? [[l.id, l] as const] : []))).values()];
    return { ...task, followUps };
  }
}

export const toodoChat = (config: ToodoClientConfig, deps: { readonly fetch?: ToodoFetch; readonly timeoutMs?: number } = {}): ToodoChat =>
  new ToodoChat(new ToodoMcp(config, deps));

export const toodoErrorText = (e: unknown): string =>
  (e instanceof ToodoChatError || e instanceof ToodoWriteFailed || e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

/** An owner's attached file as the lead gets it: saved at `path` on this host, or `error` when it could not be saved. */
type ToodoSavedFile = { readonly attachment: ToodoAttachment } & ({ readonly path: string } | { readonly error: string });

/**
 * A file name safe as one path segment that the INBOUND line can carry as `path=<path>`: no separators, control
 * characters, whitespace, brackets or leading dots, at most 120 characters.
 */
const safeFileName = (name: string): string => {
  const cleaned = name.trim().replace(/[\u0000-\u001f\u007f/\\\s[\]]/g, "_").replace(/^\.+/, "").slice(-120);
  return cleaned || "file";
};

/**
 * Saves the files attached to owner message `m` under `dir/<message id>/<attachment id>-<name>`, so the lead reads them
 * by path (the server serves them only with the MCP token). A file already saved with its size is not fetched again; a
 * failed one is reported with its error instead of failing the message.
 */
const saveToodoAttachments = async (chat: Pick<ToodoChat, "download">, m: ToodoChatMessage, dir: string): Promise<ToodoSavedFile[]> => {
  const saved: ToodoSavedFile[] = [];
  for (const attachment of m.attachments) {
    const folder = join(dir, String(m.id));
    const path = join(folder, `${attachment.id}-${safeFileName(attachment.name)}`);
    try {
      if (!existsSync(path) || statSync(path).size !== attachment.size) {
        const data = await chat.download(attachment.id);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const partial = `${path}.partial`;
        writeFileSync(partial, data, { mode: 0o600 });
        renameSync(partial, path);
      }
      saved.push({ attachment, path });
    } catch (e) {
      saved.push({ attachment, error: toodoErrorText(e) });
    }
  }
  return saved;
};

/** One ` [attachment name=<file> type=<mime> path=<saved path>]` per file (`error=<why>` when unsaved). */
const inboundFiles = (files: readonly ToodoSavedFile[]): string =>
  files.map((f) => {
    const where = "path" in f ? `path=${f.path}` : `id=${f.attachment.id} error=${f.error}`;
    return ` [attachment name=${f.attachment.name.replace(/[\s\]]+/g, "_")} type=${f.attachment.contentType} ${where}]`;
  }).join("");

/**
 * The most characters of the original a reply's INBOUND line quotes: with a short answer the line stays under the 768
 * columns omo clamps a tool's output line at, also in Korean, whose characters take two.
 */
const REPLY_QUOTE_CHARS = 280;

/**
 * ` [reply to msg:<id> <author>: <text>]` for a reply, ` [reply to msg:<id>, deleted since]` once its original is gone.
 * A long original keeps its start and its end, where a question usually is; the id leads to the rest.
 */
const inboundReply = ({ replyTo }: ToodoChatMessage): string => {
  if (!replyTo) return "";
  if (!replyTo.original) return ` [reply to msg:${replyTo.message}, deleted since]`;
  const author = { user: "owner", agent: "dori", system: "toodo" }[replyTo.original.author];
  const text = [...replyTo.original.body.replace(/\s+/g, " ").trim()];
  const half = REPLY_QUOTE_CHARS / 2;
  const quote = text.length <= REPLY_QUOTE_CHARS ? text.join("") : `${text.slice(0, half).join("")} [...] ${text.slice(-half).join("")}`;
  return ` [reply to msg:${replyTo.message} ${author}: ${quote}]`;
};

/** The journal id of a chat message's INBOUND event. */
export const toodoChatEventId = (message: number): string => `toodo-chat:${message}`;

/**
 * The journal event of an owner's chat message: `INBOUND <ref> <id> owner <text>`, with the message it replies to
 * (inboundReply) and its attached files as saved (saveToodoAttachments). The id `toodo-chat:<id>` differs from the
 * removed Toodo Lead chat's `toodo:chat:<n>`, whose rows an old journal may still hold.
 */
export const toodoInbound = (m: ToodoChatMessage, files: readonly ToodoSavedFile[] = []): { readonly id: string; readonly line: string } => {
  const text = m.body.replace(/\s+/g, " ").trim();
  return { id: toodoChatEventId(m.id), line: `INBOUND ${toodoRef(m.place)} ${m.id} owner ${text || "(no text)"}${inboundReply(m)}${inboundFiles(files)}` };
};

/** The journal id of a chat message's INBOUND_DELETE event. */
const toodoDeleteEventId = (message: number): string => `${toodoChatEventId(message)}:delete`;

/** The journal event of an owner's deleted chat message: `INBOUND_DELETE <ref> <id> owner`. */
export const toodoDelete = (d: ToodoChatDeletion): { readonly id: string; readonly line: string } =>
  ({ id: toodoDeleteEventId(d.id), line: `INBOUND_DELETE ${toodoRef(d.place)} ${d.id} owner` });

/** How often the pending messages are read without an event, for a `chat-changed` event the stream missed. */
export const TOODO_CHAT_POLL_MS = 60_000;
/** Event stream events that start a pass: a chat change, and a (re)connect or resync after which changes may be unseen. */
export const TOODO_CHAT_WAKE_EVENTS: ReadonlySet<string> = new Set(["chat-changed", "ready", "resync"]);

type ToodoChatInboundDeps = {
  readonly chat: () => ToodoChat;
  /** The source registry's enqueue: durable when it returns, and an id already journaled is dropped. */
  readonly enqueue: (id: string, line: string) => void;
  /** Where the owner's attached files are saved for the lead (saveToodoAttachments). */
  readonly attachmentDir: string;
  readonly now: () => number;
  /** Milliseconds between safety passes when no `chat-changed` event wakes one. */
  readonly pollMs: number;
  readonly log: (line: string) => void;
  /**
   * Settles an owner message before it is journaled (decision-toodo-cards.ts routeToodoOwnerMessage): `direct` when
   * delivery is the lane's, `lead` to journal it as INBOUND. Called once per message in this process.
   */
  readonly route?: (m: ToodoChatMessage) => Promise<"direct" | "lead">;
};

/** How many routed message ids a supervisor remembers, so the take's repeats of the peeked messages are not routed again. */
const ROUTED_MAX = 1_000;

/**
 * The owner's chat messages into the journal. A pass peeks the pending messages, journals each, and only then takes
 * them, so a crash before the take leaves them pending and the next pass's repeats are dropped by the journal. The take
 * marks every pending message, one posted after the peek included, so the taken ones are journaled again at once (the
 * journal drops those it already has). The owner's deleted messages go the same way (peek, journal, take) as
 * INBOUND_DELETE events; a toodo-server without the deleted-chat tools counts as no deletions, logged once. A pass runs on every `chat-changed` event (`wake`) and on the safety poll (`tick`).
 */
export const supervisorToodoChat = (deps: ToodoChatInboundDeps) => {
  let running: Promise<void> | undefined;
  let again = false;
  let lastPass = -Infinity;
  const routed = new Map<number, "direct" | "lead">();
  const sideOf = async (m: ToodoChatMessage): Promise<"direct" | "lead"> => {
    const known = routed.get(m.id);
    if (known) return known;
    const side = deps.route ? await deps.route(m) : "lead";
    routed.set(m.id, side);
    if (routed.size > ROUTED_MAX) routed.delete(routed.keys().next().value ?? 0);
    return side;
  };
  const journal = async (chat: ToodoChat, messages: readonly ToodoChatMessage[]): Promise<void> => {
    for (const m of messages) {
      if (await sideOf(m) === "direct") continue;
      const event = toodoInbound(m, await saveToodoAttachments(chat, m, deps.attachmentDir));
      deps.enqueue(event.id, event.line);
    }
  };
  let skewLogged = false;
  const deletions = async (chat: ToodoChat, take: boolean): Promise<ToodoChatDeletion[]> => {
    try { return await chat.deletions(take); } catch (e) {
      if (!(e instanceof ToodoWriteFailed && e.code === TOODO_TOOL_NOT_FOUND)) throw e;
      if (!skewLogged) { skewLogged = true; deps.log("TOODO_CHAT_DELETIONS_UNSUPPORTED toodo-server has no deleted-chat tools; deleted messages are not journaled"); }
      return [];
    }
  };
  const journalDeletions = (list: readonly ToodoChatDeletion[]): void => {
    for (const d of list) {
      const event = toodoDelete(d);
      deps.enqueue(event.id, event.line);
    }
  };
  const pass = (): Promise<void> => {
    again = true;
    if (running) return running;
    running = (async () => {
      while (again) {
        again = false;
        lastPass = deps.now();
        const chat = deps.chat();
        // A server that takes ids marks exactly what was peeked and journaled taken: a message arriving after the peek
        // stays pending for the next pass. Without them, take-all journals whatever the take returns as well.
        const takeIds = (await chat.capabilities()).takeIds;
        const peeked = await chat.pending(false);
        if (peeked.length) {
          await journal(chat, peeked);
          if (takeIds) await chat.pending(true, peeked.map((m) => m.id));
          else await journal(chat, await chat.pending(true));
        }
        const deleted = await deletions(chat, false);
        if (deleted.length) {
          journalDeletions(deleted);
          if (takeIds) await chat.deletions(true, deleted.map((d) => d.id));
          else journalDeletions(await deletions(chat, true));
        }
      }
    })().finally(() => { running = undefined; });
    return running;
  };
  return {
    /** A pass soon, for a `chat-changed` event; a failure is logged and the safety poll tries again. */
    wake(): void {
      void pass().catch((e: unknown) => { deps.log(`TOODO_CHAT_ERROR ${toodoErrorText(e)}`); });
    },
    /** The safety poll: a pass when none ran for pollMs. A failure reaches the caller. */
    async tick(): Promise<void> {
      if (running) { await running; return; }
      if (deps.now() - lastPass >= deps.pollMs) await pass();
    },
  };
};
