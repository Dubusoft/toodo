import { expect, test } from "bun:test";

import type { ToodoTask } from "../src/autopilot.ts";
import { WORK_MAX_BYTES, workLines } from "../src/work-history.ts";

const NOW = 1_800_000_000_000;
const S = NOW / 1000;

const task = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: 1, title: `Task ${id}`, description: "", status: "planned", resolution: null, dependsOn: [], refs: [], criteria: [],
  wait: null, autopilot: false, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});
type Filter = { readonly statuses: readonly ToodoTask["status"][]; readonly completedSince?: number };
const reader = (tasks: readonly ToodoTask[]) => ({
  tasksWhere: async ({ statuses, completedSince }: Filter) =>
    tasks.filter((t) => statuses.includes(t.status) && (completedSince === undefined || (t.completedAt ?? 0) >= completedSince)),
});

test("open tasks come with their blocker and decisions in force, then finished ones with their conclusion", async () => {
  const lines = await workLines(reader([
    task(1),
    task(2, { status: "in_progress", notes: [
      { kind: "decision", body: "Use polling", closed: true }, { kind: "decision", body: "Use events:\nfewer calls" },
      { kind: "decision", body: "Reworded completion criteria: x" }, { kind: "blocker", body: "Waits for a key" },
    ] }),
    task(3, { pausedAt: S - 60, notes: [{ kind: "progress", body: "Paused: needs the key" }, { kind: "decision", body: "Held until #2 lands" }] }),
    task(4, { status: "done", resolution: "not_adopted", completedAt: S - 7200, completionNote: "Task 4: closed.\nThe cache already does it.",
      notes: [{ kind: "decision", body: "Keep the cache", byOwner: true }, { kind: "decision", body: "Name it x" }] }),
    task(5, { status: "done", resolution: "completed", completedAt: S - 3600 }),
    task(6, { status: "done", resolution: "completed", completedAt: S - 30 * 86_400, completionNote: "Old" }),
  ]), NOW);
  expect(lines.slice(1)).toEqual([
    "WORK #2 (in_progress, workspace 1) Task 2", "  | blocker: Waits for a key", "  | decision: Use events: fewer calls",
    "WORK #3 (paused, workspace 1) Task 3", "  | paused: needs the key", "  | decision: Held until #2 lands",
    "WORK #5 (done, workspace 1) Task 5", "  | conclusion: none recorded",
    "WORK #4 (done, not adopted, workspace 1) Task 4", "  | conclusion: The cache already does it.", "  | decision: Keep the cache",
  ]);
});

test("the record stays within its bytes and says how many tasks it left out; none without tasks", async () => {
  const many = Array.from({ length: 80 }, (_, i) => task(i + 1, { status: "in_progress", notes: [{ kind: "decision", body: "결".repeat(500) }] }));
  const lines = await workLines(reader(many), NOW);
  expect(Buffer.byteLength(`${lines.join("\n")}\n`)).toBeLessThanOrEqual(WORK_MAX_BYTES);
  const shown = lines.filter((l) => l.startsWith("WORK #")).length;
  expect(lines.at(-1)).toStartWith(`WORK ${80 - shown} more not shown`);
  expect(await workLines(reader([task(1)]), NOW)).toEqual([]);
});
