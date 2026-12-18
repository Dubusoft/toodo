import { expect, test } from "bun:test";

import {
  STICKY_NOTE_STATUSES,
  TAKE_WITHIN,
  isStickyNoteOverdue,
  nextStickyNoteStatus,
  parseStickyNoteStatus,
  stickyNoteId,
  type StickyNote,
  type StickyNoteChange,
  type StickyNoteStatus,
} from "./sticky.ts";

const CHANGES: readonly StickyNoteChange[] = ["edit", "replace", "remove", "answer", "take", "ask", "register", "dismiss"];

test("each change applies only to the statuses it leaves from", () => {
  const allowed = Object.fromEntries(CHANGES.map((change) => [
    change,
    Object.fromEntries(STICKY_NOTE_STATUSES.flatMap((status) => {
      const next = nextStickyNoteStatus(status, change);
      return next === null ? [] : [[status, next]];
    })),
  ]));
  expect(allowed).toEqual({
    edit: { posted: "posted" },
    replace: { taken: "dismissed", asking: "dismissed" },
    remove: { posted: "dismissed", taken: "dismissed", asking: "dismissed" },
    answer: { asking: "posted" },
    take: { posted: "taken" },
    ask: { taken: "asking" },
    register: { taken: "registered", asking: "registered" },
    dismiss: { taken: "dismissed", asking: "dismissed" },
  });
});

test("stored statuses parse, and unknown ones do not", () => {
  for (const status of STICKY_NOTE_STATUSES) expect(parseStickyNoteStatus(status)).toBe(status);
  expect(parseStickyNoteStatus("closed")).toBeNull();
});

function note(status: StickyNoteStatus): StickyNote {
  return {
    id: stickyNoteId(1), workspaceId: null, body: "Fix login", status, clientId: null, threadId: null, question: null,
    answer: null, answeredAt: null, taskIds: [],
    createdAt: 1000, updatedAt: 1000, heldUntil: null, takenAt: null, closedAt: null, closeNote: null,
    autopilot: true,
  };
}

test("only a note left posted past the wait is overdue", () => {
  expect(isStickyNoteOverdue(note("posted"), 1000 + TAKE_WITHIN - 1)).toBe(false);
  expect(isStickyNoteOverdue(note("posted"), 1000 + TAKE_WITHIN)).toBe(true);
  for (const status of ["taken", "asking", "registered", "dismissed"] as const) {
    expect(isStickyNoteOverdue(note(status), 1000 + 10 * TAKE_WITHIN)).toBe(false);
  }
});
