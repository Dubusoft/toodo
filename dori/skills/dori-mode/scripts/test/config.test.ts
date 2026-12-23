import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_FILE_KEYS, defaultConfig, fill, laneKeyMatches, laneModel, laneModelRefusal, leadCommand, leadModels, loadConfig, providerOf } from "../src/config.ts";
import { CONFIG_SCHEMA_VERSION, migrateConfigSchema } from "../src/config-schema.ts";
import { DEFAULT_OWNER_BANNED_TERMS } from "../src/owner-post.ts";
import { reviewEnabledFor } from "../src/review-gate.ts";
import { withState } from "./fakes.ts";
import { BUILT_IN, builtInTunables } from "../src/tunables.ts";

const state = withState();
afterEach(() => {
  delete process.env.DORI_STATE_DIR;
});

test("the shipped example config loads, with ~ paths expanded and unset fields defaulted", async () => {
  const c = await loadConfig(join(import.meta.dir, "../../references/config.example.json"), "/home/ana");
  expect(c.stateDir).toBe("/home/ana/.toodo/state");
  expect(c.leadCwd).toBe("/home/ana/code/my-project");
  expect(c.guard.diskFreeMinGb).toBe(50);
});

test("leadCwd defaults to the Toodo root's lead/; the legacy defaultCwd is read only while leadCwd is absent", async () => {
  const path = join(state.dir, "lead-cwd.json");
  await Bun.write(path, JSON.stringify({}));
  expect((await loadConfig(path, "/home/ana")).leadCwd).toBe("/home/ana/.toodo/lead");
  await Bun.write(path, JSON.stringify({ defaultCwd: "~/old" }));
  expect((await loadConfig(path, "/home/ana")).leadCwd).toBe("/home/ana/old");
  await Bun.write(path, JSON.stringify({ defaultCwd: "~/old", leadCwd: "/srv/lead" }));
  expect((await loadConfig(path, "/home/ana")).leadCwd).toBe("/srv/lead");
});

test("path defaults and toodo-server token files follow the Toodo root: a root without the marker keeps the old names, a marked root its own with the old token as fallback", () => {
  const home = join(state.dir, "root-home");
  const old = join(home, ".local", "share", "toodo-server");
  mkdirSync(home);
  expect(defaultConfig(home)).toMatchObject({ stateDir: join(home, ".toodo", "state"), leadCwd: join(home, ".toodo", "lead"), worktreeRoot: "" });
  mkdirSync(join(home, ".dori"));
  expect(defaultConfig(home)).toMatchObject({ stateDir: join(home, ".dori", "state"), leadCwd: join(home, ".dori", "lead"), worktreeRoot: "" });
  expect(builtInTunables(home).toodoEvents.tokenFile).toBe(join(old, "web-token"));
  expect(builtInTunables(home).toodoWriter.tokenFile).toBe(join(old, "mcp-token"));

  const root = join(home, ".toodo");
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, ".layout"), "");
  expect(defaultConfig(home)).toMatchObject({ stateDir: join(root, "state"), leadCwd: join(root, "dori"), worktreeRoot: join(root, "worktree") });
  expect(builtInTunables(home).toodoWriter.tokenFile).toBe(join(root, "data", "mcp-token"));
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "mcp-token"), "t");
  expect(builtInTunables(home).toodoWriter.tokenFile).toBe(join(old, "mcp-token"));
  writeFileSync(join(root, "data", "mcp-token"), "t");
  expect(builtInTunables(home).toodoWriter.tokenFile).toBe(join(root, "data", "mcp-token"));
});

test("Dori reaches the server its release install records: install.json's address and data directory win over the defaults", () => {
  const home = join(state.dir, "recorded-home");
  const config = join(home, ".config");
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  try {
    const record = { manager: "task", listen: "0.0.0.0:47716", dataDir: join(home, "qa-data"), lib: join(home, "lib") };
    mkdirSync(join(config, "toodo"), { recursive: true });
    writeFileSync(join(config, "toodo", "install.json"), JSON.stringify(record));
    const tunables = builtInTunables(home);
    expect(tunables.toodoEvents).toMatchObject({ url: "http://127.0.0.1:47716", tokenFile: join(home, "qa-data", "web-token") });
    expect(tunables.toodoWriter).toEqual({ url: "http://127.0.0.1:47716", tokenFile: join(home, "qa-data", "mcp-token") });
    writeFileSync(join(config, "toodo", "install.json"), "{ not json");
    expect(builtInTunables(home).toodoWriter.url).toBe("http://127.0.0.1:47616");
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  }
});

test("leadDiet is built in: a leadDiet key in the file is ignored", async () => {
  const path = join(state.dir, "diet.json");
  await Bun.write(path, JSON.stringify({ leadDiet: false }));
  expect("leadDiet" in await loadConfig(path, "/home/ana")).toBe(false);
  expect(BUILT_IN.leadDiet).toBe(true);
});

test("laneRules defaults to none, collapses whitespace, drops blanks, and refuses anything but an array of strings", async () => {
  const path = join(state.dir, "rules.json");
  await Bun.write(path, JSON.stringify({ closeAfterMin: 7 }));
  expect((await loadConfig(path, "/home/ana")).laneRules).toEqual([]);
  await Bun.write(path, JSON.stringify({ laneRules: null }));
  expect((await loadConfig(path, "/home/ana")).laneRules).toEqual([]);
  await Bun.write(path, JSON.stringify({ laneRules: [" Do not\n merge. ", "  ", "CI runs the typecheck only."] }));
  expect((await loadConfig(path, "/home/ana")).laneRules).toEqual(["Do not merge.", "CI runs the typecheck only."]);
  await Bun.write(path, JSON.stringify({ laneRules: "Do not merge." }));
  await expect(loadConfig(path, "/home/ana")).rejects.toThrow("laneRules must be an array of strings");
});

test("laneConversation takes lane key patterns like reportQuietLanes; the question timers default and must be finite and positive", async () => {
  const path = join(state.dir, "conversation.json");
  await Bun.write(path, JSON.stringify({}));
  expect(await loadConfig(path, "/home/ana")).toMatchObject({ laneConversation: [], laneQuestionAckMs: 120_000, laneQuestionAnswerMs: 300_000 });
  await Bun.write(path, JSON.stringify({ laneConversation: [" blog-*", "", "app.v2-*"], laneQuestionAckMs: 1_000, laneQuestionAnswerMs: 2_500 }));
  const c = await loadConfig(path, "/home/ana");
  expect(c).toMatchObject({ laneConversation: ["blog-*", "app.v2-*"], laneQuestionAckMs: 1_000, laneQuestionAnswerMs: 2_500 });
  expect(["blog-1", "app.v2-x", "appxv2-x", "other"].map((key) => laneKeyMatches(c.laneConversation, key))).toEqual([true, true, false, false]);
  for (const bad of ["blog-*", ["a b"], [1]]) {
    await Bun.write(path, JSON.stringify({ laneConversation: bad }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("laneConversation must be an array of lane key patterns");
  }
  for (const key of ["laneQuestionAckMs", "laneQuestionAnswerMs"]) {
    // 1e400 parses as Infinity.
    for (const bad of ["0", "-5", '"120000"', "1e400"]) {
      await Bun.write(path, `{"${key}": ${bad}}`);
      await expect(loadConfig(path, "/home/ana")).rejects.toThrow(`${key} must be a finite positive number of milliseconds`);
    }
  }
});

test("autoReport defaults to final, takes off|autopilot|all|final trimmed, and refuses anything else", async () => {
  const path = join(state.dir, "auto-report.json");
  await Bun.write(path, JSON.stringify({}));
  expect((await loadConfig(path, "/home/ana")).autoReport).toBe("final");
  for (const scope of ["off", " autopilot ", "all", " final"]) {
    await Bun.write(path, JSON.stringify({ autoReport: scope }));
    expect((await loadConfig(path, "/home/ana")).autoReport).toBe(scope.trim() as "off" | "autopilot" | "all" | "final");
  }
  for (const bad of ["none", true, ["all"]]) {
    await Bun.write(path, JSON.stringify({ autoReport: bad }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("autoReport must be one of off|autopilot|all|final");
  }
});

test("a retired githubApp loads with any value, is not read, leaves the file as it is, and other keys still validate", async () => {
  const path = join(state.dir, "github-app.json");
  await Bun.write(path, JSON.stringify({}));
  expect("githubApp" in (await loadConfig(path, "/home/ana"))).toBe(false);
  for (const value of [true, false, null, "true", 1, {}]) {
    const text = JSON.stringify({ githubApp: value, ciMergeBase: "release" });
    await Bun.write(path, text);
    const c = await loadConfig(path, "/home/ana");
    expect("githubApp" in c).toBe(false);
    expect(c.ciMergeBase).toBe("release");
    expect(await Bun.file(path).text()).toBe(text);
  }
  await Bun.write(path, JSON.stringify({ githubApp: true, autoReport: "sometimes" }));
  await expect(loadConfig(path, "/home/ana")).rejects.toThrow("autoReport must be one of off|autopilot|all|final");
});

test("ownerBannedTerms defaults to the built-in list, a list replaces it, and a bad entry is refused", async () => {
  const path = join(state.dir, "owner-banned-terms.json");
  await Bun.write(path, JSON.stringify({}));
  expect((await loadConfig(path, "/home/ana")).ownerBannedTerms).toEqual(DEFAULT_OWNER_BANNED_TERMS);
  await Bun.write(path, JSON.stringify({ ownerBannedTerms: [" 대표님 ", "/boss(?:es)?/i"] }));
  expect((await loadConfig(path, "/home/ana")).ownerBannedTerms).toEqual(["대표님", "/boss(?:es)?/i"]);
  await Bun.write(path, JSON.stringify({ ownerBannedTerms: [] }));
  expect((await loadConfig(path, "/home/ana")).ownerBannedTerms).toEqual([]);
  await Bun.write(path, JSON.stringify({ ownerBannedTerms: ["/(unclosed/"] }));
  await expect(loadConfig(path, "/home/ana")).rejects.toThrow('ownerBannedTerms entry "/(unclosed/" is not a valid regular expression');
  for (const bad of [[" "], [3], "사장님"]) {
    await Bun.write(path, JSON.stringify({ ownerBannedTerms: bad }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("ownerBannedTerms");
  }
});

test("a retired nudgeWorking, valid or not, loads without error and is not read", async () => {
  const path = join(state.dir, "nudge-working.json");
  for (const value of ["off", "rpc", "typed", false]) {
    await Bun.write(path, JSON.stringify({ nudgeWorking: value, defaultModel: "a/b" }));
    const loaded = await loadConfig(path, "/home/ana");
    expect(loaded.defaultModel).toBe("a/b");
    expect("nudgeWorking" in loaded).toBe(false);
  }
});

test("review.repos turns the review gate on per repo, case-insensitively; absent or empty is off; a bad shape is refused", async () => {
  const path = join(state.dir, "review.json");
  await Bun.write(path, JSON.stringify({ closeAfterMin: 7 }));
  const off = await loadConfig(path, "/home/ana");
  expect(off.review).toEqual({});
  expect(reviewEnabledFor(off, "Dubusoft/dori-mode")).toBe(false);
  await Bun.write(path, JSON.stringify({ review: { repos: [] } }));
  expect(reviewEnabledFor(await loadConfig(path, "/home/ana"), "Dubusoft/dori-mode")).toBe(false);
  await Bun.write(path, JSON.stringify({ review: { repos: [" Dubusoft/dori-mode "] } }));
  const on = await loadConfig(path, "/home/ana");
  expect(on.review).toEqual({ repos: ["Dubusoft/dori-mode"] });
  expect(reviewEnabledFor(on, "dubusoft/DORI-MODE")).toBe(true);
  expect(reviewEnabledFor(on, "Dubusoft/other")).toBe(false);
  for (const bad of [{ review: ["Dubusoft/dori-mode"] }, { review: { repos: "Dubusoft/dori-mode" } }, { review: { repos: ["dori-mode"] } }, { review: { repo: [] } }]) {
    await Bun.write(path, JSON.stringify(bad));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("review must be");
  }
});

test("laneSandbox is lane-sandbox when absent, ignores a leftover default key, and refuses a bad shape", async () => {
  const path = join(state.dir, "sandbox.json");
  await Bun.write(path, JSON.stringify({ closeAfterMin: 7 }));
  expect((await loadConfig(path, "/home/ana")).laneSandbox).toEqual({ command: ["lane-sandbox"] });
  await Bun.write(path, JSON.stringify({ laneSandbox: { command: ["lane-sandbox", "--strict"] } }));
  expect((await loadConfig(path, "/home/ana")).laneSandbox).toEqual({ command: ["lane-sandbox", "--strict"] });
  for (const leftover of [false, true, "yes"]) {
    await Bun.write(path, JSON.stringify({ laneSandbox: { command: ["lane-sandbox"], default: leftover } }));
    expect((await loadConfig(path, "/home/ana")).laneSandbox).toEqual({ command: ["lane-sandbox"] });
  }
  for (const bad of [["lane-sandbox"], "lane-sandbox", { command: [] }, { command: "lane-sandbox" }, { command: ["lane-sandbox", " "] }, { command: [1] }, { default: false }]) {
    await Bun.write(path, JSON.stringify({ laneSandbox: bad }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow(TypeError);
  }
});

test("laneSandbox never touches the lead's command", () => {
  const config = { ...defaultConfig("/home/test"), defaultModel: "m/lane" };
  expect(leadCommand({ ...config, laneSandbox: { command: ["lane-sandbox"] } }, "@p")).toEqual(leadCommand(config, "@p"));
  expect(leadCommand({ ...config, laneSandbox: { command: ["lane-sandbox"] } }, "@p")).not.toContain("lane-sandbox");
});

test("a missing config file falls back to defaults and DORI_STATE_DIR wins over the file", async () => {
  process.env.DORI_STATE_DIR = state.dir;
  const c = await loadConfig("/nonexistent/config.json", "/home/ana");
  expect(c.stateDir).toBe(state.dir);
  expect(c.agentCommand).toEqual(["omo", "--model", "{model}", "{prompt}"]);
});

test("a stray leadModel key in the config file is ignored, and the default model is the subscription one", async () => {
  const path = join(state.dir, "stray.json");
  await Bun.write(path, JSON.stringify({ leadModel: "old/model" }));
  const c = await loadConfig(path, "/home/ana");
  expect(c.defaultModel).toBe("anthropic-subscription/claude-opus-5-5");

});

test("only user and environment keys are read: unknown, removed and malformed tunable keys load as defaults, named in one CONFIG_KEYS_IGNORED line per process", async () => {
  const path = join(state.dir, "mixed.json");
  await Bun.write(path, JSON.stringify({
    schemaVersion: 1, defaultModel: "m/lane", store: "sqlite", ciMergeBase: "release", githubApp: "yes",
    futureKey: { a: 1 }, operations: false, quotaGate: { pollMin: 5 }, toodo: { url: "x" }, laneFinishNotice: true, nudgeWorking: "off",
    drift: "x", runners: { listen: "8.8.8.8:1", mode: { mini: "shadow" } }, eventPolicy: 7, resolveKinds: "x",
    delivery: { mode: "push", push: { ackSec: 1 } }, guard: { memFreeCritPct: 3 }, heavyKill: "qemu-system", closeAfterMin: 7,
    memoryCheck: { repo: "~/memory", maxKb: 9 }, hooks: { threadDone: ["x"], threadReply: ["reply", "{text}"] },
    laneSandbox: { command: ["lane-sandbox"], default: false }, placement: { defaultMachine: "big", workspaces: { "*": "mini" } },
    sessionsDir: "~/sessions", diskGuardPath: "/mnt", laneThinking: "high", toodoEvents: { enabled: false },
  }));
  // A fresh process, so the once-per-process warning is not already spent by another test file.
  const script = `const { defaultConfig, loadConfig } = await import(${JSON.stringify(join(import.meta.dir, "../src/config.ts"))});
    const a = await loadConfig(${JSON.stringify(path)}, "/home/ana");
    const b = await loadConfig(${JSON.stringify(path)}, "/home/ana");
    const d = defaultConfig("/home/ana");
    const same = ["drift", "guard", "heavyKill"].filter((k) => JSON.stringify(a[k]) === JSON.stringify(d[k]));
    const tunables = ["closeAfterMin", "eventPolicy", "resolveKinds", "delivery", "sessionsDir", "laneThinking", "toodoEvents"].filter((k) => k in a);
    console.log(JSON.stringify({ same, model: b.defaultModel, base: a.ciMergeBase, memoryCheck: a.memoryCheck, hooks: a.hooks, sandbox: a.laneSandbox, runners: "runners" in a, future: "futureKey" in a, tunables, diskGuard: "diskGuardPath" in a, githubApp: "githubApp" in a }));`;
  const p = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DORI_STATE_DIR: state.dir } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({
    same: ["drift", "guard", "heavyKill"],
    model: "m/lane", base: "release", memoryCheck: { repo: "" }, hooks: { threadReply: ["reply", "{text}"] },
    sandbox: { command: ["lane-sandbox"] }, runners: false, future: false,
    tunables: [], diskGuard: false, githubApp: false,
  });
  const ignored = "store, githubApp, futureKey, operations, quotaGate, toodo, laneFinishNotice, nudgeWorking, drift, eventPolicy, resolveKinds, delivery, guard, heavyKill, closeAfterMin, memoryCheck, sessionsDir, diskGuardPath, laneThinking, toodoEvents, hooks.threadDone, laneSandbox.default, placement.workspaces, runners.listen, runners.mode";
  expect(err.split("\n").filter((line) => line.startsWith("CONFIG_"))).toEqual([`CONFIG_KEYS_IGNORED ${ignored} in ${path}: these keys are no longer read from config.json; they can be deleted`]);
});

test("a retired leadRuntime loads without error and is not read; schema 9 drops it once", async () => {
  const path = join(state.dir, "lead-runtime.json");
  await Bun.write(path, JSON.stringify({ schemaVersion: 8, leadRuntime: "herdr", defaultModel: "a/b" }));
  const loaded = await loadConfig(path, "/home/ana");
  expect(loaded.defaultModel).toBe("a/b");
  expect(loaded).not.toHaveProperty("leadRuntime");
  expect(CONFIG_FILE_KEYS as readonly string[]).not.toContain("leadRuntime");
  expect(CONFIG_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
  const migrated = migrateConfigSchema({ schemaVersion: 8, leadRuntime: "hc", defaultModel: "a/b" });
  expect(migrated.next).toEqual({ defaultModel: "a/b" });
  expect(migrated.dropped).toEqual([["leadRuntime", "hc is the only terminal runtime; the lead's pane always opens on hc"]]);
  expect(migrateConfigSchema({ schemaVersion: 9, defaultModel: "a/b" }).dropped).toEqual([]);
});

test("an old config's task-tracker keys (memoryCheck.toodoMcp/toodoTokenFile, ciToodoWorkspaces) load without error", async () => {
  const path = join(state.dir, "old-tracker.json");
  await Bun.write(path, JSON.stringify({
    memoryCheck: { repo: "~/memory", maxKb: 9, toodoMcp: "http://127.0.0.1:1/mcp", toodoTokenFile: "~/token" },
    ciToodoWorkspaces: { "acme/app": 3 },
  }));
  const c = await loadConfig(path, "/home/ana");
  expect(c.memoryCheck.repo).toBe("");
  expect(c.memoryLimits.humanMaxKb).toBe(15);
  expect(c.ciMergeBase).toBe("dev");
});

test("memoryLimits sets the memory limits key by key; a malformed value is refused", async () => {
  const path = join(state.dir, "memory-limits.json");
  expect((await loadConfig(path, "/home/ana")).memoryLimits).toEqual({ humanMaxKb: 15, systemMaxTokens: 30_000, triggerPct: 80, condenseTargetPct: 60 });
  await Bun.write(path, JSON.stringify({ memoryLimits: { systemMaxTokens: 50_000, triggerPct: 90 } }));
  expect((await loadConfig(path, "/home/ana")).memoryLimits).toEqual({ humanMaxKb: 15, systemMaxTokens: 50_000, triggerPct: 90, condenseTargetPct: 60 });
  await Bun.write(path, JSON.stringify({ memoryLimits: { condenseTargetPct: 50 } }));
  expect((await loadConfig(path, "/home/ana")).memoryLimits).toEqual({ humanMaxKb: 15, systemMaxTokens: 30_000, triggerPct: 80, condenseTargetPct: 50 });
  for (const bad of [{ condenseTargetPct: 80 }, { condenseTargetPct: 90 }, { triggerPct: 50 }, { condenseTargetPct: 0 }, { triggerPct: 101 }, { humanMaxKb: 0 }, { systemMaxTokens: "30000" }, { maxKb: 9 }, 7]) {
    await Bun.write(path, JSON.stringify({ memoryLimits: bad }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("memoryLimits must be");
  }
});

test("hook templates fill each argument separately, so text with spaces or quotes stays one argument", () => {
  const argv = fill(["notify", "--thread", "{thread}", "--text", "{text}"], { thread: "chat:1/2", text: `it's "done"; rm -rf /` });
  expect(argv).toEqual(["notify", "--thread", "chat:1/2", "--text", `it's "done"; rm -rf /`]);
});

test("leadCommand handles --flag=value templates and a template without --model", () => {
  const config = { ...defaultConfig("/home/test"), defaultModel: "m/lane", leadModel: "m/lead", leadThinking: "high" };
  expect(leadCommand({ ...config, agentCommand: ["omo", "--model={model}", "--thinking=medium", "{prompt}"] }, "@p"))
    .toEqual(["omo", "--model=m/lead", "--thinking=high", "@p"]);
  expect(leadCommand({ ...config, agentCommand: ["omo", "--model={model}", "{prompt}"] }, "@p")).toEqual(["omo", "--model=m/lead", "--thinking", "high", "@p"]);
  expect(leadCommand({ ...config, agentCommand: ["agent", "{prompt}"] }, "@p")).toEqual(["agent", "--thinking", "high", "@p"]);
});

test("a lead context cap in the file is ignored: the built-in default holds", async () => {
  const local = withState();
  try {
    const path = join(local.dir, "cap.json");
    await Bun.write(path, JSON.stringify({ leadContextCapTokens: 42_000 }));
    expect("leadContextCapTokens" in await loadConfig(path, "/home/ana")).toBe(false);
    expect(BUILT_IN.leadContextCapTokens).toBe(250_000);
  } finally { local.done(); }
});

test("laneModel: an explicit model wins trimmed; absent or blank falls back to defaultModel", () => {
  const config = { defaultModel: "m/lane" };
  expect(laneModel(config)).toBe("m/lane");
  expect(laneModel(config, "")).toBe("m/lane");
  expect(laneModel(config, "  ")).toBe("m/lane");
  expect(laneModel(config, " m/explicit ")).toBe("m/explicit");
});

test("a single lead model uses its own thinking before the shared default", () => {
  const base = { ...defaultConfig("/home/test"), defaultModel: "m/lane", leadThinking: "low" };
  expect(leadModels({ ...base, leadModel: { model: " m/lead ", thinking: "high" } })).toEqual([{ model: "m/lead", thinking: "high" }]);
  expect(leadModels({ ...base, leadModel: "m/lead" })).toEqual([{ model: "m/lead", thinking: "low" }]);
  expect(leadModels({ ...base, leadModel: " " })).toEqual([{ model: "m/lane", thinking: "low" }]);
  expect(leadCommand({ ...base, leadModel: { model: "m/lead", thinking: "high" } }, "@p")).toEqual(["omo", "--model", "m/lead", "--thinking", "high", "@p"]);
  expect(providerOf("opengateway/deepseek/x")).toBe("opengateway");
  expect(providerOf("bare-model")).toBeUndefined();
});

test("old lead controls are ignored and legacy arrays select only the first valid entry, warning once", async () => {
  const path = join(state.dir, "old-lead.json");
  const removed = ["leadEmergencyModels", "leadPrimaryRetryMin", "leadQuotaBusySwitchMin", "leadPrimaryReturnChecks"];
  await Bun.write(path, JSON.stringify({ ...Object.fromEntries(removed.map((key) => [key, 0])), leadModel: [null, " ", { model: " a/one ", thinking: "high" }, "b/two"], leadThinking: "low" }));
  const script = `const { loadConfig, leadModels } = await import(${JSON.stringify(join(import.meta.dir, "../src/config.ts"))});
    const a = await loadConfig(${JSON.stringify(path)});
    const b = await loadConfig(${JSON.stringify(path)});
    console.log(JSON.stringify({ models: leadModels(a), model: b.leadModel, leftover: ${JSON.stringify(removed)}.filter((key) => key in a || key in b) }));`;
  const p = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DORI_STATE_DIR: state.dir } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ models: [{ model: "a/one", thinking: "high" }], model: { model: "a/one", thinking: "high" }, leftover: [] });
  expect(err.split("\n").filter((line) => line.startsWith("CONFIG_KEYS_IGNORED "))).toHaveLength(1);
  expect(err.split("\n").filter((line) => line.startsWith("CONFIG_LEAD_CHAIN_REMOVED "))).toHaveLength(1);
});

test("legacy arrays with no usable entry fall back to the lane model", async () => {
  const path = join(state.dir, "empty-lead.json");
  await Bun.write(path, JSON.stringify({ leadModel: [null, " ", {}], defaultModel: "m/default", leadThinking: "low" }));
  expect(leadModels(await loadConfig(path, state.dir))).toEqual([{ model: "m/default", thinking: "low" }]);
});

test("placement defaults to local with no fallback", async () => {
  expect(defaultConfig("/home/ana").placement).toEqual({ defaultMachine: "local", fallback: [] });
  const path = join(state.dir, "placement-none.json");
  await Bun.write(path, JSON.stringify({ closeAfterMin: 7 }));
  expect((await loadConfig(path, "/home/ana")).placement).toEqual({ defaultMachine: "local", fallback: [] });
});

test("placement parses trimmed machines, does not read a workspaces table, and blank defaultMachine means local", async () => {
  const path = join(state.dir, "placement.json");
  await Bun.write(path, JSON.stringify({ placement: { defaultMachine: " big ", workspaces: { "/data/repos": " mini ", "acme/app": "", "*": 3 }, fallback: [" mini ", "big"] } }));
  expect((await loadConfig(path, "/home/ana")).placement).toEqual({ defaultMachine: "big", fallback: ["mini", "big"] });
  await Bun.write(path, JSON.stringify({ placement: { defaultMachine: "  " } }));
  expect((await loadConfig(path, "/home/ana")).placement).toEqual({ defaultMachine: "local", fallback: [] });
});

test("placement refuses a non-object and a malformed fallback", async () => {
  const path = join(state.dir, "placement-bad.json");
  for (const placement of ["big", ["big"], null]) {
    await Bun.write(path, JSON.stringify({ placement }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("placement must be an object");
  }
  for (const fallback of ["big", ["big", " "], [1]]) {
    await Bun.write(path, JSON.stringify({ placement: { fallback } }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("placement.fallback must be an array of machine names");
  }
});

test("placement.maxLanes maps trimmed machines to positive integers and refuses anything else", async () => {
  const path = join(state.dir, "placement-lanes.json");
  await Bun.write(path, JSON.stringify({ placement: { maxLanes: { local: 4, " mini ": 8 } } }));
  expect((await loadConfig(path, "/home/ana")).placement).toEqual({ defaultMachine: "local", fallback: [], maxLanes: { local: 4, mini: 8 } });
  for (const maxLanes of [4, [4], null, { local: 0 }, { local: 1.5 }, { local: "4" }, { " ": 4 }]) {
    await Bun.write(path, JSON.stringify({ placement: { maxLanes } }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("placement.maxLanes must map machine names to positive integers");
  }
});

test("a config written for Discord still loads: its Discord keys are ignored", async () => {
  const path = join(state.dir, "discord.json");
  await Bun.write(path, JSON.stringify({
    discord: { applicationId: "1", guildId: "2", ownerId: "3" }, discordChannels: ["111"], alertsChannel: "222", decisionsChannel: "333",
    platforms: ["discord", "toodo"], buttonHooks: { deploy: ["x"] }, threadCloseAfterHours: 24, autopilot: { threadChannel: "444" }, ownerLanguage: "Korean",
  }));
  const config = await loadConfig(path, "/home/ana");
  expect(config.ownerLanguage).toBe("Korean");
  for (const key of ["discord", "discordChannels", "alertsChannel", "decisionsChannel", "platforms", "buttonHooks", "threadCloseAfterHours"]) expect(key in config).toBe(false);
  expect("threadChannel" in config.autopilot).toBe(false);
});

test("guard thresholds and heavyKill are built in: file values, even malformed ones, are ignored", async () => {
  const path = join(state.dir, "crit.json");
  await Bun.write(path, JSON.stringify({ guard: { memFreeCritPct: 3 }, heavyKill: "qemu-system" }));
  const c = await loadConfig(path, "/home/ana");
  expect(c.guard).toEqual(defaultConfig("/home/ana").guard);
  expect(c.heavyKill).toEqual(["qemu-system", "emulator", "expo export"]);
});

test("runners.<label>.allowUnsandboxed loads per machine, legacy runner keys are dropped, and a bad shape is refused", async () => {
  const path = join(state.dir, "runners.json");
  await Bun.write(path, JSON.stringify({ runners: { listen: "0.0.0.0:7411", mini: { allowUnsandboxed: true }, box: {} } }));
  expect((await loadConfig(path, "/home/ana")).runners).toEqual({ mini: { allowUnsandboxed: true }, box: {} });
  for (const runners of [{ mini: { allowUnsandboxed: "yes" } }, { mini: true }, "mini"]) {
    await Bun.write(path, JSON.stringify({ runners }));
    await expect(loadConfig(path, "/home/ana")).rejects.toBeInstanceOf(TypeError);
  }
});

test("laneModelRefusal accepts provider/model ids and refuses unqualified ids and non-DeepSeek opengateway models", () => {
  for (const ok of ["anthropic-subscription/claude-opus-5-5", "chatgpt-subscription/gpt-6.1-sol", "opengateway/deepseek/deepseek-v4.1-flash-ultrafast"]) expect(laneModelRefusal(ok)).toBeUndefined();
  for (const bad of ["claude-opus-5-5", "anthropic-subscription/", "anthropic subscription/x"]) expect(laneModelRefusal(bad)?.[0]).toBe("LAUNCH_MODEL_UNQUALIFIED");
  for (const bad of ["opengateway/openai/gpt-6.1", "opengateway/anthropic/claude-opus-5-5"]) expect(laneModelRefusal(bad)?.[0]).toBe("LAUNCH_MODEL_PROVIDER");
});
