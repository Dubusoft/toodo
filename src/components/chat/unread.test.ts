import { describe, expect, it } from "vitest";
import { threadsUnread, threadUnread, totalUnread } from "@/components/chat/unread";
import type { ChatChannel, ChatThread, Task } from "@/lib/bindings";

function channel(id: number, unread: number): ChatChannel {
  return { id, name: `channel ${id}`, push: true, createdAt: 1, unread };
}

function thread(id: number, unread: number): ChatThread {
  return {
    id,
    channelId: 1,
    title: `Thread ${id}`,
    taskId: null,
    status: "open",
    createdAt: 1,
    closedAt: null,
    awaitingAt: null,
    awaitingQuestion: null,
    unread,
    lastMessageAt: null,
    lastMessage: null,
    stickyNoteId: null,
  };
}

function task(id: number): Task {
  return { id, title: `Task ${id}`, status: "in_progress", refs: [], dependsOn: [], timeline: [], notes: [] } as unknown as Task;
}

describe("threadUnread", () => {
  it("counts no unread messages for no thread", () => {
    expect(threadUnread(null)).toBe(0);
  });

  it("is the thread's unread messages", () => {
    expect(threadUnread(thread(1, 4))).toBe(4);
  });
});

describe("threadsUnread", () => {
  it("adds up the unread messages and lists only the threads that have some", () => {
    expect(threadsUnread([thread(1, 2), thread(2, 0), thread(3, 5)])).toEqual({
      count: 7,
      places: [{ thread: 1 }, { thread: 3 }],
    });
  });

  it("ignores missing threads", () => {
    expect(threadsUnread([null, thread(4, 1), null])).toEqual({ count: 1, places: [{ thread: 4 }] });
  });

  it("is empty for no threads", () => {
    expect(threadsUnread([])).toEqual({ count: 0, places: [] });
  });
});

describe("totalUnread", () => {
  it("adds every channel's unread messages to those of the waiting and in-progress task threads", () => {
    const tasks = {
      needsAnswer: [{ task: task(1), thread: thread(10, 4) }],
      inProgress: [{ task: task(2), thread: thread(11, 7) }],
    };
    expect(totalUnread([channel(1, 2), channel(2, 3)], tasks)).toBe(16);
  });

  it("counts a task without a thread as none", () => {
    const tasks = { needsAnswer: [], inProgress: [{ task: task(2), thread: null }] };
    expect(totalUnread([channel(1, 2)], tasks)).toBe(2);
  });

  it("ignores task chat groups other than the ones listed", () => {
    const tasks = {
      needsAnswer: [],
      inProgress: [],
      completed: [{ task: task(3), thread: thread(12, 9) }],
    };
    expect(totalUnread([channel(1, 1)], tasks)).toBe(1);
  });

  it("is zero for nothing unread", () => {
    expect(totalUnread([], { needsAnswer: [], inProgress: [] })).toBe(0);
  });
});
