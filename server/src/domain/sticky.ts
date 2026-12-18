// Sticky notes: the owner jots down work to do, optionally for a workspace, and the lead
// turns each into tasks. A note is open while the lead has not finished with it and closed
// once it was registered as tasks or dismissed; closed notes are kept with their result.

import type { ChatThreadId } from "./chat.ts";
import type { TaskId, WorkspaceId } from "./model.ts";

export type StickyNoteId = number & { readonly __brand: "StickyNoteId" };

export function stickyNoteId(id: number): StickyNoteId {
  return id as StickyNoteId;
}

/**
 * Where a note stands:
 * - `posted`: on the board, not handed to the lead yet; the owner edits it in place.
 * - `taken`: handed to the lead. The owner may still remove it, or edit it, which replaces it
 *   with a new posted note so the lead receives the new text as a note of its own.
 * - `asking`: the lead asks the owner about it on the board, where the owner answers; the
 *   answer posts it again for the lead. The owner may still remove or replace it as while
 *   it is taken.
 * - `registered`: closed with the tasks the lead made for it.
 * - `dismissed`: closed without tasks, with a note why.
 */
export type StickyNoteStatus = "posted" | "taken" | "asking" | "registered" | "dismissed";

export const STICKY_NOTE_STATUSES: readonly StickyNoteStatus[] = ["posted", "taken", "asking", "registered", "dismissed"];

export function parseStickyNoteStatus(stored: string): StickyNoteStatus | null {
  return STICKY_NOTE_STATUSES.find((status) => status === stored) ?? null;
}

/** What happens to a note: the owner edits it in place, replaces it with an edited copy,
 * removes it, or answers the lead's question about it; the lead takes it, asks about it, or
 * closes it as registered or dismissed. */
export type StickyNoteChange = "edit" | "replace" | "remove" | "answer" | "take" | "ask" | "register" | "dismiss";

/** The statuses each change applies to, and the status it leads to. */
const CHANGES: Readonly<Record<StickyNoteChange, { readonly from: readonly StickyNoteStatus[]; readonly to: StickyNoteStatus }>> = {
  edit: { from: ["posted"], to: "posted" },
  replace: { from: ["taken", "asking"], to: "dismissed" },
  remove: { from: ["posted", "taken", "asking"], to: "dismissed" },
  answer: { from: ["asking"], to: "posted" },
  take: { from: ["posted"], to: "taken" },
  ask: { from: ["taken"], to: "asking" },
  register: { from: ["taken", "asking"], to: "registered" },
  dismiss: { from: ["taken", "asking"], to: "dismissed" },
};

/** The status `change` leads a note in `status` to, or `null` when it does not apply there. */
export function nextStickyNoteStatus(status: StickyNoteStatus, change: StickyNoteChange): StickyNoteStatus | null {
  const { from, to } = CHANGES[change];
  return from.includes(status) ? to : null;
}

/** A sticky note with the tasks it was registered as. */
export type StickyNote = {
  readonly id: StickyNoteId;
  readonly workspaceId: WorkspaceId | null;
  /** Markdown. */
  readonly body: string;
  readonly status: StickyNoteStatus;
  /** The ID the web app gave it, so posting it again stores it once. */
  readonly clientId: string | null;
  /** The chat thread the lead asked about it in, for a note asked about before questions
   * moved to the board. */
  readonly threadId: ChatThreadId | null;
  /** What the lead asked the owner about it, in Markdown. */
  readonly question: string | null;
  /** The owner's answer to `question`. */
  readonly answer: string | null;
  /** When the owner answered. */
  readonly answeredAt: number | null;
  readonly taskIds: readonly TaskId[];
  /** Unix seconds, as are the other times. */
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Until when a posted note stays on the board instead of being handed to the lead: a
   * while after it is posted, and while the owner edits it. */
  readonly heldUntil: number | null;
  /** When it was handed to the lead, which does not mean the lead read it. */
  readonly takenAt: number | null;
  /** Set once it is registered or dismissed. */
  readonly closedAt: number | null;
  /** Why it was dismissed, or what the lead noted on closing it. */
  readonly closeNote: string | null;
  /** Whether the lead creates its tasks with autopilot on. */
  readonly autopilot: boolean;
};

/** How long a posted note stays on the board before the lead may take it, in seconds, so
 * the owner can still fix or remove it first. */
export const POSTED_HOLD = 30;

/** How long the owner's opening a posted note for editing keeps it from the lead, in
 * seconds; the app holds it again while the edit stays open, and saving or closing the edit
 * lets it go. */
export const EDIT_HOLD = 2 * 60;

/** How long a note may wait on the board before it is overdue, in seconds. */
export const TAKE_WITHIN = 10 * 60;

/** Whether a note waited on the board past `TAKE_WITHIN` without being handed to the lead.
 * Only posted notes are overdue: once the lead has one, the lead's own reminders cover it. */
export function isStickyNoteOverdue(note: StickyNote, now: number): boolean {
  return note.status === "posted" && note.createdAt + TAKE_WITHIN <= now;
}
