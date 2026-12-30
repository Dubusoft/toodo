import { afterEach, expect, test } from "bun:test";

import { aiAccountSweep } from "../src/ai-account-alerts.ts";
import { openLaneMessages } from "../src/lane-messages.ts";
import type { SignedInAccount } from "../src/provider-login.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, withState } from "./fakes.ts";
import { enrollRunners } from "./runner-guard-world.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const account = (name: string, over: Partial<SignedInAccount> = {}): SignedInAccount =>
  ({ name, displayName: null, email: null, plan: null, state: "ready", environment: false, ...over });

/** The sweep over runner "mac", whose accounts of one provider the test sets; `after` moves the clock, then sweeps. */
const world = () => {
  const s = withState();
  cleanups.push(s.done);
  enrollRunners(s.dir, "mac");
  const clock = fakeClock(T0);
  const w = newWorld();
  const base = depsFor(w, clock, s.dir, { ownerLanguage: "en" });
  const now = { accounts: [] as SignedInAccount[], reads: 0 };
  const deps = { ...base, ops: { ...base.ops, observeMachine: async () => {
    now.reads++;
    return {
      os: "darwin", sampledAt: clock.now(), sample: {}, panes: [], accounts: [{
        id: "claude", name: "Claude", authType: "oauth", configured: true, source: null, envName: null, accounts: now.accounts.length,
        blocked: null, signedIn: now.accounts,
      }],
    } as unknown as Awaited<ReturnType<typeof base.ops.observeMachine>>;
  } } };
  const posts: string[] = [];
  const open = () => aiAccountSweep(deps, { announce: (_id, text) => { posts.push(text); }, admitted: async () => true });
  let sweep = open();
  const after = async (ms: number): Promise<string[]> => {
    clock.at += ms;
    const from = posts.length;
    await sweep();
    return posts.slice(from);
  };
  const stopLane = (modelStop: Partial<Lane["modelStop"]> = {}) => deps.registry.write({
    key: "lane-a", title: "a", thread: "none", brief: "b", done: "none", task: 7, openedAt: new Date(T0).toISOString(),
    machine: "mac", runner: "mac", status: "working", pane: "p1", modelStop: { cause: "login", provider: "claude", at: clock.now(), ...modelStop },
  } as Lane);
  const resumes = () => {
    const store = openLaneMessages(deps.config);
    try { return store.list({ lane: "lane-a" }).filter((m) => m.id.startsWith("sign-in-")).length; } finally { store.close(); }
  };
  return { deps, lane: w, now, after, stopLane, resumes, sent: () => sent(w), restart: () => { sweep = open(); } };
};

test("an expired account is told once while another takes over, also across a restart, and again only after a new sign-in ends", async () => {
  const w = world();
  w.now.accounts = [account("one"), account("two")];
  expect(await w.after(0)).toEqual([]);
  w.now.accounts = [account("one", { state: "needs-sign-in" }), account("two")];
  // The accounts are read every 10 minutes while no lane waits on one.
  expect(await w.after(9 * MINUTE)).toEqual([]);
  expect(await w.after(MINUTE)).toEqual([
    "The Claude sign-in on mac expired: one. Work goes on with the other accounts (two). Sign in again under Settings > Agent.",
  ]);
  expect(await w.after(10 * MINUTE)).toEqual([]);
  w.restart();
  expect(await w.after(10 * MINUTE)).toEqual([]);
  // omo tries the refused account again after a while and is refused again: nothing new for the owner.
  w.now.accounts = [account("one"), account("two")];
  expect(await w.after(10 * MINUTE)).toEqual([]);
  w.now.accounts = [account("one", { state: "needs-sign-in" }), account("two")];
  expect(await w.after(10 * MINUTE)).toEqual([]);
  // Signed in again and in use for a day, it is told of afresh.
  w.now.accounts = [account("one"), account("two")];
  expect(await w.after(DAY)).toEqual([]);
  w.now.accounts = [account("one", { state: "needs-sign-in" }), account("two")];
  expect(await w.after(10 * MINUTE)).toHaveLength(1);
});

test("a sign-in with a known end is told once three days ahead, once when it ends, and afresh after a new sign-in", async () => {
  const w = world();
  const endsAt = T0 + 4 * DAY;
  w.now.accounts = [account("one", { endsAt })];
  expect(await w.after(0)).toEqual([]);
  expect(await w.after(DAY)).toEqual([expect.stringMatching(/^The sign-in of Claude account one on mac ends .*Sign in again/)]);
  expect(await w.after(DAY)).toEqual([]);
  expect(await w.after(2 * DAY)).toEqual([expect.stringMatching(/^The Claude sign-in on mac expired: one\. No account is left/)]);
  expect(await w.after(DAY)).toEqual([]);
  w.now.accounts = [account("one", { endsAt: endsAt + 30 * DAY })];
  expect(await w.after(DAY)).toEqual([]);
  expect(await w.after(26 * DAY)).toEqual([expect.stringMatching(/ ends /)]);
});

test("an account first seen expired is told of again when its new sign-in is about to end", async () => {
  const w = world();
  w.now.accounts = [account("one", { state: "needs-sign-in" })];
  expect(await w.after(0)).toHaveLength(1);
  w.now.accounts = [account("one", { endsAt: T0 + 30 * DAY })];
  expect(await w.after(10 * MINUTE)).toEqual([]);
  expect(await w.after(28 * DAY)).toEqual([expect.stringMatching(/ ends /)]);
});

test("a lane a refused sign-in stopped is named in the one alert and told to go on once per new sign-in", async () => {
  const w = world();
  w.now.accounts = [account("one")];
  await w.after(0);
  await w.stopLane();
  w.now.accounts = [account("one", { state: "needs-sign-in" })];
  expect(await w.after(MINUTE)).toEqual([
    "The Claude sign-in on mac expired: one. Stopped work: #7. Sign in again under Settings > Agent. Stopped work goes on once you do.",
  ]);
  expect(await w.after(MINUTE)).toEqual([]);
  expect(w.resumes()).toBe(0);
  w.now.accounts = [account("one")];
  expect(await w.after(MINUTE)).toEqual([]);
  expect(w.resumes()).toBe(1);
  expect(w.sent()).toEqual([expect.stringContaining("The AI sign-in your last model call was refused for works again")]);
  await w.after(MINUTE);
  expect(w.resumes()).toBe(1);
  // That sign-in ends as well before the lane got through: the next one tells it again.
  w.now.accounts = [account("one", { state: "needs-sign-in" })];
  await w.after(MINUTE);
  w.now.accounts = [account("one")];
  await w.after(MINUTE);
  expect(w.resumes()).toBe(2);
});

test("a lane whose goal omo blocked over the refusal gets its goal resumed instead of a message", async () => {
  const w = world();
  w.now.accounts = [account("one")];
  await w.stopLane();
  w.lane.turn = { gen: 1, stop: 1, at: T0, cause: "finished", hold: "goal-blocked", continuation: false };
  await w.after(0);
  await w.after(MINUTE);
  expect(w.lane.ops.filter(({ op }) => op === "resume")).toHaveLength(1);
  expect(w.resumes()).toBe(0);
});

test("a stopped lane whose refused account omo does not show is told of once, after three minutes", async () => {
  const w = world();
  w.now.accounts = [account("one")];
  await w.stopLane();
  expect(await w.after(0)).toEqual([]);
  expect(await w.after(3 * MINUTE)).toEqual([expect.stringMatching(/^The Claude sign-in on mac expired; which account could not be told\. Stopped work: #7\./)]);
  expect(await w.after(MINUTE)).toEqual([]);
});

test("a lane stopped by another failure, or driven by its owner, gets no message and no alert", async () => {
  const w = world();
  w.now.accounts = [account("one")];
  await w.stopLane({ cause: "other" });
  expect(await w.after(10 * MINUTE)).toEqual([]);
  await w.stopLane();
  await w.deps.registry.patch("lane-a", { webManual: true });
  await w.after(MINUTE);
  expect(w.resumes()).toBe(0);
});

test("accounts omo cannot list for a while are not told of again, and a stop on them still is", async () => {
  const w = world();
  w.now.accounts = [account("one", { state: "needs-sign-in" })];
  expect(await w.after(0)).toHaveLength(1);
  w.now.accounts = [];
  expect(await w.after(10 * MINUTE)).toEqual([]);
  w.now.accounts = [account("one", { state: "needs-sign-in" })];
  expect(await w.after(10 * MINUTE)).toEqual([]);
  await w.stopLane({ provider: "unlisted" });
  expect(await w.after(3 * MINUTE)).toEqual([expect.stringMatching(/^The unlisted sign-in on mac expired; .* Stopped work: #7\./)]);
  expect(await w.after(MINUTE)).toEqual([]);
});
