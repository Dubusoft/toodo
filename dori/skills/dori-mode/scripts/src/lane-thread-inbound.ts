import { queueSteering } from "./ci-follow.ts";
import type { DirectRouting, InboundSide } from "./decision-inbound.ts";
import type { TargetLane } from "./decision-store.ts";
import type { LaneMessage, LaneMessageStore } from "./lane-messages.ts";
import { runnerOf } from "./lane-ops.ts";
import { laneCli } from "./launch-footer.ts";
import { type ToodoChat, type ToodoChatMessage, toodoErrorText, toodoRef } from "./messenger/toodo-chat.ts";
import { OwnerQuestions, type OwnerQuestion, ownerQuestionMessageId } from "./owner-questions.ts";
import { type Lane, type LaneStatus, ownerDriven, statusOf } from "./registry.ts";

type ThreadLane = TargetLane & Pick<Lane, "thread" | "closedAt" | "status" | "pane" | "webManual" | "ownerTakeover" | "conversation" | "fileRun" | "pendingFileRun">;
/** The lane statuses whose lane takes the owner's thread message itself; on a done claim, the message withdraws it. */
const TAKES_MESSAGES: ReadonlySet<LaneStatus> = new Set(["working", "done-claimed", "verified-done"]);

export type LaneThreadRouting = Omit<DirectRouting, "lanes"> & {
  /** Withdraws lane `key`'s done claim, if it stands on one, for files the owner sent (owner-withdrawal.ts). */
  readonly withdrawForFiles: (key: string) => Promise<void>;
  readonly lanes: () => Promise<readonly ThreadLane[]>;
  readonly questions?: { readonly server: string; readonly ackMs: () => number; readonly runnerSupported: (runner: string) => boolean };
};

/**
 * Tries an unclaimed plain owner message (decision-toodo-cards.ts routeToodoOwnerMessage). Count all open matches
 * before checking eligibility: a paused or owner-driven lane still makes the thread ambiguous. A stored id preserves
 * the direct route on replay even when its lane has since closed (ci-follow.ts deliverLaneMessages reports that loss).
 * A message with files goes to the lead, who ships them to the lane (`dori attach`); it withdraws the lane's done claim
 * at once all the same.
 */
export const routeLaneThreadMessage = async (routing: LaneThreadRouting, chat: () => ToodoChat, m: ToodoChatMessage): Promise<InboundSide> => {
  if (m.author !== "user" || m.place.kind !== "thread" || /^@(lead|dori)/i.test(m.body.trimStart())) return "lead";
  const ref = toodoRef(m.place);
  const id = `owner-msg-${m.id}`;
  let message: LaneMessage | undefined;
  let assigned: { question: OwnerQuestion; message?: LaneMessage } | undefined;
  try {
    const store = routing.store();
    const existing = store.get(id);
    const questions = new OwnerQuestions(store);
    const c = routing.questions;
    const known = c && questions.get(c.server, m.id);
    if (existing) message = existing;
    else if (known) assigned = { question: known };
    else {
      const open = (await routing.lanes()).filter((lane) => statusOf(lane) !== "closed");
      let thread: Awaited<ReturnType<ToodoChat["threads"]>>[number] | undefined;
      if (open.some((lane) => lane.conversation === "c")) {
        thread = (await chat().threads()).find((t) => t.id === m.place.id);
        if (!thread) return "lead";
        const union = [...new Map(open.filter((lane) => lane.thread === ref || (thread?.taskId !== undefined && lane.task === thread.taskId))
          .map((lane) => [lane.key, lane])).values()];
        if (union.some((lane) => lane.conversation === "c")) {
          const lane = union[0];
          if (union.length !== 1 || !lane || !c || !TAKES_MESSAGES.has(statusOf(lane)) || !lane.pane || ownerDriven(lane)
            || !lane.fileRun || lane.pendingFileRun || !c.runnerSupported(runnerOf(lane))) return "lead";
          if (lane.thread && lane.thread !== "none" && lane.thread !== ref) return "lead";
          if (lane.task !== undefined && thread.taskId !== undefined && lane.task !== thread.taskId) return "lead";
          if (m.attachments.length) {
            await routing.withdrawForFiles(lane.key);
            return "lead";
          }
          const caps = await chat().capabilities();
          if (!caps.effectKey || !caps.takeIds || !caps.statusLine || !c.runnerSupported(runnerOf(lane))) return "lead";
          const dori = laneCli(lane);
          const now = routing.now();
          const task = thread.taskId ?? lane.task;
          assigned = questions.assign({ id: m.id, server: c.server, thread: m.place.id, ...(task === undefined ? {} : { task }),
            body: m.body, lane: lane.key, run: lane.fileRun.id, now, ackMs: c.ackMs() }, (token) => queueSteering(store, now, lane, {
            id: ownerQuestionMessageId(m.id), subject: `owner-q:${m.id}`, refuseWhileAsking: true,
            text: `[dori] Owner wrote in ${ref} (message ${m.id}):\n${m.body}\n---\n`
              + `Answer once with ${dori} report ${lane.key} reply --to ${m.id} --token ${token} --text "<answer>"; `
              + `or hand it to the lead with ${dori} report ${lane.key} blocked --to ${m.id} --token ${token} --text "<why>". `
              + "Never answer with progress or milestone.",
          }));
        }
      }
      // A lane without the answer contract (a conversation lane's question binding) is never handed the owner's words:
      // the lead answers in the same thread.
      if (!assigned) return "lead";
    }
  } catch (e) {
    routing.log(`OWNER_MESSAGE_ROUTE_ERROR ${ref}/${m.id} goes to the lead (${toodoErrorText(e)})`);
    return "lead";
  }
  if (assigned) {
    // Let failure keep the inbox item pending; a replay only repeats these post-commit steps.
    await chat().ack([m.id]);
    await routing.emit(`owner-question-assigned:${m.id}`, `OWNER_QUESTION_ASSIGNED ${assigned.question.lane} ${ref} ${m.id}`);
    const queued = assigned.message;
    if (queued) void Promise.resolve().then(() => routing.attempt?.(queued)).catch((e: unknown) => {
      routing.log(`OWNER_QUESTION_ROUTE_ERROR immediate delivery of ${queued.id} failed (${toodoErrorText(e)}); the next pass retries`);
    });
    return "direct";
  }
  // A message queued to a lane before direct delivery moved to the lead is handed over by handOverLegacyOwnerMessages.
  if (message) return "direct";
  return "lead";
};

/** The id of an owner message delivered straight to a lane without the answer contract (no longer queued). */
const LEGACY_OWNER_MESSAGE = /^owner-msg-(\d+)$/;

/**
 * Hands every owner message still owed to a lane by the retired direct delivery (queued, delivered or acked, of any age)
 * to the lead: one urgent OWNER_MESSAGE_HANDOVER per message under `owner-msg-handover:<id>` first, then the message is
 * superseded, so a restart in between hands it over once more under the same id and never loses it.
 */
export const handOverLegacyOwnerMessages = async (store: LaneMessageStore, emit: (id: string, line: string) => unknown, now: number): Promise<void> => {
  for (const m of store.list({ states: ["queued", "delivered", "acked"] })) {
    const id = LEGACY_OWNER_MESSAGE.exec(m.id)?.[1];
    if (!id) continue;
    const ref = /thread (toodo:\S+) \(message/.exec(m.text)?.[1] ?? "toodo";
    const body = (m.text.split("\n---\n")[0] ?? "").split("\n").slice(1).join(" ").replace(/\s+/g, " ").trim();
    await emit(`owner-msg-handover:${id}`, `OWNER_MESSAGE_HANDOVER ${m.lane} ${ref} ${id}: this owner message went to the lane before direct delivery moved to you; answer it in its thread unless it is answered (dori send --to ${ref} --handles ${id} --text TEXT): ${body}`);
    store.put({ ...m, state: "superseded", updatedAt: now });
  }
};
