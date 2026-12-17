import { deliverLaneMessage, queueSteering } from "./ci-follow.ts";
import type { FlowDeps } from "./done-flow.ts";
import { openLaneMessages, updateLaneMessage } from "./lane-messages.ts";
import { openOperations } from "./operations.ts";
import type { Lane } from "./registry.ts";

/*
 * `dori lane send <key> --text`: the lead's free-form message to a lane, local or remote, instead of typing into its
 * pane by hand. It is a lead steering message (queueSteering) with its own id, typed once now through the lane's runner,
 * which does the pre-send check (live agent, empty input line, a prompt) and refuses while the lane shows a question
 * prompt (`refuseWhileAsking`). A text the pane does not take now is superseded, never typed later behind the lead's
 * back: the lead reads the line and decides. A lane its owner took over in the web terminal (Lane.ownerTakeover) is
 * refused before anything is queued.
 *
 * The owner's message from the web app's lane panel (the supervisor Worker's `lane-send`) takes the same way, but is
 * typed as the owner wrote it: no marker and no ack line. Its delivery closes it, so it is never escalated as
 * unconfirmed; the lane answers it in the conversation.
 */

/**
 * The send's outcome as one line for the lead, plus what a caller that does not read lines needs: how far a sent
 * text got (`delivery`), and why a refused one was refused (`refusal`: the owner took the lane over, or it shows a
 * question prompt).
 */
export type LaneSendResult = {
  readonly ok: boolean;
  readonly line: string;
  readonly delivery?: "delivered" | "unconfirmed";
  readonly refusal?: "takeover" | "asking";
};

/** Who wrote the text: the lead (`dori lane send`) or the owner (the web app's lane panel). */
export type LaneSendFrom = "lead" | "owner";

export const laneSendId = (key: string, now: number): string => `lane-send-${key}-${now}`;

/** The lead's text as written (line breaks kept, only the ends trimmed), marked `[LEAD]` unless it already is. */
export const laneSendText = (text: string): string => {
  const body = text.replace(/\r\n?/g, "\n").trim();
  return body.startsWith("[LEAD]") ? body : `[LEAD] ${body}`;
};

export const sendToLane = async (deps: FlowDeps, lane: Lane, text: string, from: LaneSendFrom = "lead"): Promise<LaneSendResult> => {
  const messages = openLaneMessages(deps.config);
  const ops = deps.operations ?? openOperations(deps.config);
  try {
    const now = deps.clock.now();
    const id = laneSendId(lane.key, now);
    if ((await deps.registry.read(lane.key) ?? lane).ownerTakeover) {
      return { ok: false, refusal: "takeover", line: `LANE_SEND_REFUSED ${lane.key} ${id}: the owner took over this lane in the web terminal; nothing was typed; send again after the owner releases it (dori status shows takeover)` };
    }
    const owner = from === "owner";
    const typed = owner ? text.replace(/\r\n?/g, "\n").trim() : laneSendText(text);
    const queued = queueSteering(messages, now, lane, { id, subject: id, text: typed, refuseWhileAsking: true, confirm: !owner });
    let sent = await deliverLaneMessage(deps, ops, messages, lane, queued);
    if (owner && sent.state === "delivered") {
      sent = updateLaneMessage(messages, sent, { state: "acked", ackedAt: deps.clock.now() }, deps.clock.now());
      return {
        ok: true,
        delivery: sent.unconfirmed ? "unconfirmed" : "delivered",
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
    return { ok: false, line: `LANE_SEND_FAILED ${lane.key} ${id}: ${why}; nothing was typed` };
  } finally {
    if (!deps.operations) ops.close();
    messages.close();
  }
};
