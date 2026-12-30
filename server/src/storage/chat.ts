// The chat with the agent connected over MCP: posting messages and the receipts of the
// agent's work on each person's message: received (`delivered_at`, `taken_at`),
// acknowledged (`acked_at`, `seen_at`), and handled; and the choice a person makes among
// the actions on the agent's messages. Every function that writes takes the time it acts at
// (`at`, Unix seconds) from the caller.

import { type Database, SQLiteError } from "bun:sqlite";

import {
  ANSWER_WITHIN,
  type ChatAction,
  type ChatAttachmentId,
  type ChatAuthor,
  type ChatChannelId,
  type ChatDecided,
  type ChatForm,
  type ChatFormAnswer,
  type ChatMessage,
  type ChatMessageId,
  type ChatPlace,
  type ChatThreadId,
  DISMISSED_FORM_BODY,
  FIRST_CHANNEL,
  chatAuthorAsStr,
  chatChannelId,
  chatMessageId,
  chatThreadId,
  checkFormAnswers,
  checkFormNote,
  eraseOneTimeAnswers,
  formSummary,
  withoutOneTimeAnswers,
} from "../domain/chat.ts";
import type { TaskId } from "../domain/model.ts";
import { attach } from "./chat-attachments.ts";
import { agentMessage, findMessage, personMessage, storedMessage } from "./chat-messages.ts";
import { type Located, messagePlace, openPlace, taskExists } from "./chat-places.ts";
import { debugString } from "../domain/rust.ts";
import { StorageError } from "./errors.ts";

/** The key the agent names a post with, and the digest of the content it posted with it. */
export interface PostEffect {
  key: string;
  digest: string;
}

function insert(
  db: Database,
  place: Located,
  author: ChatAuthor,
  body: string,
  at: number,
  effect: PostEffect | null = null,
): ChatMessageId {
  const due = author === "user" ? at + ANSWER_WITHIN : null;
  return chatMessageId(
    Number(
      db.run(
        `INSERT INTO chat_messages (author, body, at, due_at, channel_id, thread_id, effect_key, effect_digest)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        [chatAuthorAsStr(author), body, at, due, place.channel, place.thread, effect?.key ?? null, effect?.digest ?? null],
      ).lastInsertRowid,
    ),
  );
}

function setClientId(db: Database, id: ChatMessageId, clientId: string): void {
  db.run("UPDATE chat_messages SET client_id = ?2 WHERE id = ?1", [id, clientId]);
}

function messageWithClientId(db: Database, clientId: string): ChatMessageId | null {
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM chat_messages WHERE client_id = ?1")
    .get(clientId);
  return row === null ? null : chatMessageId(row.id);
}

/** Marks a person's message received and acknowledged, keeping earlier receipts. */
function acknowledge(db: Database, id: ChatMessageId, at: number): void {
  db.run(
    `UPDATE chat_messages SET
         delivered_at = coalesce(delivered_at, ?2),
         taken_at = coalesce(taken_at, ?2),
         seen_at = coalesce(seen_at, ?2),
         acked_at = coalesce(acked_at, ?2)
     WHERE id = ?1`,
    [id, at],
  );
}

/** What handled a person's message: the agent's reply, a task made for it, or neither. */
export interface ChatHandling {
  message: ChatMessageId;
  reply: ChatMessageId | null;
  task: TaskId | null;
}

function handle(db: Database, handling: ChatHandling, at: number): void {
  personMessage(db, handling.message);
  if (handling.reply !== null) {
    agentMessage(db, handling.reply);
  }
  if (handling.task !== null) {
    taskExists(db, handling.task);
  }
  acknowledge(db, handling.message, at);
  db.run(
    `UPDATE chat_messages SET
         handled_at = coalesce(handled_at, ?2),
         handled_reply_id = coalesce(?3, handled_reply_id),
         handled_task_id = coalesce(?4, handled_task_id)
     WHERE id = ?1`,
    [handling.message, at, handling.reply, handling.task],
  );
}

/** A person's message as a client sends it. */
export interface UserPost {
  place: ChatPlace;
  body: string;
  /** Names the message, so sending it again returns the stored one. */
  clientId: string;
  /** The person's free uploads. */
  attachments: readonly ChatAttachmentId[];
  /** The message it replies to, stored before it and maybe deleted since; `null` when it is no reply. */
  replyTo: ChatMessageId | null;
}

/**
 * Stores a person's message in `post.place`, which must exist and, for a thread, be open,
 * with the person's free uploads. A client names each message it sends, so sending it
 * again returns the stored one instead of repeating it.
 */
export function postUserMessage(db: Database, post: UserPost, at: number): ChatMessage {
  return db.transaction(() => {
    let id = messageWithClientId(db, post.clientId);
    if (id === null) {
      id = insert(db, openPlace(db, post.place), "user", post.body, at);
      if (post.replyTo !== null) {
        // An id not given out yet would later name a message that did not exist when this one was sent.
        if (post.replyTo >= id) {
          throw new StorageError({ kind: "chat_message_not_found", message: post.replyTo });
        }
        db.run("UPDATE chat_messages SET reply_to_id = ?2 WHERE id = ?1", [id, post.replyTo]);
      }
      setClientId(db, id, post.clientId);
      attach(db, id, "user", post.attachments);
    }
    return storedMessage(db, id);
  })();
}

/** The agent's message. */
export interface AgentPost {
  /** Where the first message it answers is, or the first channel, when `null`. */
  place: ChatPlace | null;
  body: string;
  /** The person's messages it answers, which it marks handled. */
  handles: readonly ChatMessageId[];
  /** The choices it offers; keys are unique within the message. */
  actions: readonly ChatAction[];
  /** Whether a person may change the choice until the agent closes the actions. */
  changeable: boolean;
  /** The questions it asks together, answered in one dialog. */
  form: ChatForm | null;
  /** The agent's free uploads. */
  attachments: readonly ChatAttachmentId[];
}

/**
 * Stores the agent's message, with the actions it offers and its free uploads, and marks
 * the person's messages it answers handled by it, all or nothing. Without a place it goes
 * where the first message it answers is, or to the first channel. Action keys are unique
 * within the message; a form is stored as checked by the caller.
 */
export function postAgentMessage(db: Database, post: AgentPost, at: number): ChatMessage {
  return db.transaction(() => {
    const [first] = post.handles;
    let place: ChatPlace;
    if (post.place !== null) {
      place = post.place;
    } else if (first !== undefined) {
      place = messagePlace(personMessage(db, first));
    } else {
      place = { kind: "channel", id: FIRST_CHANNEL };
    }
    return storedMessage(db, insertAgentMessage(db, post, place, at, null));
  })();
}

/** The agent's message as `postKeyedAgentMessage` returns it: `replayed` when its key named a message posted
 * before, which it is. */
export interface KeyedPost {
  message: ChatMessage;
  replayed: boolean;
}

/**
 * Stores the agent's message in `post.place` under `effect.key`, like `postAgentMessage`, unless the key
 * names a message already: then that message is returned as `replayed` when it was posted with the same
 * content (`effect.digest`), and nothing else runs, so a thread closed since or a handled message deleted
 * since does not refuse it; with other content it is refused. Each message it answers must be a person's
 * message in `post.place` not handled yet. Two posts racing with one key store one message: the loser
 * reads the winner's.
 */
export function postKeyedAgentMessage(
  db: Database,
  post: AgentPost & { place: ChatPlace },
  effect: PostEffect,
  at: number,
): KeyedPost {
  return db.transaction((): KeyedPost => {
    const earlier = effectReceipt(db, effect);
    if (earlier !== null) return earlier;
    for (const answered of post.handles) {
      unansweredIn(db, answered, post.place);
    }
    try {
      return { message: storedMessage(db, insertAgentMessage(db, post, post.place, at, effect)), replayed: false };
    } catch (error) {
      // Another connection committed a message with the key since the lookup; the failed insert wrote nothing.
      const raced = isEffectKeyTaken(error) ? effectReceipt(db, effect) : null;
      if (raced === null) throw error;
      return raced;
    }
  }).immediate();
}

/** The message `effect.key` names, as a replay, or `null` when it names none; refused when it was posted
 * with other content. */
function effectReceipt(db: Database, effect: PostEffect): KeyedPost | null {
  const row = db
    .query<{ id: number; effect_digest: string | null }, [string]>(
      "SELECT id, effect_digest FROM chat_messages WHERE effect_key = ?1",
    )
    .get(effect.key);
  if (row === null) return null;
  if (row.effect_digest !== effect.digest) {
    throw new StorageError({ kind: "chat_effect_conflict", key: effect.key, message: row.id });
  }
  return { message: storedMessage(db, chatMessageId(row.id)), replayed: true };
}

function isEffectKeyTaken(error: unknown): boolean {
  return error instanceof SQLiteError && error.message.includes("chat_messages.effect_key");
}

/** Refuses `id` as a message a keyed post answers unless it is a person's message in `place` not handled yet. */
function unansweredIn(db: Database, id: ChatMessageId, place: ChatPlace): void {
  const answered = personMessage(db, id);
  const at = messagePlace(answered);
  if (at.kind !== place.kind || at.id !== place.id) {
    throw new StorageError({ kind: "chat_handle_refused", message: id, why: { elsewhere: `${at.kind} ${at.id}` } });
  }
  if (answered.handledAt !== null) {
    throw new StorageError({ kind: "chat_handle_refused", message: id, why: { answeredBy: answered.handledReplyId } });
  }
}

/** Stores the agent's message `post` in `place` with its actions, form, and uploads, and marks the messages
 * it answers handled. */
function insertAgentMessage(
  db: Database,
  post: AgentPost,
  place: ChatPlace,
  at: number,
  effect: PostEffect | null,
): ChatMessageId {
  const id = insert(db, openPlace(db, place), "agent", post.body, at, effect);
  if (post.changeable) {
    db.run("UPDATE chat_messages SET changeable = 1 WHERE id = ?1", [id]);
  }
  post.actions.forEach((action, position) => {
    db.run(
      `INSERT INTO chat_actions (message_id, position, key, label, style)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
      [id, position, action.key, action.label, action.style],
    );
  });
  if (post.form !== null) {
    db.run("INSERT INTO chat_forms (message_id, form) VALUES (?1, ?2)", [id, JSON.stringify(post.form)]);
  }
  attach(db, id, "agent", post.attachments);
  for (const answered of post.handles) {
    handle(db, { message: answered, reply: id, task: null }, at);
  }
  return id;
}

/** A person's click on an action of the agent's message. */
export interface ChatClick {
  /** The agent's message. */
  message: ChatMessageId;
  /** The action's key. */
  key: string;
  /** Names the click, so sending it again returns the stored choice. */
  clientId: string;
}

/** The person's message that records a choice, and the agent's message with its choice. */
export interface ChosenAction {
  choice: ChatMessage;
  offered: ChatMessage;
}

/**
 * Records that a person chose the action `click.key` on the agent's message
 * `click.message`, as a person's message in the same place whose body is the action's
 * label, so the agent receives it like any other message. A message takes one choice, and
 * only while its place takes messages. A changeable message takes a different choice as a
 * new one, recorded beside the earlier ones, until the agent closes its actions; choosing
 * its current choice again returns that choice. `click.clientId` names the click, so
 * sending it again returns the stored choice.
 */
export function chooseChatAction(db: Database, click: ChatClick, at: number): ChosenAction {
  return db.transaction(() => {
    let choiceId = messageWithClientId(db, click.clientId);
    if (choiceId === null) {
      const offered = agentMessage(db, click.message);
      if (offered.chosen !== null && !offered.changeable) {
        throw new StorageError({ kind: "chat_action_chosen", message: click.message, key: offered.chosen.key });
      }
      if (offered.actionsClosed !== null) {
        throw new StorageError({ kind: "chat_actions_closed", message: click.message, at: offered.actionsClosed.at });
      }
      const action = offered.actions.find((candidate) => candidate.key === click.key);
      if (action === undefined) {
        throw new StorageError({ kind: "chat_action_not_found", message: click.message, key: click.key });
      }
      if (offered.chosen !== null && offered.chosen.key === click.key) {
        return { choice: storedMessage(db, offered.chosen.choiceId), offered };
      }
      choiceId = insert(db, openPlace(db, messagePlace(offered)), "user", action.label, at);
      setClientId(db, choiceId, click.clientId);
      db.run(
        `INSERT INTO chat_choices (message_id, key, choice_id, at)
         VALUES (?1, ?2, ?3, ?4)`,
        [click.message, click.key, choiceId, at],
      );
    }
    const choice = storedMessage(db, choiceId);
    if (choice.choiceOf === null) {
      throw new StorageError({
        kind: "invalid_data",
        reason: `client id ${debugString(click.clientId)} names a message, not a choice`,
      });
    }
    return { choice, offered: storedMessage(db, choice.choiceOf.messageId) };
  })();
}

/** The agent's message `id` with the form it asks, while it takes answers: not once its actions are closed. */
function openForm(db: Database, id: ChatMessageId): ChatMessage & { form: NonNullable<ChatMessage["form"]> } {
  const offered = agentMessage(db, id);
  if (offered.form === null) {
    throw new StorageError({ kind: "chat_form_not_found", message: id });
  }
  if (offered.actionsClosed !== null) {
    throw new StorageError({ kind: "chat_actions_closed", message: id, at: offered.actionsClosed.at });
  }
  return { ...offered, form: offered.form };
}

/** `answers` in the form's order, refused unless they fit the form on message `id`. */
function fitAnswers(
  id: ChatMessageId,
  form: ChatForm,
  answers: readonly ChatFormAnswer[],
  complete: boolean,
): ChatFormAnswer[] {
  const checked = checkFormAnswers(form, answers, complete);
  if ("problem" in checked) {
    throw new StorageError({ kind: "chat_form_answers_invalid", message: id, problem: checked.problem });
  }
  return checked.answers;
}

/** The note on a submission to the form on message `id`, trimmed, or `null` for none; refused when too long. */
function fitNote(id: ChatMessageId, note: string | null): string | null {
  const checked = checkFormNote(note);
  if ("problem" in checked) {
    throw new StorageError({ kind: "chat_form_answers_invalid", message: id, problem: checked.problem });
  }
  return checked.note;
}

/**
 * Saves `answers` (any of the form's items, one answer each) as the draft of the form on the agent's message
 * `id`, replacing the earlier draft, while the form takes answers; one-time values are left out. Returns the agent's
 * message.
 */
export function saveChatFormDraft(
  db: Database,
  id: ChatMessageId,
  answers: readonly ChatFormAnswer[],
  at: number,
): ChatMessage {
  return db.transaction(() => {
    const offered = openForm(db, id);
    const { form } = offered.form;
    const draft = withoutOneTimeAnswers(form, fitAnswers(id, form, answers, false));
    db.run("UPDATE chat_forms SET draft = ?2, draft_at = ?3 WHERE message_id = ?1", [id, JSON.stringify(draft), at]);
    return storedMessage(db, id);
  })();
}

/** The longest notice, in UTF-16 code units, the agent may set on its form. */
const FORM_NOTICE_LIMIT = 500;

/**
 * Sets what the form on the agent's message `id` tells people while it takes answers, such as that the agent went on
 * without them, replacing the earlier notice; `null` clears it. Refused once the form is closed, and unless the
 * notice, trimmed, is 1 to `FORM_NOTICE_LIMIT` code units long. Returns the agent's message.
 */
export function setChatFormNotice(db: Database, id: ChatMessageId, notice: string | null): ChatMessage {
  return db.transaction(() => {
    openForm(db, id);
    const trimmed = notice === null ? null : notice.trim();
    if (trimmed !== null && (trimmed.length === 0 || trimmed.length > FORM_NOTICE_LIMIT)) {
      const problem = `it must be 1 to ${FORM_NOTICE_LIMIT} characters, not ${trimmed.length}`;
      throw new StorageError({ kind: "chat_form_notice_invalid", message: id, problem });
    }
    db.run("UPDATE chat_forms SET notice = ?2 WHERE message_id = ?1", [id, trimmed]);
    return storedMessage(db, id);
  })();
}

/** A person's submission of a form on the agent's message. */
export interface FormSubmission {
  /** The agent's message. */
  message: ChatMessageId;
  /** One answer for every item. */
  answers: readonly ChatFormAnswer[];
  /** Names the submission, so sending it again returns the stored one. */
  clientId: string;
  /** What the person adds to the whole submission, or `null` for nothing; blank is nothing. */
  note: string | null;
}

/** The person's message that records a form's submission, and the agent's message with the form. */
export interface SubmittedForm {
  answer: ChatMessage;
  offered: ChatMessage;
}

/**
 * Records a person's answers to every item of the form on the agent's message, as a person's message in the
 * same place whose body sums them up (`formSummary`), so the agent receives it like any other message; the
 * answers but one-time values become the form's draft too. The form takes a new submission, which replaces the earlier
 * one, until the agent closes the message's actions; submitting the current answers with the same note again returns
 * their message, while another note makes a new submission. `submission.clientId` names the submission, so
 * sending it again returns the stored one.
 */
export function submitChatForm(db: Database, submission: FormSubmission, at: number): SubmittedForm {
  return db.transaction(() => {
    let answerId = messageWithClientId(db, submission.clientId);
    if (answerId === null) {
      const offered = openForm(db, submission.message);
      const answers = fitAnswers(submission.message, offered.form.form, submission.answers, true);
      const note = fitNote(submission.message, submission.note);
      const stored = JSON.stringify(answers);
      const { submitted } = offered.form;
      if (submitted !== null && JSON.stringify(submitted.answers) === stored && submitted.note === note) {
        return { answer: storedMessage(db, submitted.answerId), offered };
      }
      const body = formSummary(offered.form.form, answers, note);
      answerId = recordFormResponse(db, offered, { body, answers, note, clientId: submission.clientId }, at);
      const draft = JSON.stringify(withoutOneTimeAnswers(offered.form.form, answers));
      db.run("UPDATE chat_forms SET draft = ?2, draft_at = ?3 WHERE message_id = ?1", [submission.message, draft, at]);
    }
    return storedFormResponse(db, answerId, submission.clientId);
  })();
}

/**
 * Closes the form on the agent's message without answering it: records a person's message in the same place
 * whose body says so (`DISMISSED_FORM_BODY`) and whose answers are none, so the agent receives it like a
 * submission, which it replaces, and closes the message's actions as the agent does (`closeChatActions`), with
 * nothing decided, so the form takes no further answers. Refused, as a submission is, once the actions are
 * closed. `dismissal.clientId` names the closing, so sending it again returns the stored one.
 */
export function dismissChatForm(
  db: Database,
  dismissal: Pick<FormSubmission, "message" | "clientId">,
  at: number,
): SubmittedForm {
  return db.transaction(() => {
    let answerId = messageWithClientId(db, dismissal.clientId);
    if (answerId === null) {
      const offered = openForm(db, dismissal.message);
      const response = { body: DISMISSED_FORM_BODY, answers: [], note: null, clientId: dismissal.clientId };
      answerId = recordFormResponse(db, offered, response, at);
      closeActions(db, dismissal.message, at, null);
    }
    return storedFormResponse(db, answerId, dismissal.clientId);
  })();
}

/** Records `response` to the form on the agent's message `offered` as a person's message in the same place, with
 * its body, the answers it gives, and its note, named by its client id, so the agent receives it like any other
 * message. */
function recordFormResponse(
  db: Database,
  offered: ChatMessage,
  response: { body: string; answers: readonly ChatFormAnswer[]; note: string | null; clientId: string },
  at: number,
): ChatMessageId {
  const answerId = insert(db, openPlace(db, messagePlace(offered)), "user", response.body, at);
  setClientId(db, answerId, response.clientId);
  db.run("INSERT INTO chat_form_answers (answer_id, message_id, answers, note, at) VALUES (?1, ?2, ?3, ?4, ?5)", [
    answerId,
    offered.id,
    JSON.stringify(response.answers),
    response.note,
    at,
  ]);
  return answerId;
}

/** The person's message `answerId` that `clientId` names, with the agent's message whose form it answers; refused
 * when it answers no form. */
function storedFormResponse(db: Database, answerId: ChatMessageId, clientId: string): SubmittedForm {
  const answer = storedMessage(db, answerId);
  if (answer.formOf === null) {
    throw new StorageError({
      kind: "invalid_data",
      reason: `client id ${debugString(clientId)} names a message, not a form's answers`,
    });
  }
  return { answer, offered: storedMessage(db, answer.formOf.messageId) };
}

/** The longest answer, in UTF-16 code units, the agent may record as decided on its message. */
const DECIDED_NOTE_LIMIT = 4000;

/**
 * Closes the actions of the agent's message `id`, so it takes no further choice and its form no further
 * answers; closing them again keeps the first time. `decided` records what the agent decided itself when no
 * person answered: the key of one of the message's actions and the answer it sent (trimmed, at most
 * `DECIDED_NOTE_LIMIT`), either of which may be unset. Only the close that first closes the actions stores
 * it, so closing again keeps the first decision too.
 */
export function closeChatActions(
  db: Database,
  id: ChatMessageId,
  at: number,
  decided: ChatDecided | null = null,
): ChatMessage {
  return db.transaction(() => {
    const offered = agentMessage(db, id);
    const checked = decided === null ? null : checkDecided(offered, decided);
    if (offered.actionsClosed === null) {
      closeActions(db, id, at, checked);
    }
    return storedMessage(db, id);
  })();
}

/** Closes the actions of the agent's message `id`, still open, at `at`, recording what the agent `decided`, and erases
 * the one-time values submitted on its form. */
function closeActions(db: Database, id: ChatMessageId, at: number, decided: ChatDecided | null): void {
  db.run("UPDATE chat_messages SET actions_closed_at = ?2, decided_key = ?3, decided_note = ?4 WHERE id = ?1", [
    id,
    at,
    decided?.key ?? null,
    decided?.note ?? null,
  ]);
  const form = storedMessage(db, id).form?.form;
  if (!form?.items.some((item) => item.oneTime)) return;
  const submissions = db
    .query<{ answer_id: number; answers: string }, [number]>(
      "SELECT answer_id, answers FROM chat_form_answers WHERE message_id = ?1",
    )
    .all(id);
  for (const { answer_id, answers } of submissions) {
    const erased = eraseOneTimeAnswers(form, JSON.parse(answers) as ChatFormAnswer[]);
    db.run("UPDATE chat_form_answers SET answers = ?2 WHERE answer_id = ?1", [answer_id, JSON.stringify(erased)]);
  }
}

/** `decided` as stored on the agent's message `offered`, refused unless its key is one of the message's actions
 * and its note, trimmed, is 1 to `DECIDED_NOTE_LIMIT` code units long. */
function checkDecided(offered: ChatMessage, decided: ChatDecided): ChatDecided {
  const refuse = (problem: string) => new StorageError({ kind: "chat_decided_invalid", message: offered.id, problem });
  if (decided.key !== null && !offered.actions.some((action) => action.key === decided.key)) {
    throw refuse(`the message offers no action ${debugString(decided.key)}`);
  }
  const note = decided.note === null ? null : decided.note.trim();
  if (note !== null && (note.length === 0 || note.length > DECIDED_NOTE_LIMIT)) {
    throw refuse(`the note must be 1 to ${DECIDED_NOTE_LIMIT} characters, not ${note.length}`);
  }
  return { key: decided.key, note };
}

/**
 * The person's messages the agent has not received yet, in every channel and thread,
 * oldest first. `take` marks them received, so the next call returns only newer ones. `only` keeps to
 * those of the messages it names, so a message that arrived after the caller read the others stays pending.
 */
export function pendingChatMessages(
  db: Database,
  take: boolean,
  at: number,
  only: readonly ChatMessageId[] | null = null,
): ChatMessage[] {
  return db.transaction(() => {
    const named = only === null ? null : new Set<number>(only);
    const ids = db
      .query<{ id: number }, []>(
        `SELECT id FROM chat_messages WHERE author = 'user' AND taken_at IS NULL
         ORDER BY id`,
      )
      .all()
      .filter((row) => named === null || named.has(row.id))
      .map((row) => chatMessageId(row.id));
    if (take) {
      for (const id of ids) {
        db.run(
          `UPDATE chat_messages SET taken_at = ?2, delivered_at = coalesce(delivered_at, ?2)
           WHERE id = ?1`,
          [id, at],
        );
      }
    }
    return ids.map((id) => storedMessage(db, id));
  })();
}

/**
 * Deletes a person's own message for good with its attachments, and records the deletion
 * for the agent to take (`pendingChatDeletions`). The agent's and the system's messages
 * stay, and so does a person's message that records a choice, which its question shows.
 * Returns the keys the deleted attachments' bytes are stored under, for removing them.
 */
export function deleteUserMessage(db: Database, id: ChatMessageId, at: number): string[] {
  return db.transaction(() => {
    const found = findMessage(db, id);
    if (found === null) {
      throw new StorageError({ kind: "chat_message_not_found", message: id });
    }
    if (found.author !== "user") {
      throw new StorageError({ kind: "chat_message_not_deletable", message: id, why: found.author });
    }
    if (found.choiceOf !== null) {
      throw new StorageError({ kind: "chat_message_not_deletable", message: id, why: "choice" });
    }
    if (found.formOf !== null) {
      throw new StorageError({ kind: "chat_message_not_deletable", message: id, why: "form" });
    }
    const files = db
      .query<{ file_key: string }, [number]>("SELECT file_key FROM chat_attachments WHERE message_id = ?1")
      .all(id)
      .map((row) => row.file_key);
    // Its attachments go with it (ON DELETE CASCADE), and the search forgets it (trigger).
    db.run("DELETE FROM chat_messages WHERE id = ?1", [id]);
    db.run(
      `INSERT INTO chat_deleted_messages (message_id, channel_id, thread_id, deleted_at)
       VALUES (?1, ?2, ?3, ?4)`,
      [id, found.channelId, found.threadId, at],
    );
    return files;
  })();
}

/** A person's message deleted from the place it was in, at `deletedAt`. */
export interface ChatDeletion {
  id: ChatMessageId;
  channelId: ChatChannelId;
  threadId: ChatThreadId | null;
  deletedAt: number;
}

/**
 * The person's messages deleted since the agent last took the deletions, oldest first.
 * `take` marks them taken, so the next call returns only newer ones. `only` keeps to the deletions of the
 * messages it names.
 */
export function pendingChatDeletions(
  db: Database,
  take: boolean,
  at: number,
  only: readonly ChatMessageId[] | null = null,
): ChatDeletion[] {
  return db.transaction(() => {
    const named = only === null ? null : new Set<number>(only);
    const rows = db
      .query<{ message_id: number; channel_id: number; thread_id: number | null; deleted_at: number }, []>(
        `SELECT message_id, channel_id, thread_id, deleted_at FROM chat_deleted_messages
         WHERE taken_at IS NULL ORDER BY deleted_at, message_id`,
      )
      .all()
      .filter((row) => named === null || named.has(row.message_id));
    if (take) {
      for (const row of rows) {
        db.run("UPDATE chat_deleted_messages SET taken_at = ?2 WHERE message_id = ?1", [row.message_id, at]);
      }
    }
    return rows.map((row) => ({
      id: chatMessageId(row.message_id),
      channelId: chatChannelId(row.channel_id),
      threadId: row.thread_id === null ? null : chatThreadId(row.thread_id),
      deletedAt: row.deleted_at,
    }));
  })();
}

/**
 * Acknowledges a person's messages, all or nothing; acknowledging one again keeps its first
 * receipt.
 */
export function ackChatMessages(db: Database, ids: readonly ChatMessageId[], at: number): ChatMessage[] {
  return db.transaction(() =>
    ids.map((id) => {
      personMessage(db, id);
      acknowledge(db, id, at);
      return storedMessage(db, id);
    }),
  )();
}

/**
 * Marks a person's message handled, by the agent's reply or a task made for it, and
 * acknowledged if it was not yet.
 */
export function markChatHandled(db: Database, handling: ChatHandling, at: number): ChatMessage {
  return db.transaction(() => {
    handle(db, handling, at);
    return storedMessage(db, handling.message);
  })();
}
