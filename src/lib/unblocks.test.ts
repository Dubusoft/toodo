import { describe, expect, it } from "vitest";
import { compareUnblocks, unblocksOf, type GraphTask, type Unblocks } from "@/lib/unblocks";

function task(id: number, dependsOn: number[] = [], overrides: Partial<GraphTask> = {}): GraphTask {
  return { id, status: "planned", dependsOn, dueDate: null, ...overrides };
}

function ready(id: number, count: number, due: string | null = null): { id: number; unblocks: Unblocks } {
  return { id, unblocks: { count, due, dueTask: due === null ? null : id + 100 } };
}

function order(entries: { id: number; unblocks: Unblocks }[]): number[] {
  return entries.sort(compareUnblocks).map((entry) => entry.id);
}

describe("unblocksOf", () => {
  it("counts every unfinished task waiting on a task, directly or through others, once", () => {
    const unblocks = unblocksOf([task(1), task(2, [1]), task(3, [2]), task(4, [1]), task(5, [2, 4])]);

    expect(unblocks(1)).toEqual({ count: 4, due: null, dueTask: null });
    expect(unblocks(2)).toEqual({ count: 2, due: null, dueTask: null });
    expect(unblocks(5)).toEqual({ count: 0, due: null, dueTask: null });
  });

  it("neither counts done tasks nor walks through them to the tasks waiting on them", () => {
    const unblocks = unblocksOf([
      task(1),
      task(2, [1], { status: "done", dueDate: "2026-12-01" }),
      task(3, [2], { dueDate: "2026-12-10" }),
      task(4, [1]),
    ]);

    expect(unblocks(1)).toEqual({ count: 1, due: null, dueTask: null });
  });

  it("names the nearest due date among the waiting tasks and its task, the lowest ID on a tie", () => {
    // 6 waits on 1 directly and 3 through 2, both due on the 20th: 3 is named, whichever is reached first.
    const unblocks = unblocksOf([
      task(1),
      task(2, [1], { dueDate: "2026-12-31" }),
      task(6, [1], { dueDate: "2026-12-20" }),
      task(3, [2], { dueDate: "2026-12-20" }),
      task(4, [1]),
    ]);

    expect(unblocks(1)).toEqual({ count: 4, due: "2026-12-20", dueTask: 3 });
    expect(unblocks(2)).toEqual({ count: 1, due: "2026-12-20", dueTask: 3 });
  });

  it("stops at a cycle, counting neither the task itself nor any task twice", () => {
    // Stored dependencies never form a cycle, but a walk over one must still end.
    const unblocks = unblocksOf([task(1, [3]), task(2, [1]), task(3, [2]), task(4, [2])]);

    expect(unblocks(1)).toEqual({ count: 3, due: null, dueTask: null });
  });
});

describe("compareUnblocks", () => {
  it("puts tasks freeing the nearest due date first and those freeing none last, however many they free", () => {
    expect(order([ready(1, 9), ready(2, 1, "2026-12-31"), ready(3, 1, "2026-12-20")])).toEqual([3, 2, 1]);
  });

  it("puts the task freeing more tasks first on the same due date or none, then the lower ID", () => {
    expect(
      order([ready(4, 1, "2026-12-20"), ready(2, 3, "2026-12-20"), ready(5, 2), ready(1, 2), ready(3, 0)]),
    ).toEqual([2, 4, 1, 5, 3]);
  });
});
