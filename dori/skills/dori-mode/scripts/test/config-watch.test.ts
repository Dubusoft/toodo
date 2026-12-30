import { afterEach, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { assignConfig, type DoriConfig, loadConfig } from "../src/config.ts";
import { type ConfigReload, configReloader, watchConfigFiles } from "../src/config-watch.ts";
import { withState } from "./fakes.ts";

const state = withState();
const stops: (() => void)[] = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

const write = (path: string, value: unknown): void => { writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };

const fixture = async (file: Record<string, unknown> = {}) => {
  const path = join(state.dir, "config.json");
  write(path, { ignorePanes: ["100"], stateDir: state.dir, ...file });
  const config = await loadConfig(path, "/home/ana");
  const events: [string, string][] = [];
  const logs: string[] = [];
  const reload = configReloader({
    path, current: () => config, apply: (patch) => { assignConfig(config, patch); },
    enqueue: (id, line) => { events.push([id, line]); }, log: (line) => { logs.push(line); },
    load: (p) => loadConfig(p, "/home/ana"),
  });
  return { path, config, events, logs, reload };
};

test("a valid edit applies live keys in place and reports restart-only keys without applying them", async () => {
  const f = await fixture();
  const held: DoriConfig = f.config;
  write(f.path, { ignorePanes: ["100", "200"], stateDir: join(state.dir, "moved"), githubIssueAuthors: ["ana"] });
  const result = await f.reload();
  expect(result).toEqual({ state: "applied", live: ["githubIssueAuthors", "ignorePanes"], restart: ["stateDir"] });
  expect(held.ignorePanes).toEqual(["100", "200"]);
  expect(held.githubIssueAuthors).toEqual(["ana"]);
  expect(held.stateDir).toBe(state.dir);
  expect(f.events.map(([, line]) => line.split(" ")[0])).toEqual(["CONFIG_RELOADED", "CONFIG_RELOAD_RESTART_NEEDED"]);
  expect(f.events[1]?.[1]).toContain("stateDir changed");
});

test("a stateDir change alone is restart-needed and says to restart the Toodo service", async () => {
  const f = await fixture();
  write(f.path, { ignorePanes: ["100"], stateDir: join(state.dir, "moved") });
  expect(await f.reload()).toEqual({ state: "applied", live: [], restart: ["stateDir"] });
  expect(f.events.map(([, line]) => line.split(" ")[0])).toEqual(["CONFIG_RELOAD_RESTART_NEEDED"]);
  expect(f.events[0]?.[1]).toEndWith("until the Toodo service restarts");
});

test("a retired githubApp is neither applied nor restart-needed, alone or beside a live edit", async () => {
  const f = await fixture();
  write(f.path, { ignorePanes: ["100"], stateDir: state.dir, githubApp: true });
  expect(await f.reload()).toEqual({ state: "applied", live: [], restart: [] });
  expect(f.events).toEqual([]);
  expect("githubApp" in f.config).toBe(false);
  write(f.path, { ignorePanes: ["100", "200"], stateDir: state.dir, githubApp: false });
  expect(await f.reload()).toEqual({ state: "applied", live: ["ignorePanes"], restart: [] });
  expect(f.config.ignorePanes).toEqual(["100", "200"]);
  expect("githubApp" in f.config).toBe(false);
  expect(f.events.map(([, line]) => line.split(" ")[0])).toEqual(["CONFIG_RELOADED"]);
});

test("an ownerLanguage change applies live and its reload line gives the lead the new language rule", async () => {
  const f = await fixture({ ownerLanguage: "Korean" });
  write(f.path, { ignorePanes: ["100"], stateDir: state.dir, ownerLanguage: "English" });
  expect(await f.reload()).toEqual({ state: "applied", live: ["ownerLanguage"], restart: [] });
  expect(f.config.ownerLanguage).toBe("English");
  expect(f.events.at(-1)?.[1]).toEndWith("; The owner's language is English (config ownerLanguage): write every reply, report and question to the owner in English, whatever language their message is in.");
  write(f.path, { ignorePanes: ["100"], stateDir: state.dir });
  await f.reload();
  expect(f.events.at(-1)?.[1]).toEndWith("; ownerLanguage is unset now: reply in the language the owner wrote in");
  write(f.path, { ignorePanes: ["100", "200"], stateDir: state.dir });
  await f.reload();
  expect(f.events.at(-1)?.[1]).toEndWith(`from ${f.path}`);
});

test("an unchanged file reports nothing, and the same content is reported under the same event id", async () => {
  const f = await fixture();
  expect(await f.reload()).toEqual({ state: "applied", live: [], restart: [] });
  expect(f.events).toEqual([]);
  write(f.path, "{ broken");
  await f.reload();
  await f.reload();
  expect(f.events).toHaveLength(2);
  expect(f.events[0]?.[0]).toBe(f.events[1]?.[0] ?? "");
});

test("an invalid edit keeps the last good config and warns: bad JSON, a wrong type, a missing file", async () => {
  const f = await fixture();
  const before = structuredClone(f.config);
  const cases: [() => void, string][] = [
    [() => { write(f.path, '{ "ignorePanes": ["100", '); }, "JSON"],
    [() => { write(f.path, { ignorePanes: "100", stateDir: state.dir }); }, "ignorePanes must be an array of strings"],
    [() => { write(f.path, { ignorePanes: ["100"], stateDir: state.dir, laneRules: "x" }); }, "laneRules must be an array of strings"],
    [() => { rmSync(f.path); }, "missing or empty"],
  ];
  for (const [edit, why] of cases) {
    edit();
    const result: ConfigReload = await f.reload();
    expect(result.state).toBe("invalid");
    expect(result.state === "invalid" ? result.detail : "").toContain(why);
  }
  expect(f.config).toEqual(before);
  expect(f.events.every(([id, line]) => id.startsWith("config-reload-invalid:") && line.startsWith("CONFIG_RELOAD_INVALID ") && line.endsWith("keeps the last good config"))).toBe(true);
  expect(f.logs).toHaveLength(4);
});

test("the watcher reloads after an in-place write and after an atomic rename", async () => {
  const f = await fixture();
  let next = Promise.withResolvers<ConfigReload>();
  const watched: string[] = [];
  let changed: (name: string) => void = () => {};
  stops.push(watchConfigFiles([f.path], async () => { const r = await f.reload(); next.resolve(r); }, {
    debounceMs: 20,
    pollMs: 60_000,
    subscribe: (dir, onChanged) => {
      watched.push(dir);
      changed = onChanged;
      return () => {};
    },
  }));
  expect(watched).toEqual([state.dir]);
  write(f.path, { ignorePanes: ["100", "200"], stateDir: state.dir });
  changed("config.json");
  expect(await next.promise).toEqual({ state: "applied", live: ["ignorePanes"], restart: [] });
  next = Promise.withResolvers<ConfigReload>();
  write(`${f.path}.tmp`, { ignorePanes: ["300"], stateDir: state.dir });
  renameSync(`${f.path}.tmp`, f.path);
  changed("config.json");
  expect((await next.promise).state).toBe("applied");
  expect(f.config.ignorePanes).toEqual(["300"]);
});

test("an edit made after the config was loaded and before the watch began applies without another edit", async () => {
  const f = await fixture();
  write(f.path, { ignorePanes: ["100", "200"], stateDir: state.dir });
  const reloaded = Promise.withResolvers<ConfigReload>();
  stops.push(watchConfigFiles([f.path], async () => { reloaded.resolve(await f.reload()); }, {
    debounceMs: 1, pollMs: 60_000, subscribe: () => () => {},
  }));
  expect(await reloaded.promise).toEqual({ state: "applied", live: ["ignorePanes"], restart: [] });
  expect(f.config.ignorePanes).toEqual(["100", "200"]);
});

test("a file whose directory cannot be watched is still picked up by the periodic check", async () => {
  const dir = join(state.dir, "later");
  const path = join(dir, "config.json");
  const logs: string[] = [];
  const seen = Promise.withResolvers<void>();
  stops.push(watchConfigFiles([path], async () => { seen.resolve(); }, { debounceMs: 1, pollMs: 25, log: (line) => { logs.push(line); } }));
  expect(logs[0]).toStartWith(`CONFIG_WATCH_FALLBACK ${dir}`);
  mkdirSync(dir);
  write(path, {});
  await seen.promise;
});
