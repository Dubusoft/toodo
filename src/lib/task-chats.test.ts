import { describe, expect, it } from "vitest";
import type { ChatThread, Task, TaskStatus } from "@/lib/bindings";
import type { SupervisorLane } from "@/lib/supervisor-status";
import { laneOf, laneOfThread } from "@/lib/task-chats";

function lane(key: string, task: number | null, status?: SupervisorLane["status"]): SupervisorLane {
  return { key, task, status } as unknown as SupervisorLane;
}

function thread(taskId: number | null): Pick<ChatThread, "taskId"> {
  return { taskId };
}

function task(id: number, status: TaskStatus, refs: string[] = []): Task {
  return { id, title: `Task ${id}`, status, refs, timeline: [], notes: [] } as unknown as Task;
}

describe("laneOfThread", () => {
  const open = [lane("a", 1, "paused"), lane("b", 1, "working"), lane("c", 2), lane("d", null)];

  it("prefers the working open lane of the thread's task", () => {
    expect(laneOfThread(thread(1), open)?.key).toBe("b");
    expect(laneOfThread(thread(2), open)?.key).toBe("c");
  });

  it("falls back to the first open lane when none works", () => {
    expect(laneOfThread(thread(1), [lane("a", 1, "paused")])?.key).toBe("a");
  });

  it("finds nothing for a task-less thread or a task without an open lane", () => {
    expect(laneOfThread(thread(null), open)).toBeUndefined();
    expect(laneOfThread(thread(3), open)).toBeUndefined();
  });
});

describe("laneOf", () => {
  it("reads the lane key of a lane ref", () => {
    expect(laneOf(task(1, "in_progress", ["pr:3", "lane:ap-1730-1"]))).toBe("ap-1730-1");
    expect(laneOf(task(1, "in_progress", ["lane:"]))).toBeNull();
    expect(laneOf(task(1, "in_progress", ["plane:x"]))).toBeNull();
  });
});
