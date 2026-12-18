import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { eventPriority, Supervisor } from "../src/supervise.ts";
import {
  LAUNCH_PROMISE_GRACE_MS, launchPromise, pendingLaunchPromises, recordLaunchPromise, settleLaunchPromises,
} from "../src/launch-promise.ts";
import { ToodoChat } from "../src/messenger/toodo-chat.ts";
import { toodoChatMain } from "../src/toodo-chat-cli.ts";
import { depsFor, fakeClock, newWorld, readJournal, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0).reverse()) done(); });

const T0 = 1_800_000_000_000;

test("promise wording to launch or start a lane is detected in Korean and English", () => {
  for (const text of [
    "확인했습니다. 지금 바로 레인을 띄우겠습니다.",
    "검색 정렬 작업은 제가 띄울게요.",
    "이 작업은 레인으로 띄워 드리겠습니다.",
    "곧 작업을 시작하겠습니다.",
    "내일 오전에 착수하겠습니다.",
    "새 레인을 열겠습니다.",
    "OK, I'll launch the fix lane now.",
    "We will launch it right after this message.",
    "Launching the search lane now.",
    "I'll start a lane for the login bug.",
  ]) expect(launchPromise(text)).toBeString();
  expect(launchPromise("확인했습니다. 지금 바로 레인을 띄우겠습니다.")).toBe("띄우겠");
  expect(launchPromise("OK, I'll launch the fix lane now.")).toBe("I'll launch");
});

test("past, negated, questioned or owner-conditional wording is no promise", () => {
  for (const text of [
    "레인을 띄웠습니다 (#12).",
    "작업을 시작했습니다.",
    "오늘은 레인을 안 띄우겠습니다.",
    "이 작업은 시작하지 않겠습니다.",
    "지금 시작하겠습니까?",
    "승인해 주시면 바로 띄우겠습니다.",
    "I launched the fix lane (#12).",
    "I won't launch anything today.",
    "I will not launch it.",
    "Not launching it now.",
    "If you approve, I'll launch it.",
    "I'll start reading the logs.",
    "바로 진행하겠습니다.",
  ]) expect(launchPromise(text)).toBeUndefined();
});

test("LAUNCH_PROMISE_UNKEPT is urgent", () => {
  expect(eventPriority("LAUNCH_PROMISE_UNKEPT toodo:thread/3 msg=9 \"띄우겠\": ...")).toBe("urgent");
});

/** A supervisor whose warm lead sits in pane hc:t1, with the given status. */
const fixture = (status: string) => {
  const state = withState();
  cleanups.push(state.done);
  const clock = fakeClock(T0);
  const world = newWorld();
  const deps = depsFor(world, clock, state.dir);
  const pane = { pane_id: "hc:t1", workspace_id: "test", agent: "omo", agent_status: status };
  world.panes.push(pane);
  // Keep the push step away from the input: only supervisor observations advance these tests.
  world.screen = "❯ owner draft";
  const session = join(state.dir, "lead.jsonl");
  writeFileSync(session, "{}\n");
  utimesSync(session, T0 / 1000, T0 / 1000);
  const supervisor = new Supervisor({ ...deps, tunables: { ...deps.tunables, cacheTtlMin: 60 }, run: async (argv, opts) => {
    if (argv[0] === "ps" && argv[1] === "-A") return { code: 0, out: `101 10 /usr/bin/omo --session-id ${session}`, err: "" };
    return deps.run(argv, opts);
  } });
  cleanups.push(() => { supervisor.close(); });
  const unkept = () => (readJournal(state.dir).events as { id: string; line: string }[]).filter((e) => e.line.startsWith("LAUNCH_PROMISE_UNKEPT "));
  const promise = () => recordLaunchPromise(state.dir, clock.now(), "toodo:thread/3", "9", "띄우겠");
  return { state, clock, deps, pane, supervisor, unkept, promise };
};

test("a promise left open when the lead's turn ends enqueues one LAUNCH_PROMISE_UNKEPT and drops the receipt", async () => {
  for (const ended of ["idle", "done"]) {
    const f = fixture(ended);
    const path = f.promise();
    f.clock.at += LAUNCH_PROMISE_GRACE_MS;
    await f.supervisor.flush();
    expect(f.unkept()).toHaveLength(1);
    const [event] = f.unkept();
    expect(event?.id).toBe(`launch-promise:${path.split("/").pop()?.replace(/\.json$/, "")}`);
    expect(event?.line).toStartWith("LAUNCH_PROMISE_UNKEPT toodo:thread/3 msg=9 \"띄우겠\": ");
    expect(event?.line).toContain("dori launch");
    expect(event?.line).toContain("dori wait");
    expect(pendingLaunchPromises(f.state.dir)).toEqual([]);
    await f.supervisor.flush();
    expect(f.unkept()).toHaveLength(1);
  }
});

test("a replayed receipt after the event was enqueued dedupes", async () => {
  const f = fixture("idle");
  const path = f.promise();
  const body = readFileSync(path, "utf8");
  f.clock.at += LAUNCH_PROMISE_GRACE_MS;
  await f.supervisor.flush();
  expect(f.unkept()).toHaveLength(1);
  // A crash between the enqueue and the drop leaves the same receipt for the next pass.
  writeFileSync(path, body);
  await f.supervisor.flush();
  expect(f.unkept()).toHaveLength(1);
  expect(existsSync(path)).toBe(false);
});

test("a launch or wait that settled the promise leaves nothing to enqueue", async () => {
  const f = fixture("idle");
  f.promise();
  f.clock.at += 1_000;
  // dori launch / dori wait settle every receipt written up to their own time.
  settleLaunchPromises(f.state.dir, f.clock.now());
  f.clock.at += LAUNCH_PROMISE_GRACE_MS;
  await f.supervisor.flush();
  expect(f.unkept()).toEqual([]);
});

test("a settle keeps a promise written after it", () => {
  const f = fixture("idle");
  f.promise();
  settleLaunchPromises(f.state.dir, f.clock.now() - 1);
  expect(pendingLaunchPromises(f.state.dir)).toHaveLength(1);
});

test("nothing fires while the lead works or before the grace passes", async () => {
  const f = fixture("working");
  f.promise();
  f.clock.at += LAUNCH_PROMISE_GRACE_MS;
  await f.supervisor.flush();
  expect(f.unkept()).toEqual([]);
  expect(pendingLaunchPromises(f.state.dir)).toHaveLength(1);

  const g = fixture("idle");
  g.promise();
  g.clock.at += LAUNCH_PROMISE_GRACE_MS - 1;
  await g.supervisor.flush();
  expect(g.unkept()).toEqual([]);
  expect(pendingLaunchPromises(g.state.dir)).toHaveLength(1);
  // The turn really ended: the next pass after the grace fires.
  f.pane.agent_status = "idle";
  await f.supervisor.flush();
  expect(f.unkept()).toHaveLength(1);
});

const send = async (text: string) => {
  const state = withState();
  cleanups.push(state.done);
  const deps = depsFor(newWorld(), fakeClock(T0), state.dir, {});
  const reply = spyOn(ToodoChat.prototype, "reply").mockImplementation(async (place, body) => ({ place, body, id: 41, author: "agent", attachments: [] }));
  const log = spyOn(console, "log").mockImplementation(() => {});
  cleanups.push(() => { reply.mockRestore(); log.mockRestore(); });
  const code = await toodoChatMain(["send", "--force"], {
    flow: deps,
    opt: (name) => ({ to: "toodo:channel/1", text })[name as "to"],
    need: (name) => { throw Error(`unexpected option ${name}`); },
    die: (message) => { throw Error(message); },
  });
  return { code, receipts: pendingLaunchPromises(state.dir) };
};

test("dori send records a promise receipt only for a posted text that promises a launch", async () => {
  const promised = await send("확인했습니다. 지금 바로 레인을 띄우겠습니다.");
  expect(promised.code).toBe(0);
  expect(promised.receipts).toMatchObject([{ at: T0, place: "toodo:channel/1", message: "41", phrase: "띄우겠" }]);
  expect((await send("레인을 띄웠습니다.")).receipts).toEqual([]);
});
