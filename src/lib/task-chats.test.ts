import { describe, expect, it } from "vitest";
import type { Task, TaskStatus } from "@/lib/bindings";
import { laneOf } from "@/lib/task-chats";

function task(id: number, status: TaskStatus, refs: string[] = []): Task {
  return { id, title: `Task ${id}`, status, refs, timeline: [], notes: [] } as unknown as Task;
}

describe("laneOf", () => {
  it("reads the lane key of a lane ref", () => {
    expect(laneOf(task(1, "in_progress", ["pr:3", "lane:ap-1730-1"]))).toBe("ap-1730-1");
    expect(laneOf(task(1, "in_progress", ["lane:"]))).toBeNull();
    expect(laneOf(task(1, "in_progress", ["plane:x"]))).toBeNull();
  });
});
