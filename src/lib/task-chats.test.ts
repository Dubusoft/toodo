import { describe, expect, it } from "vitest";
import type { ChatThread, Task, TaskStatus } from "@/lib/bindings";
import { closeStalledAfterSeconds, laneOf, mergeStalledAfterSeconds, taskChats as listTaskChats } from "@/lib/task-chats";

function task(id: number, status: TaskStatus, refs: string[] = [], overrides: Partial<Task> = {}): Task {
  return { id, title: `Task ${id}`, status, refs, timeline: [], notes: [], ...overrides } as unknown as Task;
}

const now = 10_000;
const taskChats = (tasks: Task[], threads: ChatThread[], at = now) => listTaskChats(tasks, threads, at);

const reviewedAt = (lastReviewAt: number | null, reviewAt: number | null = null): Partial<Task> => ({
  milestones: { lastReviewAt, reviewAt } as Task["milestones"],
});

const startedAt = (at: number): Partial<Task> => ({
  timeline: [{ status: "in_progress", at, reopened: false, reason: null }],
});

function thread(id: number, taskId: number | null, overrides: Partial<ChatThread> = {}): ChatThread {
  return {
    id,
    channelId: 1,
    title: `Thread ${id}`,
    taskId,
    status: "open",
    createdAt: 1,
    closedAt: null,
    awaitingAt: null,
    awaitingQuestion: null,
    unread: 0,
    lastMessageAt: null,
    lastMessage: null,
    stickyNoteId: null,
    ...overrides,
  };
}

const ids = (chats: ReturnType<typeof taskChats>) => ({
  needsAnswer: chats.needsAnswer.map((chat) => [chat.task.id, chat.thread?.id ?? null]),
  inProgress: chats.inProgress.map((chat) => [chat.task.id, chat.thread?.id ?? null]),
});

describe("taskChats", () => {
  it("lists tasks waiting for an answer and in-progress tasks with a lane, latest activity first", () => {
    const tasks = [
      task(1, "in_progress", ["lane:a-1"]),
      task(2, "in_progress", ["lane:b-1"]),
      task(3, "in_review"),
      task(4, "in_progress", ["lane:c-1"]),
    ];
    const threads = [
      thread(10, 1, { lastMessageAt: 100 }),
      thread(11, 2, { lastMessageAt: 300 }),
      thread(12, 4, { lastMessageAt: 200, awaitingAt: 150 }),
    ];
    expect(ids(taskChats(tasks, threads))).toEqual({
      needsAnswer: [[4, 12], [3, null]],
      inProgress: [[2, 11], [1, 10]],
    });
  });

  it("ranks a chat without messages by its task's latest status change or note", () => {
    const tasks = [
      task(1, "in_progress", ["lane:a-1"], startedAt(100)),
      task(2, "in_progress", ["lane:b-1"], {
        ...startedAt(50),
        notes: [{ kind: "progress", body: "Halfway", at: 250 }],
      }),
      task(3, "in_progress", ["lane:c-1"], startedAt(400)),
      task(4, "in_progress", ["lane:d-1"], startedAt(500)),
    ];
    const threads = [thread(10, 1, { lastMessageAt: 300 }), thread(13, 4, { lastMessageAt: 200 })];
    expect(ids(taskChats(tasks, threads)).inProgress).toEqual([[3, null], [1, 10], [2, null], [4, 13]]);
  });

  it("leaves out finished tasks, and tasks without a lane or an open thread that need no answer", () => {
    const tasks = [
      task(1, "in_progress"),
      task(2, "planned", ["lane:paused-1"]),
      task(3, "done", ["lane:done-1"]),
      task(4, "planned", ["pr:7"]),
    ];
    const threads = [thread(12, 3, { awaitingAt: 5 })];
    expect(ids(taskChats(tasks, threads))).toEqual({ needsAnswer: [], inProgress: [] });
  });

  it("lists a paused task with an unanswered question", () => {
    const tasks = [task(1, "planned")];
    const threads = [thread(5, 1, { awaitingAt: 5 }), thread(6, null)];
    expect(ids(taskChats(tasks, threads))).toEqual({ needsAnswer: [[1, 5]], inProgress: [] });
  });
});

describe("taskChats open threads of unfinished tasks", () => {
  it("does not list a planned, paused, or laneless in-progress task whose open thread waits for nobody", () => {
    const tasks = [task(1, "planned"), task(2, "planned", ["lane:paused-1"]), task(3, "in_progress")];
    const threads = [thread(5, 1), thread(6, 2), thread(7, 3)];
    expect(ids(taskChats(tasks, threads))).toEqual({ needsAnswer: [], inProgress: [] });
  });

  it("lists a planned task whose open thread waits on an answer as needing an answer only", () => {
    expect(ids(taskChats([task(1, "planned")], [thread(5, 1, { awaitingAt: 5 })]))).toEqual({
      needsAnswer: [[1, 5]],
      inProgress: [],
    });
  });

  it("leaves out a planned task whose thread is closed", () => {
    const closed = thread(5, 1, { status: "closed", closedAt: 9 });
    expect(ids(taskChats([task(1, "planned")], [closed]))).toEqual({ needsAnswer: [], inProgress: [] });
  });

  it("leaves out a planned task without a thread", () => {
    expect(ids(taskChats([task(1, "planned")], [thread(6, null)]))).toEqual({ needsAnswer: [], inProgress: [] });
  });
});

describe("taskChats awaiting the supervisor", () => {
  const prLane = ["lane:a-1", "pr:https://example.test/pr/1"];
  const reportLane = ["lane:a-1"];

  it("lists an in-review lane task with a PR as in progress within the merge threshold, and as needing an answer after it", () => {
    const within = task(1, "in_review", prLane, reviewedAt(now - mergeStalledAfterSeconds));
    const stalled = task(2, "in_review", prLane, reviewedAt(now - mergeStalledAfterSeconds - 1));
    expect(ids(taskChats([within, stalled], []))).toEqual({ needsAnswer: [[2, null]], inProgress: [[1, null]] });
  });

  it("lists an in-review lane task without a PR as in progress within the close threshold, and as needing an answer after it", () => {
    const within = task(1, "in_review", reportLane, reviewedAt(now - closeStalledAfterSeconds));
    const stalled = task(2, "in_review", reportLane, reviewedAt(now - closeStalledAfterSeconds - 1));
    expect(ids(taskChats([within, stalled], []))).toEqual({ needsAnswer: [[2, null]], inProgress: [[1, null]] });
  });

  it("falls back to the first review time when there is no later one", () => {
    const fresh = task(1, "in_review", prLane, reviewedAt(null, now - 60));
    expect(ids(taskChats([fresh], []))).toEqual({ needsAnswer: [], inProgress: [[1, null]] });
  });

  it("lists an in-review task without a lane, an empty PR ref, or any review time as needing an answer", () => {
    const tasks = [
      task(1, "in_review", ["pr:https://example.test/pr/1"], reviewedAt(now)),
      task(2, "in_review", ["lane:a-1", "pr:"], reviewedAt(now - closeStalledAfterSeconds - 1)),
      task(3, "in_review", prLane, reviewedAt(null, null)),
      task(4, "in_review", reportLane, reviewedAt(null, null)),
    ];
    expect(ids(taskChats(tasks, [])).needsAnswer.map(([id]) => id).sort()).toEqual([1, 2, 3, 4]);
    expect(ids(taskChats(tasks, [])).inProgress).toEqual([]);
  });

  it("lists a fresh in-review lane task whose thread waits on an answer as needing an answer", () => {
    const tasks = [task(1, "in_review", prLane, reviewedAt(now))];
    const threads = [thread(5, 1, { awaitingAt: 5 })];
    expect(ids(taskChats(tasks, threads))).toEqual({ needsAnswer: [[1, 5]], inProgress: [] });
  });
});

describe("laneOf", () => {
  it("reads the lane key of a lane ref", () => {
    expect(laneOf(task(1, "in_progress", ["pr:3", "lane:ap-1730-1"]))).toBe("ap-1730-1");
    expect(laneOf(task(1, "in_progress", ["lane:"]))).toBeNull();
    expect(laneOf(task(1, "in_progress", ["plane:x"]))).toBeNull();
  });
});
