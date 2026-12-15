import { randomBytes } from "node:crypto";

import type { LaneMessage, LaneMessageStore } from "./lane-messages.ts";
import { updateLaneMessage } from "./lane-messages.ts";
import { oneLine } from "./line-text.ts";
import { guardText } from "./messenger/http.ts";
import type { ToodoChat, ToodoPlace } from "./messenger/toodo-chat.ts";
import { type Lane, ownerDriven, statusOf } from "./registry.ts";
import { immediate } from "./store.ts";
import { ToodoWriteFailed } from "./toodo-client.ts";

type State = "assigned" | "publishing" | "answered" | "handed" | "withdrawn";
type Actor = { kind: "lead" } | { kind: "lane"; lane: string; run: string; token: string };
type AnswerFile = { name: string; contentType: string; base64: string };
type Payload = { text: string; files: readonly AnswerFile[]; attachments?: readonly number[] };
type Receipt = { id: number; place: ToodoPlace; attachments: readonly number[]; replayed?: true };
type Emit = (id: string, line: string) => unknown;
type LifecycleLane = Pick<Lane, "key" | "status" | "closedAt" | "webManual" | "ownerTakeover" | "fileRun" | "pendingFileRun">;

export type OwnerQuestion = {
  message_id: number; server: string; thread_id: number; task_id: number | null; body: string;
  lane: string; run: string; token: string; state: State; actor: Actor["kind"] | null;
  effect_key: string; payload: string | null; assigned_at: number; acked_at: number | null;
  deadline_at: number; answer_id: number | null; reason: string | null; updated_at: number;
};

export class OwnerQuestionRefused extends Error {}

export const questionServer = (url: string): string => {
  const u = new URL(url);
  return `${u.hostname.replace(/^\[|\]$/g, "")}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
};
export const ownerQuestionMessageId = (id: number): string => `owner-q-${id}`;
export const steeringQuestionId = (id: string): number | undefined => /^owner-q-([1-9]\d*)$/.test(id) ? Number(id.slice(8)) : undefined;
const threadRef = (q: OwnerQuestion): string => `toodo:thread/${q.thread_id}`;
const threadPlace = (q: OwnerQuestion): ToodoPlace => ({ kind: "thread", id: q.thread_id });
export const answerCommand = (q: OwnerQuestion): string => `dori send toodo --to ${threadRef(q)} --handles ${q.message_id} --text "<answer>"`;
const readAnswer = (q: OwnerQuestion): string => `dori take to read the journal, or open ${threadRef(q)} to read answer ${q.answer_id}`;
const retryLead = (q: OwnerQuestion): string => `repeat the original command with the exact same text and files: ${answerCommand(q)}`;
const nextStep = (q: OwnerQuestion): string => {
  if (q.state === "withdrawn") return "run dori take for the next owner message; do not answer the deleted question";
  if (q.state === "answered") return `run ${readAnswer(q)}`;
  if (q.state === "handed") return `run ${answerCommand(q)}`;
  if (q.state === "publishing" && q.actor === "lead") return retryLead(q);
  return "wait for the lane's answer or OWNER_QUESTION_HANDOVER, then run dori take";
};

/** All transitions write through the lane-message connection. No asynchronous work runs in a transaction. */
export class OwnerQuestions {
  private readonly db;
  constructor(private readonly messages: LaneMessageStore) { this.db = messages.database; }

  get(server: string, id: number): OwnerQuestion | undefined {
    return (this.db?.query("SELECT * FROM owner_questions WHERE message_id=? AND server=?").get(id, server) as OwnerQuestion | null) ?? undefined;
  }

  openInThread(server: string, thread: number): OwnerQuestion | undefined {
    return (this.db?.query(`SELECT * FROM owner_questions WHERE server=? AND thread_id=?
      AND state IN ('assigned','publishing','handed') ORDER BY message_id LIMIT 1`).get(server, thread) as OwnerQuestion | null) ?? undefined;
  }

  private list(state: State): OwnerQuestion[] {
    return (this.db?.query("SELECT * FROM owner_questions WHERE state=? ORDER BY message_id").all(state) as OwnerQuestion[] | undefined) ?? [];
  }

  assign(input: { id: number; server: string; thread: number; task?: number; body: string; lane: string; run: string; now: number; ackMs: number },
    queue: (token: string) => LaneMessage): { question: OwnerQuestion; message?: LaneMessage } {
    const db = this.db;
    if (!db) throw new Error("question assignment requires the durable lane-message store; run dori take and answer as lead");
    return immediate(db, () => {
      const existing = this.get(input.server, input.id);
      if (existing) return { question: existing };
      const token = randomBytes(8).toString("hex");
      db.query(`INSERT INTO owner_questions (message_id,server,thread_id,task_id,body,lane,run,token,state,effect_key,assigned_at,deadline_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'assigned',?,?,?,?)`).run(input.id, input.server, input.thread, input.task ?? null,
        input.body, input.lane, input.run, token, `c-answer:${input.server}:${input.thread}:${input.id}:r1`, input.now, input.now + input.ackMs, input.now);
      const message = queue(token);
      return { question: this.get(input.server, input.id)!, message };
    });
  }

  /** Returns the lead's tracked handle or refuses before stale-inbox checks or uploads. */
  leadTarget(server: string, place: ToodoPlace, handles: readonly number[]): OwnerQuestion | undefined {
    const q = handles.map((id) => this.get(server, id)).find((row) => row !== undefined);
    if (q) {
      if (handles.length !== 1 || place.kind !== "thread" || place.id !== q.thread_id)
        throw new OwnerQuestionRefused(`question ${q.message_id} requires its own thread and exactly one handle; ${nextStep(q)}`);
      if (q.state !== "handed" && q.actor !== "lead") throw new OwnerQuestionRefused(`question ${q.message_id} is ${q.state}; ${nextStep(q)}`);
    } else if (!handles.length && place.kind === "thread") {
      const open = this.openInThread(server, place.id);
      if (open) throw new OwnerQuestionRefused(`question ${open.message_id} is ${open.state}; no unlinked send, even with --force; ${nextStep(open)}`);
    }
    return q;
  }

  private matches(q: OwnerQuestion, actor: Actor): boolean {
    return actor.kind === "lead" || (q.lane === actor.lane && q.run === actor.run && q.token === actor.token);
  }

  reserve(server: string, id: number, actor: Actor, text: string, files: readonly AnswerFile[], now: number): OwnerQuestion {
    const db = this.db;
    const content: Payload = { text: guardText(text).trim(), files };
    const payload = JSON.stringify(content);
    const start = actor.kind === "lead" ? "handed" : "assigned";
    const refuse = (why: string, q?: OwnerQuestion): never => {
      throw new OwnerQuestionRefused(`question ${id}: ${why}; ${q ? nextStep(q) : "run dori take to find the current owner message"}`);
    };
    if (!db) return refuse("no question store");
    return immediate(db, () => {
      db.query(`UPDATE owner_questions SET state='publishing',actor=?,payload=?,reason=NULL,updated_at=?
        WHERE message_id=? AND server=? AND state=? AND (?='lead' OR (lane=? AND run=? AND token=?))`).run(
        actor.kind, payload, now, id, server, start, actor.kind,
        actor.kind === "lane" ? actor.lane : null, actor.kind === "lane" ? actor.run : null, actor.kind === "lane" ? actor.token : null);
      const q = this.get(server, id);
      if (!q) return refuse("not tracked on this server");
      if (!this.matches(q, actor)) return refuse("lane, run or token no longer owns it", q);
      if ((q.state !== "publishing" && q.state !== "answered") || q.actor !== actor.kind) return refuse(`owned by ${q.actor ?? q.state}`, q);
      if (!content.text && !files.length) return refuse("an answer needs text or a file", { ...q, state: start });
      const saved = JSON.parse(q.payload!) as Payload;
      if (JSON.stringify({ text: saved.text, files: saved.files }) !== payload) return refuse("already reserved with different content", q);
      return q;
    });
  }

  private supersede(q: OwnerQuestion, now: number): void {
    const message = this.messages.get(ownerQuestionMessageId(q.message_id));
    if (message?.state === "queued" || message?.state === "delivered")
      updateLaneMessage(this.messages, message, { state: "superseded", blocked: q.reason ?? `question ${q.state}` }, now);
  }

  /** A handover never stops or steals a publication already in flight. */
  handover(q: OwnerQuestion, reason: string, now: number, actor?: Actor): boolean {
    const db = this.db;
    if (!db || (actor && !this.matches(q, actor))) return false;
    return immediate(db, () => {
      const changed = db.query(`UPDATE owner_questions SET state='handed',reason=?,updated_at=?
        WHERE message_id=? AND server=? AND state='assigned'`).run(reason, now, q.message_id, q.server).changes;
      if (changed) this.supersede({ ...q, state: "handed", reason }, now);
      return changed > 0;
    });
  }

  withdraw(server: string, place: ToodoPlace, id: number, now: number): void {
    const db = this.db;
    if (!db || place.kind !== "thread") return;
    immediate(db, () => {
      const q = this.get(server, id);
      if (!q || q.thread_id !== place.id) return;
      const reason = "owner deleted the question";
      const changed = db.query(`UPDATE owner_questions SET state='withdrawn',reason=?,updated_at=?
        WHERE message_id=? AND server=? AND state IN ('assigned','handed')`).run(reason, now, id, server).changes;
      if (changed) this.supersede({ ...q, state: "withdrawn", reason }, now);
    });
  }

  /** The delivery path calls this again immediately before the runner send, not just when listing queued messages. */
  deliveryRefusal(id: string, server: string, lane: LifecycleLane): string | undefined {
    const message = steeringQuestionId(id);
    if (message === undefined) return;
    const q = this.get(server, message);
    if (!q || q.state !== "assigned") return `question ${q?.state ?? "missing"}`;
    return lifecycleReason(q, lane);
  }

  async reconcileHandovers(emit: Emit): Promise<void> {
    for (const q of this.list("handed")) {
      await emit(`owner-question-handover:${q.message_id}`, `OWNER_QUESTION_HANDOVER ${q.lane} ${threadRef(q)} ${q.message_id} ${q.reason}: ${oneLine(q.body)}; answer once: ${answerCommand(q)}`);
    }
  }

  async tick(lanes: () => Promise<readonly LifecycleLane[]>, now: number, answerMs: number, emit: Emit): Promise<void> {
    const assigned = this.list("assigned");
    if (assigned.length) {
      const current = new Map((await lanes()).map((lane) => [lane.key, lane]));
      for (const q of assigned) {
        const reason = lifecycleReason(q, current.get(q.lane));
        if (reason) { this.handover(q, reason, now); continue; }
        const ack = q.acked_at ?? this.messages.get(ownerQuestionMessageId(q.message_id))?.ackedAt;
        if (q.acked_at === null && ack !== undefined && ack <= q.deadline_at) {
          this.db?.query(`UPDATE owner_questions SET acked_at=?,deadline_at=?,updated_at=?
            WHERE message_id=? AND server=? AND state='assigned' AND acked_at IS NULL`).run(ack, ack + answerMs, now, q.message_id, q.server);
        }
        if (q.acked_at === null && (ack === undefined || ack > q.deadline_at)) {
          if (now >= q.deadline_at) this.handover(q, "lane did not acknowledge it in time", now);
        } else if (now >= (q.acked_at === null ? ack! + answerMs : q.deadline_at)) {
          this.handover(q, "lane did not answer it in time", now);
        }
      }
    }
    await this.reconcileHandovers(emit);
  }

  async retryPublications(server: string, chat: ToodoChat, now: () => number, emit: Emit): Promise<void> {
    for (const q of this.list("publishing")) {
      if (q.server !== server) { await this.stuck(q, "writer server changed", emit); continue; }
      try { await this.publish(q, chat, now, emit); }
      catch (e) {
        if (!(e instanceof OwnerQuestionRefused)) throw e;
      }
    }
  }

  private async stuck(q: OwnerQuestion, reason: string, emit?: Emit): Promise<void> {
    await emit?.(`owner-question-stuck:${q.message_id}`, `OWNER_QUESTION_STUCK ${q.lane} ${threadRef(q)} ${q.message_id} ${reason}; restore keyed reply_in_chat at ${q.server}, then run dori take; the supervisor retries the saved answer`);
  }

  async publish(q: OwnerQuestion, chat: ToodoChat, now: () => number, emit?: Emit): Promise<Receipt | undefined> {
    const db = this.db!;
    const payload = JSON.parse(q.payload!) as Payload;
    if (q.state === "answered") return { id: q.answer_id!, place: threadPlace(q), attachments: payload.attachments ?? [], replayed: true };
    if (!(await chat.capabilities()).effectKey) {
      await this.stuck(q, "server does not advertise effect_key", emit);
      return;
    }
    // Recheck after the capability probe. File uploads precede the keyed post but follow the reservation; only the
    // attachment ids durably selected here are ever used for that key (an unused upload expires as usual).
    const active = this.get(q.server, q.message_id);
    if (active?.state === "answered" && active.actor === q.actor) return this.publish(active, chat, now, emit);
    if (active?.state !== "publishing" || active.actor !== q.actor || (JSON.parse(active.payload!) as Payload).text !== payload.text)
      throw new OwnerQuestionRefused(`question ${q.message_id}: publication reservation changed; ${active ? nextStep(active) : "run dori take"}`);
    let attachments = (JSON.parse(active.payload!) as Payload).attachments;
    if (!attachments && payload.files.length) {
      const uploaded: number[] = [];
      for (const f of payload.files) uploaded.push((await chat.upload({ name: f.name, contentType: f.contentType, data: Buffer.from(f.base64, "base64") })).id);
      db.query("UPDATE owner_questions SET payload=? WHERE message_id=? AND server=? AND state='publishing' AND actor=? AND payload=?")
        .run(JSON.stringify({ ...payload, attachments: uploaded }), q.message_id, q.server, q.actor, active.payload);
      const saved = this.get(q.server, q.message_id);
      if (saved?.state === "answered" && saved.actor === q.actor) return this.publish(saved, chat, now, emit);
      attachments = saved?.payload ? (JSON.parse(saved.payload) as Payload).attachments : undefined;
      if (!attachments) throw new OwnerQuestionRefused(`question ${q.message_id}: attachment reservation changed; ${saved ? nextStep(saved) : "run dori take"}`);
    }
    const posting = this.get(q.server, q.message_id);
    if (posting?.state === "answered" && posting.actor === q.actor) return this.publish(posting, chat, now, emit);
    const expected = JSON.stringify({ text: payload.text, files: payload.files, ...(attachments ? { attachments } : {}) });
    if (posting?.state !== "publishing" || posting.actor !== q.actor || posting.payload !== expected)
      throw new OwnerQuestionRefused(`question ${q.message_id}: publication reservation changed; ${posting ? nextStep(posting) : "run dori take"}`);
    try {
      const sent = await chat.reply(threadPlace(q), payload.text, [q.message_id], attachments, [], false, undefined, q.effect_key);
      immediate(db, () => {
        const changed = db.query(`UPDATE owner_questions SET state='answered',answer_id=?,reason=NULL,updated_at=?
          WHERE message_id=? AND server=? AND state='publishing' AND actor=? AND payload=?`).run(sent.id, now(), q.message_id, q.server, q.actor, expected).changes;
        if (changed) this.supersede({ ...q, state: "answered" }, now());
      });
      return { id: sent.id, place: sent.place, attachments: sent.attachments.map((a) => a.id), ...(sent.replayed ? { replayed: true } : {}) };
    } catch (e) {
      if (e instanceof ToodoWriteFailed && /unknown field|tool not found/i.test(e.message)) {
        await this.stuck(q, "server refused the keyed publication capability", emit);
        return;
      }
      // Only typed validation/not-found errors certify no insert; HTTP, network and malformed receipts are ambiguous.
      if (!(e instanceof ToodoWriteFailed && ["invalidInput", "messageNotFound", "threadNotFound", "attachmentNotFound"].includes(e.code ?? ""))) throw e;
      const reason = oneLine(e.message);
      db.query(`UPDATE owner_questions SET state=?,actor=NULL,payload=NULL,reason=?,updated_at=?
        WHERE message_id=? AND server=? AND state='publishing' AND actor=? AND payload=?`).run(
        q.actor === "lead" ? "handed" : "assigned", reason, now(), q.message_id, q.server, q.actor, expected);
      const current = this.get(q.server, q.message_id)!;
      await emit?.(`owner-question-refused:${q.message_id}`, `OWNER_QUESTION_STUCK ${q.lane} ${threadRef(q)} ${q.message_id} answer refused: ${reason}; ${nextStep(current)}`);
      throw new OwnerQuestionRefused(`question ${q.message_id}: answer refused: ${reason}; ${nextStep(current)}`);
    }
  }
}

export const lifecycleReason = (q: OwnerQuestion, lane: LifecycleLane | undefined): string | undefined =>
  !lane || lane.key !== q.lane || statusOf(lane) === "closed" ? "lane closed"
    : statusOf(lane) === "paused" ? "lane paused"
    : ownerDriven(lane) ? "owner took over the lane"
    : lane.fileRun?.id !== q.run || (lane.pendingFileRun && lane.pendingFileRun.id !== q.run) ? "lane run was replaced"
    : undefined;
