import { parseArgs } from "node:util";

import { realClock } from "../run.ts";
import { checklistLine, InboxError, ownerMessages, pausedLaneNotices, pendPlacesShown, take, takeCarriedReminders, takeOutput, unackedOwnerMessages } from "../inbox.ts";
import { BUILT_IN } from "../tunables.ts";
import { type CliCommand, die } from "./context.ts";

/**
 * `dori inbox take [--max-bytes N] [--peek]`: the lead's read path. A take (not a peek) acks the owner chat messages it
 * prints that are not acked yet, as `dori ack` does, with their `ACKED <ref> <id>` lines first; when Toodo refuses the
 * ack, one ACK_FAILED line on stderr names the `dori ack` to run and the take is printed all the same. Above the events
 * it prints the earlier conversation the owner's messages belong to (chat-history.ts); when Toodo cannot be read, one
 * HISTORY_FAILED line on stderr says how to read it.
 */
export const inboxCommand: CliCommand = {
  options: {},
  ownFlags: true,
  run: async ({ config, deps, rest }) => {
    const parsed = parseArgs({ args: rest, allowPositionals: true, options: { "max-bytes": { type: "string" }, peek: { type: "boolean" } } });
    const raw = parsed.values["max-bytes"];
    const maxBytes = raw === undefined ? BUILT_IN.delivery.push.takeMaxBytes : Number(raw);
    if (parsed.positionals.join(" ") !== "take" || !Number.isSafeInteger(maxBytes) || maxBytes < 1) die("usage: dori inbox take [--max-bytes N (positive integer)] [--peek]");
    try {
      const peek = parsed.values.peek === true;
      const result = take(config.stateDir, { maxBytes, peek, now: realClock.now(), session: process.env.PI_SESSION_ID });
      const unacked = peek ? [] : unackedOwnerMessages(config.stateDir, result.events);
      if (unacked.length) {
        const { ackOwnerMessages } = await import("../toodo-chat-cli.ts");
        const { toodoChat, toodoErrorText } = await import("../messenger/toodo-chat.ts");
        try { await ackOwnerMessages(deps, toodoChat(deps.tunables.toodoWriter), unacked); }
        catch (e) {
          const pairs = unacked.map((p) => `${p.ref} ${p.id}`).join(" ");
          console.error(`ACK_FAILED toodo: ${toodoErrorText(e)}; the owner messages below are not acked: run dori ack ${pairs} yourself`);
        }
      }
      let history: string[] = [];
      if (result.token && ownerMessages(result.events).length) {
        const { chatHistoryLines } = await import("../chat-history.ts");
        const { toodoChat, toodoErrorText } = await import("../messenger/toodo-chat.ts");
        try {
          const earlier = await chatHistoryLines(toodoChat(deps.tunables.toodoWriter), config.stateDir, result.events, {
            id: process.env.PI_SESSION_ID, file: process.env.PI_SESSION_FILE,
          });
          history = earlier.lines;
          pendPlacesShown(config.stateDir, result.token, earlier.places);
        } catch (e) {
          console.error(`HISTORY_FAILED toodo: ${toodoErrorText(e)}; before you answer an owner message below that refers to earlier ones, read them with the Toodo MCP tool list_chat {"channel_id" or "thread_id": N, "before": <its message id>}`);
        }
      }
      // What the last cold start carried over, finished lanes still owed to the owner and open decisions are listed every
      // time, before the INBOX_MORE / INBOX_END / INBOX_EMPTY sentinel, which stays the very last line.
      const { takeReminders } = await import("../lane-outcomes.ts");
      const { opensObligation, takeDecisionReminders } = await import("../decision-obligations.ts");
      const lines = takeOutput(result, (line) => opensObligation(line, deps.tunables));
      const sentinel = /^INBOX_(MORE|END|EMPTY)\b/.test(lines.at(-1) ?? "") ? lines.splice(-1) : [];
      const reminders = [...takeCarriedReminders(config.stateDir), ...takeReminders(config.stateDir), ...takeDecisionReminders(config.stateDir)];
      // Owner chat mixed with lane outcomes: one checklist line first, so answering the chat cannot hide the report owed.
      const checklist = checklistLine([...result.events.map((event) => `${event.id}\t${event.line}`), ...reminders]);
      const { takeOwnerDecisionLines } = await import("../owner-decisions.ts");
      const decisionLines = takeOwnerDecisionLines(config.stateDir, realClock.now());
      // Owner chat in a paused lane's thread: say so next to it, so "go on" is answered by resuming the lane.
      const pausedNotices = pausedLaneNotices(result.events, await deps.registry.open());
      for (const line of [...(checklist ? [checklist] : []), ...pausedNotices, ...history, ...lines, ...reminders, ...decisionLines, ...sentinel]) console.log(line);
    } catch (e) {
      if (e instanceof InboxError) die(e.message, 2);
      throw e;
    }
  },
};
