import { expect, test } from "bun:test";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pidAlive, releaseOwnSlots, trySlot } from "../src/heavy-slot.ts";
import { fakeClock } from "./fakes.ts";

test("pidAlive considers the current process alive", () => {
  expect(pidAlive(process.pid)).toBe(true);
});

test("releaseOwnSlots frees what a replaced Worker of this process left taken, and no other process's slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heavy-slot-"));
  try {
    const deps = { dir, slots: 2, maxLoad: 10, clock: fakeClock(1_000), load: async () => 0, alive: () => true, pid: 1 };
    const other = await trySlot({ ...deps, pid: 11 }, "lane");
    const own = await trySlot(deps, "schedule:nightly");
    expect(await trySlot(deps, "schedule:nightly")).toBeNull();
    releaseOwnSlots(deps);
    expect(await trySlot(deps, "schedule:nightly")).toBe(own);
    expect(other).not.toBe(own);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pidAlive considers an impossible pid dead", () => {
  expect(pidAlive(2_147_483_647)).toBe(false);
});
