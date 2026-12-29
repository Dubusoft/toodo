import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import * as quota from "../src/claude-quota.ts";
import * as configWatch from "../src/config-watch.ts";
import { laneMachines, type ManualStartDeps, startManualLane } from "../src/manual-start.ts";
import { supervise } from "../src/supervise-loop.ts";
import { depsFor, fakeClock, manualPause, newWorld, storePath, withState } from "./fakes.ts";
import { enrollRunners } from "./runner-guard-world.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  mock.restore();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * The real supervise() on a config.json with `maxLanes`, beside the deps its Worker answers the app's lane requests with.
 * The lead pane is there at the start or is missing, so supervise() makes a new one.
 */
const supervised = async (leadPane: "there" | "missing", maxLanes: number) => {
  const state = withState();
  cleanups.push(state.done);
  const saved = { HOME: process.env.HOME, NOTIFY_SOCKET: process.env.NOTIFY_SOCKET };
  process.env.HOME = state.dir;
  delete process.env.NOTIFY_SOCKET;
  cleanups.push(() => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  for (const stream of ["log", "error"] as const) spyOn(console, stream).mockImplementation(() => {});
  spyOn(quota, "omoQuotaLookup").mockReturnValue(async () => ({ results: [], text: "" }));
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_input: unknown, init?: RequestInit) => {
    const { id } = JSON.parse(String(init?.body));
    return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "[]" }] } });
  }, { preconnect: fetch.preconnect }));
  // supervise() hands its reload to the watch last, so it is ready then; the test calls it where a file change would.
  const watching = Promise.withResolvers<() => Promise<unknown>>();
  spyOn(configWatch, "watchConfigFiles").mockImplementation((_paths, reload) => { watching.resolve(reload); return () => {}; });

  const world = newWorld();
  if (leadPane === "there") world.panes.push({ pane_id: "hc:t1", workspace_id: "test", agent: "omo", agent_status: "working" });
  storePath(state.dir);
  enrollRunners(state.dir, "local");
  const tokenFile = join(state.dir, "mcp-token");
  writeFileSync(tokenFile, "test-token\n");
  const placement = (limit: number) => ({ defaultMachine: "local", fallback: [], maxLanes: { local: limit } });
  const deps: ManualStartDeps = {
    ...depsFor(world, fakeClock(Date.now()), state.dir, { toodoWriter: { url: "http://127.0.0.1:47616", tokenFile }, defaultModel: "test/model", placement: placement(maxLanes) }),
    manualWorkspace: async () => ({ title: "Notes", machine: null, repository: null }),
  };
  const configFile = join(state.dir, "config.json");
  const { leadPane: _runtimeOnly, ...file } = deps.config;
  const write = (limit: number) => { writeFileSync(configFile, JSON.stringify({ ...file, placement: placement(limit) })); };
  write(maxLanes);
  const controller = new AbortController();
  const running = supervise(deps, controller.signal, {
    configFile, spawnRunner: () => {
      const exited = Promise.withResolvers<number>();
      return { pid: 4242, exited: exited.promise, kill: () => { exited.resolve(0); } };
    },
  }, async () => true, undefined, manualPause().pause);
  const reload = await Promise.race([watching.promise, running.then(() => { throw new Error("supervise() ended before it watched the config"); })]);
  let requests = 0;
  return {
    limit: async (value: number) => { write(value); await reload(); },
    open: async () => (await startManualLane(deps, { workspace: 3, requestId: `req-000${++requests}-abcdef` })).outcome,
    blocked: async () => (await laneMachines(deps, { workspaces: [{ id: 3, machine: null, repository: null }] }))[0]?.machines
      .find(({ label }) => label === "local")?.blocked?.code ?? null,
    stop: async () => { controller.abort(); await running; },
  };
};

for (const leadPane of ["there", "missing"] as const) {
  test(`a changed lane limit holds for the app's next start and machine list, with the lead pane ${leadPane} at the start`, async () => {
    const s = await supervised(leadPane, 1);
    try {
      expect([await s.blocked(), await s.open()]).toEqual([null, "staged"]);
      expect([await s.blocked(), await s.open()]).toEqual(["no-room", "held"]);
      await s.limit(3);
      expect([await s.blocked(), await s.open()]).toEqual([null, "staged"]);
      await s.limit(2);
      expect([await s.blocked(), await s.open()]).toEqual(["no-room", "held"]);
    } finally { await s.stop(); }
  }, 30_000);
}
