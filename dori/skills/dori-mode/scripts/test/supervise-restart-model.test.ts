import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Supervisor } from "../src/supervise.ts";
import { applyConfigPatch, configReloader } from "../src/config-watch.ts";
import { pendingLeadRestart, requestLeadRestart } from "../src/lead-restart.ts";
import { withState, readJournal, writeJournal } from "./fakes.ts";
import { cleanups, fixture, isTyped, quiet } from "./supervise-fixture.ts";

test("a bare lead-restart model is stored with the configured provider", () => {
  const state = withState();
  cleanups.push(state.done);
  const config = { ...defaultConfig(state.dir), leadModel: "anthropic-subscription/claude-opus-5-5" };
  expect(requestLeadRestart(config, 1, "claude-opus-5-6", "low").models).toEqual([{ model: "anthropic-subscription/claude-opus-5-6", thinking: "low" }]);
  expect(requestLeadRestart(config, 2, "openai/gpt-6").models).toEqual([{ model: "openai/gpt-6" }]);
});

test("a lead-restart request is explicit only when it names a model or thinking", () => {
  const state = withState();
  cleanups.push(state.done);
  const config = { ...defaultConfig(state.dir), leadModel: "config/lead" };
  const bare = requestLeadRestart(config, 1);
  expect(bare).toMatchObject({ explicit: false, models: [{ model: "config/lead" }] });
  expect(pendingLeadRestart(config.stateDir)?.explicit).toBe(false);
  expect(requestLeadRestart(config, 2, "other/model").explicit).toBe(true);
  expect(requestLeadRestart(config, 3, undefined, "high").explicit).toBe(true);
});

const pinned = (f: ReturnType<typeof fixture>): void => { writeJournal(f.state.dir, { events: [], models: [{ model: "pinned/model", thinking: "high" }] }); };

const typedTexts = (f: ReturnType<typeof fixture>): (string | undefined)[] => f.calls.filter((call) => isTyped(call)).map((call) => call[5]);

test("a lead-restart without --model or --thinking clears a pinned model and restarts on the configured one", async () => {
  const f = fixture({ leadModel: "config/lead" });
  pinned(f);
  const supervisor = new Supervisor(f.deps);
  requestLeadRestart(f.deps.config, f.clock.now());
  await quiet(() => supervisor.flush());
  expect(typedTexts(f)).toContain("/model config/lead");
  expect(typedTexts(f).some((text) => text?.includes("pinned/model"))).toBe(false);
  expect(readJournal(f.state.dir).models).toBeUndefined();
});

test("an explicit lead-restart replaces a pinned model with its own", async () => {
  const f = fixture({ leadModel: "config/lead" });
  pinned(f);
  const supervisor = new Supervisor(f.deps);
  requestLeadRestart(f.deps.config, f.clock.now(), "test/forced", "low");
  await quiet(() => supervisor.flush());
  expect(typedTexts(f)).toContain("/model test/forced");
  expect(readJournal(f.state.dir).models).toEqual([{ model: "test/forced", thinking: "low" }]);
});

test("a restart begun by an older version, whose request has no explicit, keeps pinning its model", async () => {
  const f = fixture({ leadModel: "config/lead" });
  writeFileSync(join(f.state.dir, "lead-restart.json"), JSON.stringify({ id: "legacy", at: f.clock.now(), models: [{ model: "legacy/model" }] }));
  const supervisor = new Supervisor(f.deps);
  await quiet(() => supervisor.flush());
  expect(typedTexts(f)).toContain("/model legacy/model");
  expect(readJournal(f.state.dir).models).toEqual([{ model: "legacy/model" }]);
});

test("a config.json lead model change clears a pinned model, so the next restart uses the new config whatever restarted the lead before", async () => {
  // Given a lead pinned to a model by an earlier explicit lead-restart.
  const f = fixture({ leadModel: "config/lead" });
  pinned(f);
  const supervisor = new Supervisor(f.deps);
  const path = join(f.state.dir, "config.json");
  writeFileSync(path, "{}");
  const reload = configReloader({
    path, current: () => f.deps.config,
    // As the supervisor loop wires it.
    apply: (patch) => { applyConfigPatch([f.deps.config, supervisor.config], patch); supervisor.configChanged(Object.keys(patch)); },
    enqueue: () => {}, log: () => {},
    load: async () => ({ ...f.deps.config, leadModel: "edited/lead" }),
  });
  // When config.json's leadModel is edited.
  const lines = await quiet(async () => { expect(await reload()).toEqual({ state: "applied", live: ["leadModel"], restart: [] }); });
  // Then the pin is gone at once, and the next cold restart takes the edited model.
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("LEAD_MODEL_OVERRIDE_CLEARED leadModel ");
  expect(readJournal(f.state.dir).models).toBeUndefined();
  f.cold();
  supervisor.enqueue("after-edit", "INBOUND after edit");
  await quiet(() => supervisor.flush());
  expect(typedTexts(f)).toContain("/model edited/lead");
  expect(typedTexts(f).some((text) => text?.includes("pinned/model"))).toBe(false);
});

test("a config reload that leaves the lead model alone keeps a pinned model", async () => {
  const f = fixture({ leadModel: "config/lead" });
  pinned(f);
  const supervisor = new Supervisor(f.deps);
  const lines = await quiet(async () => { supervisor.configChanged(["ignorePanes"]); });
  expect(lines).toEqual([]);
  expect(readJournal(f.state.dir).models).toEqual([{ model: "pinned/model", thinking: "high" }]);
});
