import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Runner } from "../src/run.ts";
import { runnerEffects } from "../src/runner/main.ts";
import { RunnerOmoConfig } from "../src/runner/omo-config.ts";
import type { OmoConfigView } from "../src/omo-config.ts";
import { answerQuery, observeMachine } from "../src/runner/queries.ts";
import { fakeClock } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_800_000_000_000;
const frame = (type: string, body: object) => ({ v: 1, runner: "mac-mini", gen: 1, epoch: 1, type, body });

/**
 * A runner HOME holding ~/.omo/omo.jsonc with a comment, and a PATH whose fake `omo` lists two models of one provider
 * that `omo auth check` calls ready.
 */
const home = () => {
  const root = mkdtempSync(join(tmpdir(), "runner-omo-config-"));
  dirs.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "omo"), [
    "#!/bin/sh",
    'case "$1" in',
    "  --list-models) printf 'provider model\\nsub claude-x\\nsub claude-y\\n' ;;",
    "  auth) echo '{\"status\":\"ready\"}' ;;",
    "esac",
  ].join("\n"));
  chmodSync(join(bin, "omo"), 0o755);
  mkdirSync(join(root, ".omo"));
  const file = join(root, ".omo", "omo.jsonc");
  const before = '// mine\n{\n  "categories": {\n    "quick": { "models": [{ "model": "a/b" }] }\n  },\n  "_migrations": ["x"]\n}\n';
  writeFileSync(file, before);
  const omoConfig = new RunnerOmoConfig({ env: { PATH: `${bin}:/usr/bin:/bin` }, home: root, now: () => T0, platform: "darwin" });
  return { root, file, before, omoConfig };
};

/** Answers the guard sample's df and refuses every other command, so observeMachine reads an empty pane list. */
const sampleOnly: Runner = async (argv) =>
  argv[0] === "df" ? { code: 0, out: "Filesystem 1K-blocks Used Available\n/dev/x 100 50 10485760", err: "" } : { code: 1, out: "", err: "not here" };
const memInfo = async () => "MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n";
const queryDeps = (omoConfig?: RunnerOmoConfig) =>
  ({ run: sampleOnly, clock: fakeClock(T0), lane: () => undefined, os: "darwin", readMemInfo: memInfo, ...(omoConfig ? { omoConfig } : {}) });

test("q.omo.config reads this host's omo.jsonc categories and the models omo here can run", async () => {
  const { file, omoConfig } = home();
  const view = await answerQuery(queryDeps(omoConfig), frame("q.omo.config", { qid: "q1" }) as Parameters<typeof answerQuery>[1]) as unknown as OmoConfigView;
  expect(view).toMatchObject({ where: file, present: true, error: null, models: ["sub/claude-x", "sub/claude-y"], modelsError: null });
  expect(view.categories.find((c) => c.category === "quick")).toEqual({ category: "quick", model: "a/b", reasoning: null, extraModels: 0, builtIn: true });
  await expect(answerQuery(queryDeps(), frame("q.omo.config", { qid: "q2" }) as Parameters<typeof answerQuery>[1])).rejects.toThrow("RUNNER_QUERY_UNSUPPORTED q.omo.config");
});

test("omo.config.set changes only that category's models span, keeps a backup, and refuses an invalid model unwritten", async () => {
  const { file, before, omoConfig } = home();
  const effect = runnerEffects({ lanes: {} as never, guard: { killLanes: async () => [] }, run: sampleOnly, omoConfig })?.["omo.config.set"];
  if (!effect) throw new Error("runnerEffects has no omo.config.set");
  const set = (body: object) => effect({ ...frame("omo.config.set", { cmdId: "c1", ...body }), cmdSeq: 1 } as never);
  const done = await set({ category: "quick", model: "sub/claude-x", reasoning: "high" }) as { detail: string; result: OmoConfigView };
  expect(done.detail).toBe("categories.quick.models set to sub/claude-x");
  expect(done.result.categories.find((c) => c.category === "quick")).toEqual({ category: "quick", model: "sub/claude-x", reasoning: "high", extraModels: 0, builtIn: true });
  const after = before.replace('[{ "model": "a/b" }]', '[{"model":"sub/claude-x","reasoning":"high"}]');
  expect(readFileSync(file, "utf8")).toBe(after);
  expect(readFileSync(join(file, "..", "omo.jsonc.bak.dori-settings"), "utf8")).toBe(before);

  await expect(set({ category: "quick", model: "no-slash", reasoning: "" })).rejects.toThrow(`${file}: "no-slash" is not a provider/model id`);
  await expect(set({ category: "Bad Name", model: "", reasoning: "" })).rejects.toThrow(`${file}: "Bad Name" is not an omo category name`);
  await expect(set({ category: "quick", model: "", reasoning: "high" })).rejects.toThrow(`${file}: a reasoning level needs a model`);
  expect(readFileSync(file, "utf8")).toBe(after);

  const unset = await set({ category: "quick", model: "", reasoning: "" }) as { detail: string };
  expect(unset.detail).toBe("categories.quick.models unset");
  expect(readFileSync(file, "utf8")).toBe('// mine\n{\n  "categories": {},\n  "_migrations": ["x"]\n}\n');
});

test("q.machine.observe advertises omoConfig, with or without tools, only from a runner wired to answer it", async () => {
  const { omoConfig } = home();
  expect((await observeMachine(queryDeps(omoConfig))).omoConfig).toBe(true);
  expect("omoConfig" in (await observeMachine(queryDeps()))).toBe(false);
});
