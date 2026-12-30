import { afterEach, expect, test } from "bun:test";
import type { LaneCommandRun } from "../../../../../src/lib/lane-conversation.ts";
import { ATTEMPT_IN_FLIGHT_MS, deliverLaneMessages, queueSteering } from "../src/ci-follow.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { openLaneMessages } from "../src/lane-messages.ts";
import type { SendOptions } from "../src/lane-ops.ts";
import { closedLaneText, sendToLane } from "../src/lane-send.ts";
import { openOperations } from "../src/operations.ts";
import type { Lane } from "../src/registry.ts";
import { sendMessageId } from "../src/runner/omo-send.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

// The owner's text from the app's Conversation tab, sent again under its client id after a refusal or a restart.

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const lane: Lane = {
  key: "demo-lane", title: "demo", thread: "toodo:thread/9", pane: "hc:t1", brief: "/b.md", done: "x", cwd: "/repo",
  openedAt: new Date(T0).toISOString(),
};
const ID = "lane-send-demo-lane-text-1";
const STORED = { id: ID, subject: ID, text: "owner text", refuseWhileAsking: true, confirm: false } as const;

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

/**
 * The lane's runner, which outlives a supervisor: it runs a cmdId once and answers a repeated one as it did first.
 * `refuse` types nothing; `lost` loses the command and `cut` its result, and in both the supervisor dies waiting.
 */
type Link = "take" | "unconfirmed" | "refuse" | "lost" | "cut" | "timeout";

const setup = async () => {
  const s = withState();
  cleanups.push(s.done);
  const world = newWorld();
  world.panes = [{ pane_id: "hc:t1", workspace_id: "w", agent: "omo", agent_status: "idle" }];
  const clock = fakeClock(T0);
  const base = depsFor(world, clock, s.dir, {});
  await base.registry.update(lane.key, () => lane);
  const control: { link: Link } = { link: "take" };
  const typed: string[] = [];
  const events: string[] = [];
  const answered = new Map<string, "delivered" | "unconfirmed">();
  let reached = (): void => {};
  const send = async (
    _lane: unknown, text: string, opts: SendOptions = {},
  ): Promise<"delivered" | "unconfirmed" | "failed"> => {
    const cmdId = opts.cmdId ?? "";
    if (control.link === "timeout") { opts.onPending?.(); return "unconfirmed"; }
    if (control.link === "refuse") { opts.onFailed?.("the input line is busy"); return "failed"; }
    if (control.link !== "lost" && !answered.has(cmdId)) {
      typed.push(text);
      answered.set(cmdId, control.link === "unconfirmed" ? "unconfirmed" : "delivered");
    }
    if (control.link === "lost" || control.link === "cut") { reached(); return new Promise(() => {}); }
    return answered.get(cmdId) ?? "failed";
  };
  /** One supervisor process over the same state dir. */
  const boot = () => {
    const ops = openOperations(base.config);
    const messages = openLaneMessages(base.config);
    cleanups.push(() => { ops.close(); messages.close(); });
    const deps: FlowDeps = { ...base, operations: ops, ops: { ...base.ops, send } };
    return {
      deps, messages,
      send: (text = "owner text") => sendToLane(deps, lane, text, "owner", "text-1"),
      pass: () => deliverLaneMessages(deps, ops, messages, (_id, line) => { events.push(line); }),
    };
  };
  /** Sends the text through `p` and returns once the command is under way and `p` died waiting for it. */
  const dieSending = async (p: ReturnType<typeof boot>, link: "lost" | "cut"): Promise<void> => {
    control.link = link;
    const underWay = new Promise<void>((resolve) => { reached = resolve; });
    void p.send();
    await underWay;
    control.link = "take";
  };
  return { clock, control, typed, events, boot, dieSending };
};

test("a timed out owner text stays queued until a background pass confirms it without an app retry", async () => {
  const t = await setup();
  const p = t.boot();
  t.control.link = "timeout";
  expect(await p.send()).toMatchObject({ ok: true, delivery: "unconfirmed" });
  expect(p.messages.get(ID)?.state).toBe("queued");
  t.control.link = "take";
  t.clock.at += ATTEMPT_IN_FLIGHT_MS;
  await p.pass();
  expect(p.messages.get(ID)).toMatchObject({ state: "acked", ackedAt: t.clock.at });
  t.clock.at += 30 * 60_000;
  await p.pass();
  expect(t.events).toEqual([]);
  expect(t.typed).toEqual(["owner text"]);
});

test("a text the lane took is not typed again when it is sent again under its client id", async () => {
  const t = await setup();
  const p = t.boot();
  expect(await p.send()).toMatchObject({ ok: true, delivery: "delivered" });
  t.clock.at += 60_000;
  expect(await t.boot().send()).toMatchObject({ ok: true, delivery: "delivered" });
  expect(t.typed).toEqual(["owner text"]);
  expect(p.messages.list().map((m) => [m.id, m.state])).toEqual([[ID, "acked"]]);
});

test("a text shaped like a command may run as one, and what became of it is answered again to a repeated send", async () => {
  const t = await setup();
  const { deps } = t.boot();
  const asked: (true | undefined)[] = [];
  const send = async (_lane: unknown, _text: string, opts: SendOptions = {}) => {
    asked.push(opts.command);
    if (opts.command) opts.onCommand?.({ outcome: "ran", output: "No goal is set." });
    return "delivered" as const;
  };
  const owner = (text: string, id: string) => sendToLane({ ...deps, ops: { ...deps.ops, send } }, lane, text, "owner", id);
  const command = { outcome: "ran", output: "No goal is set." } as const;
  expect(await owner("/goal", "text-2")).toMatchObject({ ok: true, delivery: "delivered", command });
  expect(await owner("/goal", "text-2")).toMatchObject({ ok: true, delivery: "delivered", command });
  expect(await owner("/repo/src/a.ts is broken", "text-3")).not.toHaveProperty("command");
  expect(asked).toEqual([true, undefined]);
});

test("a command that still runs is asked about when its text is sent again, never run again", async () => {
  const t = await setup();
  const { deps } = t.boot();
  const runs: LaneCommandRun[] = [{ outcome: "running" }, { outcome: "ran", output: "Compacted." }];
  const sent: string[] = [];
  const asked: string[] = [];
  const ops = {
    ...deps.ops,
    send: async (_lane: unknown, _text: string, opts: SendOptions = {}) => {
      sent.push(opts.cmdId ?? "");
      opts.onCommand?.({ outcome: "running" });
      return "delivered" as const;
    },
    commandRun: async (_lane: unknown, messageId: string) => { asked.push(messageId); return runs[asked.length - 1]!; },
  };
  const owner = () => sendToLane({ ...deps, ops }, lane, "/compact", "owner", "text-4");
  expect(await owner()).toMatchObject({ ok: true, command: { outcome: "running" } });
  expect(closedLaneText(deps, lane.key, "text-4")).toMatchObject({ command: { outcome: "ran" } });
  expect(await owner()).toMatchObject({ ok: true, command: { outcome: "running" } });
  for (let i = 0; i < 2; i += 1) expect(await owner()).toMatchObject({ ok: true, command: { outcome: "ran", output: "Compacted." } });
  expect(sent).toHaveLength(1);
  expect(asked).toEqual([sendMessageId(sent[0]!), sendMessageId(sent[0]!)]);
});

test("a text whose pane did not confirm it is answered unconfirmed again, never as delivered", async () => {
  const t = await setup();
  t.control.link = "unconfirmed";
  const p = t.boot();
  expect(await p.send()).toMatchObject({ ok: true, delivery: "unconfirmed" });
  expect(await p.send()).toMatchObject({ ok: true, delivery: "unconfirmed" });
  expect(t.typed).toHaveLength(1);
});

test("a refused text is queued again under its client id and typed once", async () => {
  const t = await setup();
  t.control.link = "refuse";
  const p = t.boot();
  expect((await p.send()).ok).toBe(false);
  expect(p.messages.get(ID)?.state).toBe("superseded");
  t.control.link = "take";
  await p.pass();
  expect(t.typed).toEqual([]);
  expect(await p.send()).toMatchObject({ ok: true, delivery: "delivered" });
  expect(t.typed).toEqual(["owner text"]);
  expect(p.messages.list()).toHaveLength(1);
});

test("a text stored but not attempted before a restart is typed once, by the retry or by the next pass", async () => {
  for (const first of ["retry", "pass"] as const) {
    const t = await setup();
    queueSteering(t.boot().messages, T0, lane, STORED);
    const p = t.boot();
    if (first === "pass") await p.pass();
    expect(await p.send()).toMatchObject({ ok: true, delivery: "delivered" });
    await p.pass();
    expect(t.typed).toEqual(["owner text"]);
    expect(p.messages.get(ID)?.state).toBe("acked");
  }
});

for (const link of ["lost", "cut"] as const)
  test(`a retry right after a restart lets the interrupted send finish, typed once in all (${link})`, async () => {
    const t = await setup();
    await t.dieSending(t.boot(), link);
    const p = t.boot();
    // The attempt may still run elsewhere: it is neither repeated yet nor given up on.
    expect(await p.send()).toMatchObject({ ok: true, delivery: "unconfirmed" });
    expect(p.messages.get(ID)?.state).toBe("queued");
    t.clock.at += ATTEMPT_IN_FLIGHT_MS;
    expect(await p.send()).toMatchObject({ ok: true, delivery: "delivered" });
    await p.pass();
    expect(t.typed).toEqual(["owner text"]);
    expect(p.messages.list().map((m) => m.state)).toEqual(["acked"]);
    expect(t.events).toEqual([]);
  });

test("an interrupted send nobody can settle is closed as unconfirmed, not reported as never typed", async () => {
  const t = await setup();
  await t.dieSending(t.boot(), "cut");
  const p = t.boot();
  t.clock.at += 30 * 24 * 60 * 60_000;
  expect(await p.send()).toMatchObject({ ok: true, delivery: "unconfirmed" });
  expect(p.messages.get(ID)).toMatchObject({ state: "acked", unconfirmed: true });
  expect(t.typed).toHaveLength(1);
});

test("a stored text retried during an owner takeover is refused and not typed after the release", async () => {
  const t = await setup();
  const p = t.boot();
  queueSteering(p.messages, T0, lane, STORED);
  await p.deps.registry.patch(lane.key, { ownerTakeover: { since: new Date(T0).toISOString(), lease: "lease-1" } });
  expect(await p.send()).toMatchObject({ ok: false, refusal: "takeover" });
  await p.deps.registry.patch(lane.key, { ownerTakeover: undefined });
  await p.pass();
  expect(t.typed).toEqual([]);
  expect(await p.send()).toMatchObject({ ok: true, delivery: "delivered" });
});
