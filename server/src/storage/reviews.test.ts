import { expect, test } from "bun:test";

import {
  deleteReviewSnapshot,
  listReviewSnapshots,
  reviewSnapshot,
  reviewTimeZone,
  setReviewTimeZone,
} from "./reviews.ts";
import { insertReviewSnapshot, openMemoryDatabase, type StoredReviewSnapshot } from "./testing.ts";

function snapshot(title: string): StoredReviewSnapshot {
  return {
    info: {
      title,
      period: "week",
      from: "2026-11-02",
      to: "2026-11-08",
      timeZone: "Asia/Seoul",
      workspaceId: null,
      label: "perf",
      startAt: 100,
      endAt: 200,
      entryCount: 1,
    },
    entries: '[{"id":1}]',
    workspaces: "[]",
    markdown: "# Week review",
    csv: "id\r\n1\r\n",
  };
}

test("the review time zone is set, replaced, and cleared", () => {
  const db = openMemoryDatabase();
  expect(reviewTimeZone(db)).toBeNull();
  setReviewTimeZone(db, "Asia/Seoul");
  setReviewTimeZone(db, "Europe/Berlin");
  expect(reviewTimeZone(db)).toBe("Europe/Berlin");
  setReviewTimeZone(db, null);
  expect(reviewTimeZone(db)).toBeNull();
});

test("saved reviews are listed newest first, read back, and deleted", () => {
  const db = openMemoryDatabase();
  const first = insertReviewSnapshot(db, snapshot("First"), 1000);
  const second = insertReviewSnapshot(db, snapshot("Second"), 2000);

  expect(listReviewSnapshots(db)).toEqual([second, first]);

  const read = reviewSnapshot(db, first.id);
  expect(read?.info).toEqual(first);
  const { id: _id, createdAt: _createdAt, ...described } = first;
  expect({ ...read, info: described }).toEqual(snapshot("First"));

  expect(deleteReviewSnapshot(db, first.id)).toBe(true);
  expect(deleteReviewSnapshot(db, first.id)).toBe(false);
  expect(reviewSnapshot(db, first.id)).toBeNull();
});
