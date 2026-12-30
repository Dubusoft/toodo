import type { LaneCommandRun, LaneSendReply } from "../../../../../src/lib/lane-conversation.ts";
import { deliverLaneMessage, queueSteering } from "./ci-follow.ts";
import type { FlowDeps } from "./done-flow.ts";
import { openLaneMessages, updateLaneMessage } from "./lane-messages.ts";
import { openOperations, operationId } from "./operations.ts";
import { closingNow, ownerTextSubject, withdrawIfReplied } from "./owner-withdrawal.ts";
import { type Lane, statusOf } from "./registry.ts";
import { sendMessageId } from "./runner/omo-send.ts";

/*
 * `dori lane send <key> --text`: the lead's free-form message to a lane, local or remote, instead of typing into its
 * pane by hand. It is a lead steering message (queueSteering) with its own id, typed once now through the lane's runner,
 * which does the pre-send check (live agent, empty input line, a prompt) and refuses while the lane shows a question
 * prompt (`refuseWhileAsking`). A text the pane does not take now is superseded, never typed later behind the lead's
 * back: the lead reads the line and decides. A lane its owner took over in the web terminal (Lane.ownerTakeover) is
 * refused before anything is queued.
 *
 * The owner's message from the web app's lane panel (the supervisor Worker's `lane-send`) takes the same way, but is
 * typed as the owner wrote it: no marker and no ack line. One that names a command of the lane's omo runs as it
 * (lane-commands.ts). Its delivery closes it, so it is never escalated as
 * unconfirmed; the lane answers it in the conversation. The app names each text with a client id and repeats it on a
 * retry: a known text is never a second message. One the lane took is answered as such, a refused one is queued again,
 * and one whose attempt a restart interrupted stays queued for the pass that finishes it (ci-follow.ts deliver). Once
 * it reached a lane that claimed done, that claim is withdrawn (owner-withdrawal.ts).
 */

/**
 * The send's outcome as one line for the lead, plus what a caller that does not read lines needs: how far a sent
 * text got (`delivery`), and why a refused one was refused (`refusal`: the owner took the lane over, it shows a
 * question prompt, or, for the owner's text only, it is closed, closes right now or has no terminal any more: nothing
 * was typed, and the text goes to the lane that continues it, lane-continue.ts sendOwnerText).
 */
export type LaneSendResult = {
  readonly ok: boolean;
  readonly line: string;
  readonly delivery?: "delivered" | "unconfirmed";
  /** The owner's text ran as a command of the lane's omo: what became of it. */
  readonly command?: LaneCommandRun;
  readonly refusal?: "takeover" | "asking" | "closing" | "gone";
};

/** Who wrote the text: the lead (`dori lane send`) or the owner (the web app's lane panel). */
type LaneSendFrom = "lead" | "owner";

/** The message id of a text to lane `key`: `name` is the app's client id of it, or the time it was sent. */
export const laneSendId = (key: string, name: string | number): string => `lane-send-${key}-${name}`;

/** The lead's text as written (line breaks kept, only the ends trimmed), marked `[LEAD]` unless it already is. */
export const laneSendText = (text: string): string => {
  const body = text.replace(/\r\n?/g, "\n").trim();
  return body.startsWith("[LEAD]") ? body : `[LEAD] ${body}`;
};

/** Why a send failed though the lane may have taken the text: its runner heard nothing back from omo in time. */
const UNANSWERED = /\btimed out\b/;

/** Why a send failed on a lane whose runner has no terminal for it any more: nothing was typed. */
const LANE_GONE = /\bRUNNER_LANE_(?:UNKNOWN|ABSENT)\b|^lane has no pane$/;

/**
 * What became of the text the app sent lane `key` as `clientId` while it was open, now that the lane is closed: taken,
 * possibly taken (`unconfirmed`), or undefined when the lane never got it and it may go to another lane. A command that
 * still ran can no longer say how it ended.
 */
export const closedLaneText = (
  deps: Pick<FlowDeps, "config" | "operations">, key: string, clientId: string,
): Extract<LaneSendReply, { readonly ok: true }> | undefined => {
  const messages = openLaneMessages(deps.config);
  const ops = deps.operations ?? openOperations(deps.config);
  try {
    const sent = messages.get(laneSendId(key, clientId));
    if (!sent) return undefined;
    if (sent.command) {
      const command: LaneCommandRun = sent.command.outcome === "running"
        ? { outcome: "ran", output: "It is not known how the command ended: the lane closed while it ran." } : sent.command;
      return { ok: true, delivery: "delivered", command };
    }
    if (sent.state === "delivered" || sent.state === "acked") return { ok: true, delivery: sent.unconfirmed ? "unconfirmed" : "delivered" };
    const attempt = ops.get(operationId({ lane: key, action: "lane-message", target: sent.id }))?.state;
    return attempt === "attempted" || attempt === "ambiguous" || UNANSWERED.test(sent.blocked ?? "") ? { ok: true, delivery: "unconfirmed" } : undefined;
  } finally {
    if (!deps.operations) ops.close();
    messages.close();
  }
};

export const sendToLane = async (
  deps: FlowDeps, lane: Lane, text: string, from: LaneSendFrom = "lead", clientId?: string,
): Promise<LaneSendResult> => {
  const messages = openLaneMessages(deps.config);
  const ops = deps.operations ?? openOperations(deps.config);
  try {
    const now = deps.clock.now();
    const id = laneSendId(lane.key, clientId ?? now);
    const current = await deps.registry.read(lane.key) ?? lane;
    const known = messages.get(id);
    const settled = known?.state === "delivered" || known?.state === "acked";
    const operation = operationId({ lane: lane.key, action: "lane-message", target: id });
    const attempt = () => ops.get(operation)?.state;
    if (known?.command?.outcome === "running") {
      // Its command took longer than a send waits: the app sends the text again to hear how it ended.
      const command = await deps.ops.commandRun(current, sendMessageId(`op:${operation}:0`));
      if (command.outcome !== "running") updateLaneMessage(messages, known, { command }, now);
      return { ok: true, delivery: "delivered", command, line: `LANE_SEND_DELIVERED ${lane.key} ${id}: its command is ${command.outcome}` };
    }
    if (current.ownerTakeover && !settled && attempt() !== "attempted") {
      // A copy a killed process left queued would be typed after the release, though the bubble says it did not go.
      if (known?.state === "queued") {
        updateLaneMessage(messages, known, { state: "superseded", blocked: "owner took over the lane" }, now);
      }
      return { ok: false, refusal: "takeover", line: `LANE_SEND_REFUSED ${lane.key} ${id}: the owner took over this lane in the web terminal; nothing was typed; send again after the owner releases it (dori status shows takeover)` };
    }
    const owner = from === "owner";
    // Nothing is awaited from here until the text is queued, so a close either sees it or is seen here.
    if (owner && (statusOf(current) === "closed" || closingNow(deps.registry, lane.key))) {
      return { ok: false, refusal: "closing", line: `LANE_SEND_REFUSED ${lane.key} ${id}: the lane is closing; nothing was typed` };
    }
    const typed = owner ? text.replace(/\r\n?/g, "\n").trim() : laneSendText(text);
    let queued = queueSteering(messages, now, lane, {
      // A later delivery pass must also know that the owner's words ask for no ack.
      id, subject: owner ? ownerTextSubject(id) : id, text: typed, refuseWhileAsking: true, confirm: !owner,
    });
    // Sent again after a refusal: its delivery operation then tries it under a new attempt.
    if (queued.state === "superseded") queued = updateLaneMessage(messages, queued, { state: "queued" }, now);
    let sent = await deliverLaneMessage(deps, ops, messages, current, queued);
    if (sent.state === "queued" && attempt() === "attempted") {
      return {
        ok: true, delivery: "unconfirmed",
        line: `LANE_SEND_UNCONFIRMED ${lane.key} ${id}: an attempt has no result yet; the supervisor finishes it`,
      };
    }
    // An interrupted attempt nobody can settle may have been typed, so it is closed as an unconfirmed one.
    const ambiguous = sent.state === "queued" && attempt() === "ambiguous";
    if (owner && (sent.state === "delivered" || sent.state === "acked" || ambiguous)) {
      if (sent.state !== "acked") {
        const at = deps.clock.now();
        const unconfirmed = ambiguous ? { unconfirmed: true } : {};
        sent = updateLaneMessage(messages, sent, { state: "acked", ackedAt: at, ...unconfirmed }, at);
        await withdrawIfReplied(deps, lane.key);
      }
      return {
        ok: true,
        delivery: sent.unconfirmed ? "unconfirmed" : "delivered",
        ...(sent.command ? { command: sent.command } : {}),
        line: sent.unconfirmed
          ? `LANE_SEND_UNCONFIRMED ${lane.key} ${id}: typed as the owner's message, but the pane did not confirm it took the text; read the pane`
          : `LANE_SEND_DELIVERED ${lane.key} ${id}: typed as the owner's message`,
      };
    }
    if (sent.state === "acked" || (sent.state === "delivered" && !sent.unconfirmed)) {
      return { ok: true, delivery: "delivered", line: `LANE_SEND_DELIVERED ${lane.key} ${id}: the lane confirms with dori report ack ${id}` };
    }
    if (sent.state === "delivered") {
      return { ok: true, delivery: "unconfirmed", line: `LANE_SEND_UNCONFIRMED ${lane.key} ${id}: typed, but the pane did not confirm it took the text; read the pane or wait for dori report ack ${id}` };
    }
    const why = sent.blocked ?? `not delivered (${sent.state})`;
    if (sent.state === "queued") updateLaneMessage(messages, sent, { state: "superseded", blocked: `lane send not delivered: ${why}` }, deps.clock.now());
    if (why.includes("RUNNER_LANE_ASKING")) {
      return { ok: false, refusal: "asking", line: `LANE_SEND_REFUSED ${lane.key} ${id}: ${why}; nothing was typed` };
    }
    return { ok: false, ...(owner && LANE_GONE.test(why) ? { refusal: "gone" as const } : {}), line: `LANE_SEND_FAILED ${lane.key} ${id}: ${why}; nothing was typed` };
  } finally {
    if (!deps.operations) ops.close();
    messages.close();
  }
};
