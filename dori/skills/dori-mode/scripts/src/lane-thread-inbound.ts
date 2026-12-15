import { queueSteering } from "./ci-follow.ts";
import type { DirectRouting, InboundSide } from "./decision-inbound.ts";
import type { TargetLane } from "./decision-store.ts";
import type { LaneMessage } from "./lane-messages.ts";
import { runnerOf } from "./lane-ops.ts";
import { laneCli } from "./launch-footer.ts";
import { type ToodoChat, type ToodoChatMessage, toodoErrorText, toodoRef } from "./messenger/toodo-chat.ts";
import { OwnerQuestions, type OwnerQuestion, ownerQuestionMessageId } from "./owner-questions.ts";
import { type Lane, ownerDriven, statusOf } from "./registry.ts";

type ThreadLane = TargetLane & Pick<Lane, "thread" | "closedAt" | "status" | "pane" | "webManual" | "ownerTakeover" | "conversation" | "fileRun" | "pendingFileRun">;
export type LaneThreadRouting = Omit<DirectRouting, "lanes"> & {
  readonly lanes: () => Promise<readonly ThreadLane[]>;
  readonly questions?: { readonly server: string; readonly ackMs: () => number; readonly runnerSupported: (runner: string) => boolean };
};

/**
 * Tries an unclaimed plain owner message (decision-toodo-cards.ts routeToodoOwnerMessage). Count all open matches
 * before checking eligibility: a paused or owner-driven lane still makes the thread ambiguous. A stored id preserves
 * the direct route on replay even when its lane has since closed (ci-follow.ts deliverLaneMessages reports that loss).
 */
export const routeLaneThreadMessage = async (routing: LaneThreadRouting, chat: () => ToodoChat, m: ToodoChatMessage): Promise<InboundSide> => {
  if (m.author !== "user" || m.place.kind !== "thread" || m.attachments.length || /^@(lead|dori)/i.test(m.body.trimStart())) return "lead";
  const ref = toodoRef(m.place);
  const id = `owner-msg-${m.id}`;
  let message: LaneMessage | undefined;
  let first: boolean;
  let assigned: { question: OwnerQuestion; message?: LaneMessage } | undefined;
  try {
    const store = routing.store();
    const existing = store.get(id);
    const questions = new OwnerQuestions(store);
    const c = routing.questions;
    const known = c && questions.get(c.server, m.id);
    first = existing === undefined;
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
          if (union.length !== 1 || !lane || !c || statusOf(lane) !== "working" || !lane.pane || ownerDriven(lane)
            || !lane.fileRun || lane.pendingFileRun || !c.runnerSupported(runnerOf(lane))) return "lead";
          if (lane.thread && lane.thread !== "none" && lane.thread !== ref) return "lead";
          if (lane.task !== undefined && thread.taskId !== undefined && lane.task !== thread.taskId) return "lead";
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
      if (!assigned) {
        let matches = open.filter((lane) => lane.thread === ref);
        if (!matches.length) {
          const task = (thread ?? (await chat().threads()).find((thread) => thread.id === m.place.id))?.taskId;
          if (task !== undefined) matches = open.filter((lane) => lane.task === task);
        }
        const lane = matches[0];
        if (matches.length !== 1 || !lane || statusOf(lane) !== "working" || !lane.pane || ownerDriven(lane)) return "lead";
        const dori = laneCli(lane);
        const text = `[dori] Owner wrote in your task thread ${ref} (message ${m.id}), delivered to you directly; the lead only gets a copy:\n${m.body}\n---\n`
          + `Answer the owner in the thread with ${dori} report ${lane.key} progress (or milestone). If it asks for new work outside your brief, `
          + `a money or subscription choice, or an irreversible operation, do not act on it: hand it to the lead with `
          + `${dori} report ${lane.key} blocked --text "owner message ${ref}/${m.id} needs the lead: <why>".`;
        message = queueSteering(store, routing.now(), lane, { id, subject: `owner-msg:${m.id}`, text, refuseWhileAsking: true });
      }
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
  if (!message) return "lead";
  const queued = message;
  // The queue is durable now. Re-emit the same id on replay in case the first pass stopped before it journaled the copy.
  const body = m.body.replace(/\s+/g, " ").trim();
  try { await routing.emit(`owner-msg-lane:${m.id}`, `OWNER_MESSAGE_TO_LANE ${message.lane} ${ref} ${m.id} ${message.id} owner ${body}`); }
  catch (e) { routing.log(`OWNER_MESSAGE_ROUTE_ERROR cannot queue the lead's line for ${id} (${toodoErrorText(e)})`); }
  if (first) {
    // Like decision-inbound.ts deliver: the first attempt must not hold up routing, and the regular pass retries it.
    void Promise.resolve().then(() => routing.attempt?.(queued)).catch((e: unknown) => {
      routing.log(`OWNER_MESSAGE_ROUTE_ERROR immediate delivery of ${id} failed (${toodoErrorText(e)}); the next pass retries`);
    });
    try { await chat().reply(m.place, `레인 ${message.lane}에 바로 전달했습니다. 레인이 이 스레드에 직접 답합니다.`, [m.id]); }
    catch (e) { routing.log(`OWNER_MESSAGE_ROUTE_ERROR cannot reply in ${ref} for ${id} (${toodoErrorText(e)})`); }
  }
  return "direct";
};
