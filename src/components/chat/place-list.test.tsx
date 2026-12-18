import { describe, expect, it } from "vitest";
import { pastThreads } from "@/components/chat/place-list";
import { thread } from "@/components/chat/test-fixtures";

describe("pastThreads", () => {
  it("archives open and closed threads, latest active first, but never one awaiting an answer", () => {
    const threads = [
      thread(5, "Open", { lastMessageAt: 10 }),
      thread(6, "Old", { status: "closed", closedAt: 30 }),
      thread(7, "Loose", { lastMessageAt: 20 }),
      thread(8, "Asking", { awaitingAt: 4 }),
    ];
    expect(pastThreads(threads).map((candidate) => candidate.id)).toEqual([6, 7, 5]);
  });
});
