import { describe, expect, it } from "vitest";
import { totalUnread } from "@/components/chat/unread";
import { channel } from "@/components/chat/test-fixtures";

describe("unread messages", () => {
  it("add up over every channel", () => {
    const channels = [channel(1, "general", { unread: 2 }), channel(2, "work", { unread: 3 })];
    expect(totalUnread(channels)).toBe(5);
    expect(totalUnread([])).toBe(0);
  });
});
