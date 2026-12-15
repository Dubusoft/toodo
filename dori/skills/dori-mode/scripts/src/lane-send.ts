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
 */

export type LaneSendResult = { readonly ok: boolean; readonly line: string };

export const laneSendId = (key: string, now: number): string => `lane-send-${key}-${now}`;

/** The lead's text as written (line breaks kept, only the ends trimmed), marked `[LEAD]` unless it already is. */
export const laneSendText = (text: string): string => {
  const body = text.replace(/\r\n?/g, "\n").trim();
  return body.startsWith("[LEAD]") ? body : `[LEAD] ${body}`;
};

export const sendToLane = async (deps: FlowDeps, lane: Lane, text: string): Promise<LaneSendResult> => {
  const messages = openLaneMessages(deps.config);
  const ops = deps.operations ?? openOperations(deps.config);
  try {
    const now = deps.clock.now();
    const id = laneSendId(lane.key, now);
    if ((await deps.registry.read(lane.key) ?? lane).ownerTakeover) {
      return { ok: false, line: `LANE_SEND_REFUSED ${lane.key} ${id}: the owner took over this lane in the web terminal; nothing was typed; send again after the owner releases it (dori status shows takeover)` };
    }
    const queued = queueSteering(messages, now, lane, { id, subject: id, text: laneSendText(text), refuseWhileAsking: true });
    const sent = await deliverLaneMessage(deps, ops, messages, lane, queued);
    if (sent.state === "acked" || (sent.state === "delivered" && !sent.unconfirmed)) {
      return { ok: true, line: `LANE_SEND_DELIVERED ${lane.key} ${id}: the lane confirms with dori report ack ${id}` };
    }
    if (sent.state === "delivered") {
      return { ok: true, line: `LANE_SEND_UNCONFIRMED ${lane.key} ${id}: typed, but the pane did not confirm it took the text; read the pane or wait for dori report ack ${id}` };
    }
    const why = sent.blocked ?? `not delivered (${sent.state})`;
    if (sent.state === "queued") updateLaneMessage(messages, sent, { state: "superseded", blocked: `lane send not delivered: ${why}` }, deps.clock.now());
    const kind = why.includes("RUNNER_LANE_ASKING") ? "LANE_SEND_REFUSED" : "LANE_SEND_FAILED";
    return { ok: false, line: `${kind} ${lane.key} ${id}: ${why}; nothing was typed` };
  } finally {
    if (!deps.operations) ops.close();
    messages.close();
  }
};
