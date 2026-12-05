import { afterEach, expect, mock, spyOn, test } from "bun:test";

import * as quota from "../src/claude-quota.ts";
import { acquireSupervisor, supervise } from "../src/supervise-loop.ts";
import { SupervisorRunners } from "../src/supervise-runners.ts";
import { depsFor, fakeClock, manualPause, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  mock.restore();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * The real supervise() on fakes, with HOME in a temp dir, no NOTIFY_SOCKET, no network, and a local runner child that
 * kill() does not end: only `exit.resolve()` does. `closing` resolves on the first SupervisorRunners.close() after `arm()`.
 */
const shutdownHarness = () => {
  const state = withState();
  cleanups.push(state.done);
  const home = process.env.HOME;
  const socket = process.env.NOTIFY_SOCKET;
  process.env.HOME = state.dir;
  delete process.env.NOTIFY_SOCKET;
  cleanups.push(() => {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    if (socket === undefined) delete process.env.NOTIFY_SOCKET; else process.env.NOTIFY_SOCKET = socket;
  });
  spyOn(quota, "omoQuotaLookup").mockReturnValue(async () => ({ results: [], text: "" }));
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response("[]", { status: 404 }), { preconnect: fetch.preconnect }));

  const original = SupervisorRunners.prototype.close;
  let armed = false;
  const closing = Promise.withResolvers<void>();
  const spy = spyOn(SupervisorRunners.prototype, "close").mockImplementation(function (this: SupervisorRunners) {
    if (armed) closing.resolve();
    return original.call(this);
  });
  // The runner child: unlike idleRunner, kill() does not end it; the test does.
  const exit = Promise.withResolvers<number>();
  const spawned = Promise.withResolvers<void>();
  const spawnRunner = () => { spawned.resolve(); return { pid: 4242, exited: exit.promise, kill: () => {} }; };

  const world = newWorld();
  world.panes.push({ pane_id: "hc:t1", workspace_id: "test", agent: "omo", agent_status: "working" });
  const base = depsFor(world, fakeClock(1_800_000_000_000), state.dir, { defaultModel: "test/model" });
  const deps = {
    ...base,
    run: async (argv: readonly string[]) => argv[0] === "df"
      ? { code: 0, out: "Filesystem 1K-blocks Used Available\n/dev/x 1 1 209715200", err: "" }
      : base.run(argv),
  };
  const { pause } = manualPause();
  const start = (signal: AbortSignal, notify: (state: string) => Promise<boolean>): Promise<void> =>
    supervise(deps, signal, { spawnRunner }, notify, undefined, pause);
  return { stateDir: state.dir, start, arm: () => { armed = true; }, closing: closing.promise, spawned: spawned.promise, exit, spy };
};

test("supervise() holds the supervisor lock until runners finish closing on shutdown", async () => {
  // Given a running supervisor whose local runner child is up.
  const h = shutdownHarness();
  try {
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const notify = async (state: string): Promise<boolean> => {
      if (state === "READY=1") ready.resolve();
      return true;
    };
    const running = h.start(controller.signal, notify);
    await Promise.all([h.spawned, ready.promise]);
    // When it is stopped and reaches runners.close(), whose local runner child has not exited yet.
    h.arm();
    controller.abort();
    await h.closing;
    // Then the lock is still held while runners close.
    expect(() => acquireSupervisor(h.stateDir)).toThrow("cannot acquire supervisor lock");
    // And once the child exits and supervise() returns, the lock is free.
    h.exit.resolve(0);
    await running;
    const release = acquireSupervisor(h.stateDir);
    release();
  } finally {
    h.spy.mockRestore();
  }
});

test("supervise() holds the supervisor lock until runners finish closing when startup fails after runners open", async () => {
  // Given a supervisor whose READY=1 notification fails after the runners opened.
  const h = shutdownHarness();
  try {
    const notify = async (state: string): Promise<boolean> => {
      if (state === "READY=1") {
        h.arm();
        throw new Error("notify failed");
      }
      return true;
    };
    const running = h.start(new AbortController().signal, notify);
    // When its cleanup reaches runners.close(), whose local runner child has not exited yet.
    await h.closing;
    // Then the lock is still held while runners close.
    expect(() => acquireSupervisor(h.stateDir)).toThrow("cannot acquire supervisor lock");
    // And once the child exits and supervise() rejects, the lock is free.
    h.exit.resolve(0);
    await expect(running).rejects.toThrow("notify failed");
    const release = acquireSupervisor(h.stateDir);
    release();
  } finally {
    h.spy.mockRestore();
  }
});
