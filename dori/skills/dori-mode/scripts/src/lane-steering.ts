import { laneCli } from "./launch-footer.ts";
import {
  type LaneMessage, type LaneMessageStore, OPEN_MESSAGE_STATES, queueLaneMessage, updateLaneMessage,
} from "./lane-messages.ts";
import type { Lane } from "./registry.ts";

/**
 * Queue a steering message without loading the supervisor's CI or launch machinery in the runner event reader.
 * Messages with the same subject supersede each other. A known ID is a replay, not a new intent.
 * The owner's own words (`confirm: false`) need no confirmation line.
 */
export const queueSteering = (
  store: LaneMessageStore, now: number, lane: Pick<Lane, "key" | "machine">,
  message: Pick<LaneMessage, "id" | "subject" | "text" | "refuseWhileAsking"> & { readonly confirm?: boolean },
): LaneMessage => {
  const queued = queueLaneMessage(store, now, {
    id: message.id, lane: lane.key, subject: message.subject, whileWorking: true,
    ...(message.refuseWhileAsking ? { refuseWhileAsking: true } : {}),
    text: message.confirm === false ? message.text : `${message.text.replace(/\.$/, "")}. Confirm you got this message: ${laneCli(lane)} report ack ${message.id}`,
  });
  for (const old of store.list({ lane: lane.key, states: OPEN_MESSAGE_STATES })) {
    if (old.subject === message.subject && old.id !== queued.id) updateLaneMessage(store, old, { state: "superseded", blocked: `replaced by ${queued.id}` }, now);
  }
  return queued;
};
