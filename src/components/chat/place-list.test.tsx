import { describe, expect, it } from "vitest";
import { pastThreads } from "@/components/chat/place-list";
import { type ChatThread, type Task } from "@/lib/bindings";
import { taskChats } from "@/lib/task-chats";
import { task, thread } from "@/components/chat/test-fixtures";

describe("pastThreads", () => {
  const archived = (tasks: Task[], threads: ChatThread[]) =>
    pastThreads(threads, taskChats(tasks, threads, Date.now() / 1000)).map((candidate) => candidate.id);

  it("archives the open thread of a planned, paused, or laneless in-progress task, but not one a lane works on", () => {
    const tasks = [task(7, "planned"), task(8, "planned", ["lane:paused-8"]), task(9, "in_progress"), task(10, "in_progress", ["lane:ap-10"])];
    const threads = [
      thread(5, "#7", { taskId: 7 }),
      thread(6, "#8", { taskId: 8 }),
      thread(7, "#9", { taskId: 9 }),
      thread(8, "#10", { taskId: 10 }),
    ];
    expect(archived(tasks, threads).sort()).toEqual([5, 6, 7]);
  });

  it("archives closed threads, those of done tasks, and those of no task, but never one awaiting an answer", () => {
    const tasks = [task(7, "done"), task(8, "planned")];
    const threads = [
      thread(5, "#7", { taskId: 7 }),
      thread(6, "Old", { status: "closed", closedAt: 3 }),
      thread(7, "Loose"),
      thread(8, "#8", { taskId: 8, awaitingAt: 4 }),
    ];
    expect(archived(tasks, threads).sort()).toEqual([5, 6, 7]);
  });
});
