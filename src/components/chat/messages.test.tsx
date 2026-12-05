import { describe, expect, it } from "vitest";
import { receipt } from "@/components/chat/messages";
import { message } from "@/components/chat/test-fixtures";

describe("receipts", () => {
  it("go from sent to read, staying sent once delivered, with a note only while overdue", () => {
    expect(receipt(message(1, "user", "Hi"))).toEqual({ status: "sent", note: null });
    expect(receipt(message(1, "user", "Hi", { deliveredAt: 2 })).status).toBe("sent");
    expect(receipt(message(1, "user", "Hi", { deliveredAt: 2, ackedAt: 3 })).status).toBe("read");
    expect(receipt(message(1, "user", "Hi", { overdue: true })).note).toBe("Waiting for an answer");
    expect(receipt(message(1, "user", "Hi", { deliveredAt: 2, ackedAt: 3, handledAt: 4, handledTaskId: 9 }))).toEqual({
      status: "read",
      note: null,
    });
  });
});
