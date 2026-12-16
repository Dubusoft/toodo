import { expect, test } from "bun:test";

import { closeTaskRefusal } from "../src/close-guard.ts";

const lane = { key: "demo-lane" };

test("an autopilot lane whose task is in progress refuses the close and names the next commands", async () => {
  const text = await closeTaskRefusal(lane, 42, async () => ({ status: "in_progress" }));
  expect(text).toBe(
    "CLOSE_TASK_OPEN demo-lane: autopilot task #42 is in_progress, not concluded; conclude it in Toodo first (complete_task, or conclude_task with a note), then dori close demo-lane again, or give the lane up with dori close demo-lane --cancelled --reason TEXT",
  );
});

test("a concluded task does not block the close", async () => {
  expect(await closeTaskRefusal(lane, 42, async () => ({ status: "done" }))).toBeUndefined();
});

test("a lane without a launch attempt is not checked", async () => {
  let reads = 0;
  expect(await closeTaskRefusal(lane, undefined, async () => { reads++; return { status: "planned" }; })).toBeUndefined();
  expect(reads).toBe(0);
});

test("a task that cannot be read refuses the close", async () => {
  const text = await closeTaskRefusal(lane, 42, async () => { throw new Error("connection refused"); });
  expect(text).toBe(
    "CLOSE_TASK_UNREADABLE demo-lane: task #42 could not be read from Toodo (connection refused); check toodo-server with dori doctor and close again, or dori close demo-lane --cancelled --reason TEXT",
  );
});

test("a task Toodo no longer has does not block the close", async () => {
  expect(await closeTaskRefusal(lane, 42, async () => undefined)).toBeUndefined();
});
