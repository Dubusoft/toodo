import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DEFAULT_AUTOPILOT, laneAttempt, laneOutcomeEventId, toodoMarkOf, type ToodoTask } from "../src/autopilot.ts";
import { autopilotMain, type AutopilotDeps } from "../src/autopilot-cli.ts";
import { claimDone, closeLane, watchTick } from "../src/done-flow.ts";
import { laneNotAdoptedFile, laneReportFile } from "../src/lane-files.ts";
import { openOperations } from "../src/operations.ts";
import { statusOf, type Lane } from "../src/registry.ts";
import { taskBlocker, taskFinisher } from "../src/task-finish.ts";
import { ToodoWriter } from "../src/toodo-client.ts";
import { depsFor, fakeClock, newWorld, withSqliteStore, withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00Z");
const SETTLE = T0 + 6 * 60_000;
const TASK = 2098;
const FIRST = "ap-2098-1";
const NEXT = "ap-2098-2";
const PR = "https://github.com/acme/app/pull/1";
const INTERRUPTED = "injected close interruption";

const taskFixture = (tokenFile: string) => {
  const record = {
    id: TASK, workspaceId: 7, title: "restart after cancellation", description: "", dependsOn: [],
    autopilot: true, dueDate: null, wait: null, pausedAt: null as number | null, waitSetAt: null,
    status: "planned" as ToodoTask["status"], resolution: null as ToodoTask["resolution"],
    refs: ["owner:toodo:7"], notes: [] as { kind: string; body: string }[],
    criteria: [{ id: 1, text: "work verified", kind: "manual" as const, state: "pending", evidence: null as string | null }],
  };
  const calls: string[] = [];
  const writer = new ToodoWriter({ url: "http://toodo.test", tokenFile }, { fetch: async (url, init) => {
    expect(url).toBe("http://toodo.test/mcp");
    const { id, params: { name, arguments: args } } = JSON.parse(String(init.body));
    calls.push(name);
    if (name === "start_task") {
      expect(record.status).toBe("planned");
      record.status = "in_progress";
      record.refs.push(...args.refs);
    } else if (name === "report_blocker") {
      record.notes.push({ kind: "blocker", body: args.note });
    } else if (name === "check_criterion") {
      record.criteria[0]!.state = "met";
      record.criteria[0]!.evidence = args.evidence;
    } else if (name === "complete_task" || name === "conclude_task") {
      expect(record.status).toBe("in_progress");
      if (name === "complete_task") {
        expect(record.criteria[0]!.state).toBe("met");
        record.refs.push(...args.refs);
      } else {
        expect(args.note).toContain("# Not adopted");
      }
      record.status = "done";
      record.resolution = name === "complete_task" ? "completed" : "not_adopted";
    } else {
      expect(name).toBe("get_task");
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(record) }] } });
  } });
  return { record, calls, writer };
};

test("a pause during the last criterion check prevents the merge from completing the task", async () => {
  const root = withState();
  try {
    const tokenFile = join(root.dir, "mcp-token");
    writeFileSync(tokenFile, "local-test-token\n");
    const { record, calls, writer } = taskFixture(tokenFile);
    record.status = "in_progress";
    const check = writer.checkCriterion.bind(writer);
    writer.checkCriterion = async (...args) => {
      const checked = await check(...args);
      record.status = "planned";
      return checked;
    };
    const finish = taskFinisher({ writer, append: async () => ({ appended: false, why: "no report message" }) });
    const lane: Lane = { key: NEXT, task: TASK, title: NEXT, openedAt: new Date(T0).toISOString(), thread: "none", brief: "/brief.md", done: "merged acme/app#1" };
    const result = await finish(lane, TASK, { merges: [{ repo: "acme/app", number: 1, url: PR, sha: "abc123", base: "dev" }] });
    expect(calls).toContain("check_criterion");
    expect(calls).not.toContain("complete_task");
    expect(result.tag).toBe("failed");
    expect(result.lines[0]).toContain("task was moved back to planned after the claim");
  } finally { root.done(); }
});

type Kind = "merged" | "report" | "not-adopted";
type Interruption = "none" | "before registry close" | "after registry close";

const checkClose = async (kind: Kind, interruption: Interruption) => {
  const root = withState();
  const state = withState(root.dir); // The installed report lives beside state/, inside this private root.
  withSqliteStore(state.dir);
  const store = openOperations({ stateDir: state.dir });
  try {
    const world = newWorld();
    const at = (time: number) => depsFor(world, fakeClock(time), state.dir);
    const initial = at(T0);
    const tokenFile = join(state.dir, "mcp-token");
    writeFileSync(tokenFile, "local-test-token\n");
    const { record, calls, writer } = taskFixture(tokenFile);
    const finishTask = taskFinisher({ writer, append: async () => ({ appended: false, why: "no report message" }) });
    const blockTask = taskBlocker(writer);
    const out: string[] = [];
    const err: string[] = [];
    let now = T0 - 2000;
    const ap: AutopilotDeps = {
      config: { ...DEFAULT_AUTOPILOT, executor: false },
      store, pauseFile: join(state.dir, "autopilot-pause.json"),
      toodo: () => ({ tasksByIds: async () => [record], flaggedTasks: async () => [record], ownerRefFailures: async () => new Map() }),
      openLanes: async () => new Set((await initial.registry.open()).map((lane) => lane.key)),
      laneTasks: async () => new Map(),
      blockingDecisionTasks: () => new Set<number>(),
      quota: async () => ({ readable: true, accounts: [{ name: "test", maxUsedPct: 0 }] }),
      hosts: async () => ({ defaultMachine: "local", machines: new Map([["local", { ok: true }]]), targets: new Map() }),
      lock: async () => () => {},
      now: () => now, out: (line) => out.push(line), err: (line) => err.push(line),
    };
    const cli = async (...args: string[]) => expect({ code: await autopilotMain(args, ap), err }).toEqual({ code: 0, err: [] });
    const launch = async (key: string, done: string): Promise<Lane> => {
      await cli("launch", String(TASK));
      expect(out.at(-1)).toContain(`lane=${key}`);
      await writer.startTask(TASK, { refs: [`lane:${key}`] });
      const lane: Lane = { key, done, task: TASK, thread: "none", runner: "local", title: key, brief: "/brief.md", openedAt: new Date(now).toISOString() };
      await initial.registry.write(lane);
      await cli("launch", String(TASK), "--launched", key);
      return lane;
    };

    const first = await launch(FIRST, "merged acme/app#1");
    const cancelled = await closeLane({ ...initial, blockTask }, first, "cancelled", { cancelled: { reason: "owner requested a fresh run" } });
    expect(cancelled.closed).toBe(true);
    expect(cancelled.lines.join("\n")).toContain("toodo=blocked: blocker recorded on toodo task #2098");
    expect(record.status).toBe("in_progress");
    expect(laneAttempt(store, FIRST)?.state).toBe("failed");
    expect(toodoMarkOf(laneAttempt(store, FIRST)!)).toBe("blocked");

    // Cancellation and rearm don't pause the task. Model the owner's explicit Toodo pause before relaunch.
    const pause = () => { record.status = "planned"; record.pausedAt = T0 / 1000; };
    pause();
    now = T0 - 1000;
    await cli("rearm", String(TASK));
    expect(out.slice(-2)).toEqual(["AUTOPILOT_REARMED #2098 through=1 next=ap-2098-2", "AUTOPILOT_REARM_CANDIDATE #2098 LAUNCH: attempt 2 launches on the next autopilot pass"]);
    const second = await launch(NEXT, kind === "merged" ? "merged acme/app#1" : "pr acme/app autopilot/2098");
    expect(record.refs).toEqual(["owner:toodo:7", `lane:${FIRST}`, `lane:${NEXT}`]);
    expect(record.notes.map((n) => n.kind)).toEqual(["blocker"]);
    expect(toodoMarkOf(laneAttempt(store, NEXT)!)).toBeUndefined();

    const options = { finishTask, blockTask };
    if (kind !== "merged") {
      world.prList = [];
      const file = (kind === "report" ? laneReportFile : laneNotAdoptedFile)(state.dir, NEXT);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, kind === "report" ? "# Report\n- Work verified: the replayed close read the task back.\n" : "# Not adopted\nNo change is appropriate.\n");
    }
    await claimDone({ ...initial, ...options }, second, kind === "merged" ? `merged ${PR}` : "investigation complete");
    if (kind === "merged") {
      await initial.registry.patch(NEXT, (current) => current.claim ? { claim: { ...current.claim, pulls: [{ repo: "acme/app", number: 1, sha: "a".repeat(40) }] } } : undefined);
    }
    // A merged claim is announced first and settles after its objection window; a no-PR claim confirmed on its
    // report.md or not-adopted.md settles on the pass that announces it, so the settle tick announces it too.
    if (kind === "merged") expect((await watchTick({ ...initial, ...options })).some((line) => line.startsWith("LANE_DONE_CLAIMED "))).toBe(true);
    const settling = at(SETTLE);
    if (interruption !== "none") {
      let interruptedAfterClose = false;
      if (interruption === "before registry close") {
        const update = settling.registry.update.bind(settling.registry);
        settling.registry.update = (key, mutate) => update(key, async (current) => {
          const next = await mutate(current);
          if (key === NEXT && next?.closedAt !== undefined) throw new Error(INTERRUPTED);
          return next;
        });
      } else {
        const read = settling.registry.read.bind(settling.registry);
        settling.registry.read = async (key) => {
          const lane = await read(key);
          if (!interruptedAfterClose && key === NEXT && lane?.closedAt) {
            interruptedAfterClose = true;
            throw new Error(INTERRUPTED);
          }
          return lane;
        };
      }
      const interrupted = await watchTick({ ...settling, ...options });
      expect(interrupted.join("\n")).toContain(INTERRUPTED);
      expect(statusOf((await initial.registry.read(NEXT))!)).toBe(interruption === "before registry close" ? "verified-done" : "closed");
      expect(store.get(`${NEXT}/close/${NEXT}`)?.state).toBe("planned");
      if (interruption === "after registry close") {
        expect(JSON.parse(laneAttempt(store, NEXT)!.data!)).toMatchObject({ outcome: "done" });
      }
      expect(record.status).toBe("in_progress");
    }

    const since = calls.length;
    const replayAt = { ...at(SETTLE + 1), ...options };
    const outcomeIds: (string | undefined)[] = [];
    const lines = await watchTick(replayAt, async (line, id) => {
      if (line.startsWith("AUTOPILOT_LANE_DONE")) {
        outcomeIds.push(id);
        // Simulate losing the outcome handoff after Toodo was written and read back.
        if (interruption === "after registry close") throw new Error(INTERRUPTED);
      }
    }, false);
    expect((await initial.registry.read(NEXT))?.closedAt).toBeDefined();
    expect(JSON.parse(laneAttempt(store, NEXT)!.data!)).toMatchObject({ laneKey: NEXT, outcome: "done" });
    expect(toodoMarkOf(laneAttempt(store, FIRST)!)).toBe("blocked");
    const observed = {
      status: record.status,
      resolution: record.resolution,
      toolCalled: calls.slice(since).includes(kind === "not-adopted" ? "conclude_task" : "complete_task"),
      finishEvent: lines.some((line) => line.startsWith(`TOODO_TASK_${kind === "not-adopted" ? "NOT_ADOPTED" : "COMPLETED"} ${NEXT} #${TASK}`)),
      attemptMark: toodoMarkOf(laneAttempt(store, NEXT)!),
    };
    const notAdopted = kind === "not-adopted";
    expect(observed).toEqual({
      status: "done",
      resolution: notAdopted ? "not_adopted" : "completed",
      toolCalled: true,
      finishEvent: true,
      attemptMark: notAdopted ? "not-adopted" : "done",
    });
    expect(outcomeIds).toEqual([laneOutcomeEventId(NEXT)]);
    const outcome = `AUTOPILOT_LANE_DONE #2098 lane=ap-2098-2 attempt=2 toodo=${notAdopted ? "not-adopted: toodo task #2098 concluded not adopted" : "done: toodo task #2098 completed"} and read back by the supervisor`;
    if (interruption === "after registry close") {
      expect(lines.join("\n")).toContain(INTERRUPTED);
      expect(store.get(`${NEXT}/close/${NEXT}`)?.state).toBe("planned");
      const afterFinish = calls.length;
      outcomeIds.length = 0;
      expect(await watchTick({ ...at(SETTLE + 2), ...options }, async (line, id) => {
        if (line.startsWith("AUTOPILOT_LANE_DONE")) outcomeIds.push(id);
      }, false)).toContain(outcome);
      expect(outcomeIds).toEqual([laneOutcomeEventId(NEXT)]);
      expect(calls).toHaveLength(afterFinish);
    } else {
      expect(lines).toContain(outcome);
    }
    expect(store.get(`${NEXT}/close/${NEXT}`)?.state).toBe("verified");
  } finally {
    store.close();
    root.done();
  }
};

for (const kind of ["merged", "report", "not-adopted"] as const) {
  test(`rearmed ${kind}: uninterrupted claim close finishes Toodo`, () => checkClose(kind, "none"));
  test(`rearmed ${kind}: resuming a planned claim close finishes Toodo`, () => checkClose(kind, "before registry close"));
}
test("rearmed merged: a closed lane with a settled launch resumes Toodo and retries outcome delivery", () => checkClose("merged", "after registry close"));
