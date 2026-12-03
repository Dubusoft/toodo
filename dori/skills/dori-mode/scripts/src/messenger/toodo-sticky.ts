import { type ToodoMcp, ToodoWriteFailed } from "../toodo-client.ts";
import { ToodoChatError, toodoErrorText } from "./toodo-chat.ts";

/*
 * The owner's sticky notes: work jotted down on the Toodo app's board, optionally for a workspace, for the lead to turn
 * into tasks. The supervisor hands each posted note to the lead as an urgent `STICKY_NOTE` event through toodo-server's
 * MCP sticky note tools (with the `mcp-token`), the same way it hands over the owner's chat messages (toodo-chat.ts).
 * The lead reads it with get_sticky_note, registers it as tasks (marked for autopilot when the note's autopilot is on) or
 * asks about it in a thread, closes it with close_sticky_note and runs `dori resolved toodo-sticky:<id>`.
 */

/** A sticky note as the supervisor journals it; `autopilot` is the value its tasks take (a server that does not send it counts as on). */
export type ToodoStickyNote = { readonly id: number; readonly workspaceId: number | null; readonly autopilot: boolean; readonly body: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

const toNotes = (raw: unknown, tool: string): ToodoStickyNote[] => {
  if (!Array.isArray(raw)) throw new ToodoChatError(`toodo-server ${tool} did not answer a sticky note list`);
  return raw.map((note) => {
    if (!isRecord(note) || !isId(note.id) || typeof note.body !== "string") throw new ToodoChatError(`toodo-server ${tool} returned an unreadable sticky note`);
    if (note.workspaceId !== null && !isId(note.workspaceId)) throw new ToodoChatError(`toodo-server ${tool} returned sticky note ${note.id} with an unreadable workspaceId`);
    if (note.autopilot !== undefined && typeof note.autopilot !== "boolean") throw new ToodoChatError(`toodo-server ${tool} returned sticky note ${note.id} with an unreadable autopilot`);
    return { id: note.id, workspaceId: note.workspaceId, autopilot: note.autopilot ?? true, body: note.body };
  });
};

/** The posted notes not taken yet, oldest first; `take` also marks them taken (the board shows them as delivered). */
export const pendingStickyNotes = async (mcp: Pick<ToodoMcp, "call">, take: boolean): Promise<ToodoStickyNote[]> => {
  const tool = take ? "take_sticky_notes" : "peek_sticky_notes";
  return toNotes(await mcp.call(tool, {}), tool);
};

/** The journal id of a sticky note's STICKY_NOTE event, which `dori resolved` takes. */
export const toodoStickyEventId = (note: number): string => `toodo-sticky:${note}`;

/** The journal event of a sticky note: `STICKY_NOTE #<id> workspace=<id|none> autopilot=on|off owner <text on one line>`. */
export const toodoStickyEvent = (note: ToodoStickyNote): { readonly id: string; readonly line: string } => ({
  id: toodoStickyEventId(note.id),
  line: `STICKY_NOTE #${note.id} workspace=${note.workspaceId ?? "none"} autopilot=${note.autopilot ? "on" : "off"} owner ${note.body.replace(/\s+/g, " ").trim() || "(no text)"}`,
});

/** Event stream events that start a pass: a sticky note change, and a (re)connect or resync after which changes may be unseen. */
export const TOODO_STICKY_WAKE_EVENTS: ReadonlySet<string> = new Set(["sticky-notes-changed", "ready", "resync"]);
/** The events after which a server that lacked the sticky note tools may have them: it restarted, so it was updated. */
const RETRY_EVENTS: ReadonlySet<string> = new Set(["ready", "resync"]);

/** toodo-server's answer to a tool it does not have: one older than its sticky note tools. */
const isUnknownTool = (e: unknown): boolean => e instanceof ToodoWriteFailed && /: tool not found$/.test(e.message);

export type ToodoStickyInboundDeps = {
  readonly mcp: () => Pick<ToodoMcp, "call">;
  /** The source registry's enqueue: durable when it returns, and an id already journaled is dropped. */
  readonly enqueue: (id: string, line: string) => void;
  readonly now: () => number;
  /** Milliseconds between safety passes when no `sticky-notes-changed` event wakes one. */
  readonly pollMs: number;
  readonly log: (line: string) => void;
};

/**
 * The owner's sticky notes into the journal, as supervisorToodoChat does the chat: a pass peeks the posted notes,
 * journals each, and only then takes them, so a crash before the take leaves them posted and the next pass's repeats
 * are dropped by the journal; the take's repeats (and a note posted after the peek) are journaled again at once.
 *
 * A toodo-server without the sticky note tools (older than them) is logged once as `TOODO_STICKY_UNAVAILABLE` and not
 * asked again, by the safety poll or a wake, until its event stream reconnects or resyncs (`ready`, `resync`).
 */
export const supervisorToodoSticky = (deps: ToodoStickyInboundDeps) => {
  let running: Promise<void> | undefined;
  let again = false;
  let lastPass = -Infinity;
  let unavailable = false;
  const journal = (notes: readonly ToodoStickyNote[]): void => {
    for (const note of notes) {
      const event = toodoStickyEvent(note);
      deps.enqueue(event.id, event.line);
    }
  };
  const passes = async (): Promise<void> => {
    while (again) {
      again = false;
      lastPass = deps.now();
      const mcp = deps.mcp();
      const peeked = await pendingStickyNotes(mcp, false);
      if (!peeked.length) continue;
      journal(peeked);
      journal(await pendingStickyNotes(mcp, true));
    }
  };
  const pass = (): Promise<void> => {
    again = true;
    if (unavailable) return Promise.resolve();
    if (running) return running;
    running = passes().catch((e: unknown) => {
      if (!isUnknownTool(e)) throw e;
      unavailable = true;
      again = false;
      deps.log(`TOODO_STICKY_UNAVAILABLE ${toodoErrorText(e)}: toodo-server has no sticky note tools; asking again when its event stream reconnects`);
    }).finally(() => { running = undefined; });
    return running;
  };
  return {
    /** A pass soon, for one of TOODO_STICKY_WAKE_EVENTS; a failure is logged and the safety poll tries again. */
    wake(event: string): void {
      if (RETRY_EVENTS.has(event)) unavailable = false;
      void pass().catch((e: unknown) => { deps.log(`TOODO_STICKY_ERROR ${toodoErrorText(e)}`); });
    },
    /** The safety poll: a pass when none ran for pollMs. A failure reaches the caller. */
    async tick(): Promise<void> {
      if (running) { await running; return; }
      if (!unavailable && deps.now() - lastPass >= deps.pollMs) await pass();
    },
  };
};
