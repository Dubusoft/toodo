import { describe, expect, it } from "vitest";
import { totalUnread } from "@/components/chat/unread";
import { channel, thread } from "@/components/chat/test-fixtures";

describe("unread messages", () => {
  it("add up over every channel and the threads given, closed ones too", () => {
    const channels = [channel(1, "general", { unread: 2 }), channel(2, "work", { unread: 3 })];
    const threads = [thread(5, "Question", { unread: 4 }), thread(6, "Decision", { unread: 7, status: "closed", closedAt: 5 })];
    expect(totalUnread(channels, threads)).toBe(16);
    expect(totalUnread([], [])).toBe(0);
  });
});
