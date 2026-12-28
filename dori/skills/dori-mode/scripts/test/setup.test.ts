import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readManagedPanes } from "../src/managed-panes.ts";
import type { Ran, Runner } from "../src/run.ts";
import { Repos, ReposError } from "../src/repos.ts";
import { DORI_CONFIG_KEYS } from "../src/config-keys.ts";
import { CONFIG_BACKUP_KEEP, CONFIG_REMOVALS_FILE, mergeConfig, unmanagedConfigBackups, type Prompter, renderTemplate, runSetup, saveConfig, type SetupDeps, SetupError, SETUP_KEYS_FILE, NOTIFY_UNIT, FAILURE_NOTIFY, BOOT_PREP } from "../src/setup.ts";
import { hostServices } from "../src/host-runtimes.ts";
import { CONFIG_SCHEMA_VERSION } from "../src/config-schema.ts";
import { type DoriConfig, leadCommand, loadConfig } from "../src/config.ts";
import { withState } from "./fakes.ts";

const TEMPLATES = join(import.meta.dir, "..", "templates");

type Host = { calls: string[][]; linger: boolean; presence?: { enabled: boolean; active: boolean } };

const fakeHost = (h: Host): Runner => async (argv) => {
  h.calls.push([...argv]);
  const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
  const [cmd, a1, a2] = argv;
  if (cmd === "loginctl" && a1 === "show-user") return ok(`Linger=${h.linger ? "yes" : "no"}`);
  if (cmd === "loginctl" && a1 === "enable-linger") {
    h.linger = true;
    return ok();
  }
  if (cmd === "systemctl" && a2 === "list-unit-files") return ok(h.presence ? `dori-presence.service ${h.presence.enabled ? "enabled" : "disabled"} enabled` : "");
  if (cmd === "systemctl" && a2 === "disable" && argv.includes("--now") && argv.includes("dori-presence.service") && h.presence) {
    h.presence.enabled = false;
    h.presence.active = false;
    return ok();
  }
  if (cmd === "systemctl") return ok();
  return { code: 127, out: "", err: `unexpected ${argv.join(" ")}` };
};

const defaults: Prompter = { ask: async (_, c) => c, secret: async () => "", confirm: async (_, f) => f };

let state: ReturnType<typeof withState>;
let host: Host;
let log: string[];

const deps = (patch: Partial<SetupDeps> = {}): SetupDeps => ({
  run: fakeHost(host),
  prompt: defaults,
  log: (l) => log.push(l),
  interactive: false,
  home: join(state.dir, "home"),
  user: "ana",
  configPath: join(state.dir, "home", ".toodo", "config.json"),
  envPath: join(state.dir, "home", ".toodo", "env"),
  unitDir: join(state.dir, "home", ".config", "systemd", "user"),
  templatesDir: TEMPLATES,
  bins: { dori: "/opt/bun/bin/dori", hc: "/opt/hc/bin/hc", shell: "/bin/zsh" },
  githubSignIns: async () => [],
  ...patch,
});

beforeEach(() => {
  state = withState();
  host = { calls: [], linger: false };
  log = [];
});
afterEach(() => state.done());

const mode = (p: string) => statSync(p).mode & 0o777;
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;

test("mergeConfig keeps unknown keys and their order, and saveConfig skips a write when nothing changed", () => {
  const path = join(state.dir, "config.json");
  const existing = { custom: { x: 1 }, defaultModel: "a/b", hooks: { threadReply: ["x"] } };
  writeFileSync(path, JSON.stringify(existing));
  const next = mergeConfig(existing, { defaultModel: "c/d", ignorePanes: ["p1"], stateDir: undefined });
  expect(Object.keys(next)).toEqual(["custom", "defaultModel", "hooks", "ignorePanes"]);
  expect(next.custom).toEqual({ x: 1 });
  expect(saveConfig(path, existing, next)).toBe(true);
  expect(mode(path)).toBe(0o600);
  expect(saveConfig(path, next, mergeConfig(next, { defaultModel: "c/d" }))).toBe(false);
  expect(readJson(path)).toEqual(next);
});

test("saveConfig keeps only the newest scheme backups and never deletes hand-made ones", () => {
  const path = join(state.dir, "config.json");
  const stamps = ["20261201T000000Z", "20261201T000000Z-1", "20261201T000000Z-2", "20261202T000000Z", "20261203T000000Z"];
  for (const s of stamps) writeFileSync(`${path}.${s}.bak`, "{}");
  const handMade = `${path}.bak-dori-link-20261203`;
  writeFileSync(handMade, "{}");
  writeFileSync(path, JSON.stringify({ a: 1 }));
  const lines: string[] = [];
  expect(saveConfig(path, { a: 1 }, { a: 2 }, (l) => lines.push(l))).toBe(true);
  const left = readdirSync(state.dir).filter((n) => n.startsWith("config.json.")).sort();
  expect(CONFIG_BACKUP_KEEP).toBe(3);
  expect(left).toHaveLength(4);
  expect(left).toContain("config.json.bak-dori-link-20261203");
  expect(left).toContain("config.json.20261202T000000Z.bak");
  expect(left).toContain("config.json.20261203T000000Z.bak");
  expect(left.filter((n) => /^config\.json\.\d{8}T\d{6}Z(-\d+)?\.bak$/.test(n))).toHaveLength(3);
  expect(lines.filter((l) => l.startsWith("SETUP_CONFIG_BACKUP_REMOVED "))).toHaveLength(3);
  expect(unmanagedConfigBackups(path)).toEqual([handMade]);
});

test("templates render with no placeholder left and no host-specific path, and a missing value is an error", () => {
  const values = { HOME: "/home/ana", PATH: "/usr/bin", SHELL: "/bin/zsh", DORI_BIN: "/x/dori", HC_BIN: "/x/hc", ENV_FILE: "/home/ana/.dori/env", CONFIG: "/home/ana/.dori/config.json", WORK_DIR: "/home/ana/code", BOOT_PREP: "/home/ana/.dori/dori-boot-prep.sh", FAILURE_NOTIFY: "/home/ana/.dori/dori-failure-notify.sh" };
  for (const name of readdirSync(TEMPLATES)) {
    const text = readFileSync(join(TEMPLATES, name), "utf8");
    // The Linux and macOS lane sandboxes name /data on purpose as a bound read-only directory.
    expect(text).not.toMatch(name.startsWith("lane-sandbox") ? /\/home\/ubuntu/ : /\/home\/ubuntu|\/data\b/);
    const out = renderTemplate(text, values);
    expect(out).not.toContain("{{");
  }
  expect(renderTemplate(readFileSync(join(TEMPLATES, "dori-supervisor.service"), "utf8"), values)).toContain("ExecStartPre=/home/ana/.dori/dori-boot-prep.sh\nExecStart=/x/dori supervise");
  expect(() => renderTemplate("X={{NOPE}}", values)).toThrow(SetupError);
});

test("the supervisor unit has a watchdog, a start limit and an OnFailure owner alert that runs dori send", () => {
  const values = { HOME: "/home/ana", PATH: "/usr/bin", SHELL: "/bin/zsh", DORI_BIN: "/x/dori", HC_BIN: "/x/hc", ENV_FILE: "/home/ana/.dori/env", CONFIG: "/home/ana/.dori/config.json", WORK_DIR: "/home/ana/code", BOOT_PREP: "/home/ana/.dori/dori-boot-prep.sh", FAILURE_NOTIFY: "/home/ana/.dori/dori-failure-notify.sh" };
  const unit = renderTemplate(readFileSync(join(TEMPLATES, "dori-supervisor.service"), "utf8"), values);
  const section = (name: string) => unit.split(/^\[/m).find((s) => s.startsWith(`${name}]`)) ?? "";
  for (const line of ["StartLimitIntervalSec=600", "StartLimitBurst=5", "OnFailure=dori-failure-notify@%n.service"]) expect(section("Unit")).toContain(`${line}\n`);
  for (const line of ["Type=notify", "NotifyAccess=all", "WatchdogSec=300", "Restart=always"]) expect(section("Service")).toContain(`${line}\n`);
  const notify = renderTemplate(readFileSync(join(TEMPLATES, NOTIFY_UNIT), "utf8"), values);
  expect(notify).toContain("ExecStart=/home/ana/.dori/dori-failure-notify.sh %i\n");
  expect(notify).not.toContain("[Install]");
  const script = renderTemplate(readFileSync(join(TEMPLATES, FAILURE_NOTIFY), "utf8"), values);
  expect(script.trimEnd().split("\n").at(-1)).toBe('exec timeout 60 "/x/dori" send --to alerts --text "$text"');
});

test("autostart writes the notify unit and an executable notify script but enables only the main units", async () => {
  const d = deps();
  expect(await runSetup(d, { autostart: true })).toBe(0);
  expect(mode(join(d.home, ".toodo", FAILURE_NOTIFY))).toBe(0o755);
  expect(existsSync(join(d.unitDir, NOTIFY_UNIT))).toBe(true);
  const enable = host.calls.find((c) => c[0] === "systemctl" && c[2] === "enable");
  expect(enable).toEqual(["systemctl", "--user", "enable", ...hostServices()]);
});

test("autostart installs and starts hc-core, writes the boot prep from its template and leaves a leftover herdr unit untouched", async () => {
  const d = deps();
  await Bun.write(join(d.unitDir, "herdr-server.service"), "old unit\n");
  expect(await runSetup(d, { autostart: true })).toBe(0);
  expect(readdirSync(d.unitDir).sort()).toEqual(["dori-failure-notify@.service", "dori-supervisor.service", "hc-core.service", "herdr-server.service"]);
  expect(readFileSync(join(d.unitDir, "herdr-server.service"), "utf8")).toBe("old unit\n");
  const unit = readFileSync(join(d.unitDir, "hc-core.service"), "utf8");
  expect(unit).toContain("ExecStart=/opt/hc/bin/hc server start\n");
  expect(unit).toMatch(/^Environment=PATH=\/opt\/bun\/bin:\/opt\/hc\/bin:/m);
  expect(unit).not.toMatch(/@\w+@/);
  expect(readFileSync(join(d.home, ".toodo", BOOT_PREP), "utf8")).toBe(readFileSync(join(TEMPLATES, BOOT_PREP), "utf8"));
  expect(host.calls.filter((c) => c[0] === "systemctl" && (c[2] === "enable" || c[2] === "start")).map((c) => c.join(" "))).toEqual([
    "systemctl --user enable hc-core.service dori-supervisor.service",
    "systemctl --user start hc-core.service",
  ]);
  expect(log).toContain("SETUP start them now with: systemctl --user start dori-supervisor.service");
  expect(log.at(-1)).toBe("SETUP_DONE");
});

test("autostart without hc on PATH stops before writing any unit", async () => {
  const d = deps({ bins: { dori: "/opt/bun/bin/dori", shell: "/bin/zsh" } });
  await expect(runSetup(d, { autostart: true })).rejects.toThrow("hc is not on PATH");
  expect(existsSync(d.unitDir)).toBe(false);
});

test("non-interactive setup writes config and units, and a second run leaves the config unchanged", async () => {
  const d = deps();
  await Bun.write(d.configPath, JSON.stringify({ custom: "keep me", hooks: { threadReply: ["notify", "{text}"] } }));
  await Bun.write(join(d.home, ".dori", "state", CONFIG_REMOVALS_FILE), JSON.stringify(["custom"]));
  const code = await runSetup(d, { cwd: "~/code", autostart: true });
  expect(code).toBe(0);

  expect(existsSync(d.envPath)).toBe(false);
  const cfg = readJson(d.configPath);
  expect(cfg).not.toHaveProperty("custom");
  expect(cfg).toMatchObject({ hooks: { threadReply: ["notify", "{text}"] }, leadCwd: "~/code" });
  // The state directory is a code default: setup writes it only when given.
  expect(cfg).not.toHaveProperty("stateDir");
  expect(cfg).not.toHaveProperty("leadPane");
  expect(cfg).not.toHaveProperty("laneWorkspace");
  // The supervisor creates and records the lead's hc terminal; setup opens none.
  expect(readManagedPanes(join(d.home, ".dori", "state"))).toEqual({});

  expect(readdirSync(d.unitDir).sort()).toEqual(["dori-failure-notify@.service", "dori-supervisor.service", "hc-core.service"]);
  const boot = join(d.home, ".toodo", "dori-boot-prep.sh");
  expect(mode(boot)).toBe(0o755);
  expect(readFileSync(join(d.unitDir, "dori-supervisor.service"), "utf8")).toContain(`EnvironmentFile=${d.envPath}`);
  const system = host.calls.map((c) => c.join(" "));
  expect(system).toEqual(["loginctl show-user ana --property=Linger", "loginctl enable-linger ana", "systemctl --user daemon-reload", "systemctl --user list-unit-files dori-presence.service --no-legend --no-pager", "systemctl --user enable hc-core.service dori-supervisor.service", "systemctl --user start hc-core.service"]);
  expect(log.at(-1)).toBe("SETUP_DONE");

  const before = { cfg: readFileSync(d.configPath, "utf8"), cfgMtime: statSync(d.configPath).mtimeMs };
  host.calls = [];
  log = [];
  expect(await runSetup(d, { autostart: true })).toBe(0);
  expect(readFileSync(d.configPath, "utf8")).toBe(before.cfg);
  expect(statSync(d.configPath).mtimeMs).toBe(before.cfgMtime);
  expect(existsSync(d.envPath)).toBe(false);
  expect(host.calls.some((c) => c[1] === "enable-linger")).toBe(false);
  expect(log).toContain("SETUP config unchanged: " + d.configPath);
});

test("a leadModel fallback chain in the config is kept by setup and never asked about", async () => {
  const d = deps();
  const chain = ["anthropic-subscription/claude-opus-5-5", { model: "opengateway/deepseek/deepseek-v4.1-flash-ultrafast", thinking: "high" }];
  await Bun.write(d.configPath, JSON.stringify({ leadModel: chain }));
  const asked: string[] = [];
  const ask = d.prompt.ask;
  expect(await runSetup({ ...d, interactive: true, prompt: { ...d.prompt, ask: async (q, def) => { asked.push(q); return ask(q, def); } } }, { advanced: true, cwd: "~/code" })).toBe(0);
  expect(readJson(d.configPath).leadModel).toEqual(chain);
  expect(asked.some((q) => q.startsWith("State directory"))).toBe(false);
  expect(asked.some((q) => q.startsWith("Lead model"))).toBe(false);
});

test("a missing leadCwd, stateDir and unit dir are created, the rendered files hold no host path, and a rerun creates nothing", async () => {
  const d = deps();
  const cwd = join(state.dir, "home", "work", "deep");
  const stateDir = join(state.dir, "home", "st");
  expect(await runSetup(d, { cwd, stateDir, autostart: true })).toBe(0);
  for (const dir of [cwd, stateDir, d.unitDir]) {
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(log).toContain(`SETUP created ${dir}`);
  }
  expect(readFileSync(join(d.unitDir, "dori-supervisor.service"), "utf8")).toContain(`WorkingDirectory=${cwd}\n`);
  for (const f of [...hostServices().map((u) => join(d.unitDir, u)), join(d.home, ".toodo", "dori-boot-prep.sh")]) expect(readFileSync(f, "utf8").split(state.dir).join("<TMP>")).not.toMatch(/\/home\/ubuntu|\/data\b/);
  log = [];
  expect(await runSetup(d, { autostart: true })).toBe(0);
  expect(log.some((l) => l.startsWith("SETUP created"))).toBe(false);
});

test("setup persists optional repo answers and rereads the chosen state directory on rerun", async () => {
  const currents: string[] = [];
  let answer: string | undefined = " Owner/Repo, OTHER/Repo owner/repo ";
  const prompt: Prompter = {
    ...defaults,
    ask: async (q, current) => {
      if (!q.startsWith("GitHub repos")) return current;
      currents.push(current);
      return answer ?? current;
    },
  };
  const d = deps({ prompt, interactive: true });
  const stateDir = "~/custom-state";
  expect(await runSetup(d, { stateDir, advanced: true })).toBe(0);
  const repos = new Repos(join(d.home, "custom-state"));
  expect(repos.list()).toEqual(["owner/repo", "other/repo"]);
  repos.add("external/change");
  answer = undefined;
  expect(await runSetup(d, { advanced: true })).toBe(0);
  expect(currents).toEqual(["", "owner/repo,other/repo,external/change"]);
  expect(repos.list()).toEqual(["owner/repo", "other/repo", "external/change"]);
});

test("a blank optional repo answer persists an empty list", async () => {
  const d = deps();
  expect(await runSetup(d, { advanced: true })).toBe(0);
  const dir = join(d.home, ".toodo", "state");
  expect(existsSync(join(dir, "github-repos.json"))).toBe(true);
  expect(new Repos(dir).list()).toEqual([]);
});

test("invalid setup repo input leaves the stored list and config intact", async () => {
  const d = deps();
  expect(await runSetup(d)).toBe(0);
  const repos = new Repos(join(d.home, ".dori", "state"));
  repos.add("keep/repo");
  const before = readFileSync(d.configPath, "utf8");
  const prompt: Prompter = { ...defaults, ask: async (q, current) => q.startsWith("GitHub repos") ? "https://github.com/owner/repo" : current };
  await expect(runSetup({ ...d, prompt }, { advanced: true })).rejects.toThrow(ReposError);
  expect(repos.list()).toEqual(["keep/repo"]);
  expect(readFileSync(d.configPath, "utf8")).toBe(before);
});

test("issue authors are optional, saved lowercased as githubIssueAuthors, kept on rerun, and validated", async () => {
  const d = deps();
  expect(await runSetup(d)).toBe(0);
  expect("githubIssueAuthors" in readJson(d.configPath)).toBe(false);
  expect(await runSetup(d, { issueAuthors: ["Octo-Owner", "octo-alt"] })).toBe(0);
  expect(readJson(d.configPath).githubIssueAuthors).toEqual(["octo-owner", "octo-alt"]);
  expect(await runSetup(d, {})).toBe(0);
  expect(readJson(d.configPath).githubIssueAuthors).toEqual(["octo-owner", "octo-alt"]);
  const before = readFileSync(d.configPath, "utf8");
  await expect(runSetup(d, { issueAuthors: ["bad_login"] })).rejects.toThrow(SetupError);
  expect(readFileSync(d.configPath, "utf8")).toBe(before);
});

test("with --advanced each system step asks first: declining linger and enable runs neither", async () => {
  const answers: Record<string, boolean> = {};
  const prompt: Prompter = {
    ...defaults,
    confirm: async (q, f) => {
      if (q.includes("linger")) return (answers.linger = false);
      if (q.includes("Enable the units")) return (answers.enable = false);
      return q.startsWith("Start hc") ? true : f;
    },
  };
  const d = deps({ prompt, interactive: true });
  expect(await runSetup(d, { advanced: true })).toBe(0);
  expect(answers).toEqual({ linger: false, enable: false });
  const system = host.calls.map((c) => c.join(" "));
  expect(system).toEqual(["loginctl show-user ana --property=Linger", "systemctl --user daemon-reload", "systemctl --user list-unit-files dori-presence.service --no-legend --no-pager", "systemctl --user start hc-core.service"]);
});

test.each([true, false])("legacy presence migration accepted=%s respects confirmation and preserves the unit file", async (accepted) => {
  // Given an installed and running legacy unit, with an explicit migration answer.
  host.presence = { enabled: true, active: true };
  const migration = ["systemctl", "--user", "disable", "--now", "dori-presence.service"];
  const confirmations: boolean[] = [];
  const normal = fakeHost(host);
  const d = deps({
    interactive: true,
    prompt: {
      ...defaults,
      confirm: async (q, fallback) => {
        if (!q.startsWith("Disable and stop the legacy presence unit?")) return fallback;
        expect(q).toContain(migration.join(" "));
        confirmations.push(accepted);
        return accepted;
      },
    },
    run: async (argv) => {
      if (argv[2] === "disable") expect(confirmations).toEqual([true]);
      return normal(argv);
    },
  });
  const legacyPath = join(d.unitDir, "dori-presence.service");
  const legacyContent = "[Service]\nExecStart=/old/dori presence discord\n";
  await Bun.write(legacyPath, legacyContent);

  // When setup migrates this installation.
  const code = await runSetup(d, { autostart: true, advanced: true });

  // Then only an accepted migration disables and stops presence, without deleting it.
  expect(code).toBe(0);
  expect(confirmations).toEqual([accepted]);
  expect(host.calls.filter((c) => c[2] === "disable")).toEqual(accepted ? [migration] : []);
  expect(host.presence).toEqual({ enabled: !accepted, active: !accepted });
  expect(readFileSync(legacyPath, "utf8")).toBe(legacyContent);
  expect(host.calls.filter((c) => c[2] === "enable")).toEqual([["systemctl", "--user", "enable", "hc-core.service", "dori-supervisor.service"]]);
});

test("non-interactive autostart migrates a legacy unit found outside the output directory", async () => {
  // Given a systemd-visible legacy unit and the same default confirmations as --yes.
  host.presence = { enabled: true, active: true };
  const d = deps();
  expect(existsSync(join(d.unitDir, "dori-presence.service"))).toBe(false);

  // When autostart is explicitly requested.
  const code = await runSetup(d, { autostart: true });

  // Then the legacy process stops and only the supervised units are installed.
  expect(code).toBe(0);
  expect(host.presence).toEqual({ enabled: false, active: false });
  expect(readdirSync(d.unitDir).sort()).toEqual(["dori-failure-notify@.service", "dori-supervisor.service", "hc-core.service"]);
});

test.each(["list-unit-files", "disable", "daemon-reload", "enable"])("autostart reports a failed systemctl %s step", async (failedStep) => {
  // Given an installed legacy unit and one failed external operation.
  host.presence = { enabled: true, active: true };
  const normal = fakeHost(host);
  const failed: string[][] = [];
  const d = deps({
    run: async (argv) => {
      if (argv[0] === "systemctl" && argv[2] === failedStep) {
        host.calls.push([...argv]);
        failed.push([...argv]);
        return { code: 5, out: "", err: "EACCES" };
      }
      return normal(argv);
    },
  });

  // When setup attempts autostart.
  const code = await runSetup(d, { autostart: true });

  // Then it reports the failed command and returns the existing partial-failure code.
  expect(code).toBe(2);
  expect(failed).toHaveLength(1);
  expect(log.filter((l) => l.startsWith("SETUP FAILED (5): ")).map((l) => l.slice("SETUP FAILED (5): ".length)))
    .toEqual(failed.map((argv) => `${argv.join(" ")}: EACCES`));
  expect(log.at(-1)?.split(": ").at(-1)).toBe("systemctl");
  if (failedStep === "list-unit-files" || failedStep === "disable") {
    expect(host.presence).toEqual({ enabled: true, active: true });
  }
  if (failedStep === "list-unit-files") expect(host.calls.some((c) => c[2] === "enable")).toBe(false);
});

const recording = (answers: Record<string, string> = {}): { prompt: Prompter; asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    prompt: { ...defaults, ask: async (q, current) => { asked.push(q); return answers[q.split(" ")[0] ?? ""] ?? current; } },
  };
};

test("--set values are applied as given and never asked", async () => {
  const { prompt, asked } = recording();
  const d = deps({ prompt, interactive: true });
  expect(await runSetup(d, { advanced: true, patch: { defaultModel: "x/y", leadThinking: "high" } })).toBe(0);
  expect(readJson(d.configPath)).toMatchObject({ defaultModel: "x/y", leadThinking: "high" });
  expect(asked.some((q) => q.startsWith("Default model") || q.startsWith("leadThinking"))).toBe(false);
  expect(log).toContain("SETUP_KEY_SET defaultModel");
  expect(log).toContain("SETUP_KEY_SET leadThinking");
});

const everyQuestion = (): { prompt: Prompter; asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    prompt: {
      ask: async (q, current) => { asked.push(q.split(" (")[0] ?? q); return current; },
      secret: async (q) => { asked.push(q); return ""; },
      confirm: async (q, fallback) => { asked.push(q.split("\n")[0] ?? q); return fallback; },
    },
  };
};

test("a first interactive setup asks two questions, records every key as settled, and --advanced asks the rest", async () => {
  const fresh = everyQuestion();
  expect(await runSetup(deps({ prompt: fresh.prompt, interactive: true }))).toBe(0);
  expect(fresh.asked).toEqual([
    "Start work automatically when a watched GitHub repo gets a new issue?",
    "Start hc and the supervisor automatically at boot (systemd user units)?",
  ]);
  const seen = JSON.parse(readFileSync(join(state.dir, "home", ".toodo", "state", SETUP_KEYS_FILE), "utf8")) as string[];
  expect(seen).toEqual(DORI_CONFIG_KEYS.map((s) => s.key).sort());

  const advanced = everyQuestion();
  expect(await runSetup(deps({ prompt: advanced.prompt, interactive: true }), { advanced: true })).toBe(0);
  for (const q of ["Default model for lanes", "Lead model [optional]", "GitHub repos to watch", "Edit the other optional keys too?"]) {
    expect(advanced.asked.some((a) => a.startsWith(q))).toBe(true);
  }
  // The fixed keys are code defaults: never asked, not even with --advanced.
  for (const q of ["Working directory of the lead session", "State directory", "stateDir", "leadCwd", "worktreeRoot"]) {
    expect(advanced.asked.some((a) => a.startsWith(q))).toBe(false);
  }
});

test("answering yes to issue auto-start asks the logins and repos; no clears the logins", async () => {
  const d = deps({ interactive: true, prompt: { ...defaults, confirm: async (q, f) => q.startsWith("Start work automatically") ? true : f, ask: async (q, current) => q.startsWith("GitHub accounts") ? "Octo" : q.startsWith("GitHub repos") ? "o/r" : current } });
  expect(await runSetup(d)).toBe(0);
  expect(readJson(d.configPath).githubIssueAuthors).toEqual(["octo"]);
  expect(new Repos(join(d.home, ".toodo", "state")).list()).toEqual(["o/r"]);
  const off = deps({ interactive: true, prompt: { ...defaults, confirm: async (q, f) => q.startsWith("Start work automatically") ? false : f } });
  expect(await runSetup(off, {})).toBe(0);
  expect(readJson(d.configPath).githubIssueAuthors).toEqual([]);
  expect(new Repos(join(d.home, ".toodo", "state")).list()).toEqual(["o/r"]);
});

const backups = (configPath: string): string[] =>
  readdirSync(join(configPath, "..")).flatMap((f) => {
    const m = /^config\.json\.(\d{8}T\d{6}Z)(?:-(\d+))?\.bak$/.exec(f);
    return m ? [{ f, key: `${m[1]}:${(m[2] ?? "0").padStart(4, "0")}` }] : [];
  }).sort((a, b) => a.key.localeCompare(b.key)).map(({ f }) => join(configPath, "..", f));

test("keys config.json no longer reads are warned about and kept once, then removed, each write after a timestamped backup", async () => {
  const d = deps();
  const before = JSON.stringify({ memoryCheck: true, hooks: { threadReply: ["x"], threadDone: ["y"] }, laneSandbox: { default: ["sb"] }, placement: { defaultMachine: "mini", workspaces: { "*": "mini" } } });
  await Bun.write(d.configPath, before);
  const obsolete = ["memoryCheck", "hooks.threadDone", "laneSandbox.default", "placement.workspaces"];
  expect(await runSetup(d)).toBe(0);
  const first = readJson(d.configPath);
  expect(first).toMatchObject({ schemaVersion: CONFIG_SCHEMA_VERSION, memoryCheck: true, hooks: { threadReply: ["x"], threadDone: ["y"] }, laneSandbox: { default: ["sb"] }, placement: { defaultMachine: "mini", workspaces: { "*": "mini" } } });
  for (const key of obsolete) expect(log.some((l) => l.startsWith(`SETUP_KEY_REMOVAL_PENDING ${key} (`))).toBe(true);
  expect(log.some((l) => l.startsWith("SETUP_KEY_REMOVED "))).toBe(false);
  const [bak] = backups(d.configPath);
  expect(readFileSync(bak!, "utf8")).toBe(before);
  expect(mode(bak!)).toBe(0o600);
  expect(log).toContain(`SETUP_CONFIG_BACKUP ${bak}`);

  log = [];
  const warned = readFileSync(d.configPath, "utf8");
  expect(await runSetup(d)).toBe(0);
  const cfg = readJson(d.configPath);
  expect(cfg).not.toHaveProperty("memoryCheck");
  expect(cfg.hooks).toEqual({ threadReply: ["x"] });
  expect(cfg.laneSandbox).toEqual({});
  expect(cfg.placement).toEqual({ defaultMachine: "mini" });
  for (const key of obsolete) expect(log.some((l) => l.startsWith(`SETUP_KEY_REMOVED ${key} (`))).toBe(true);
  const all = backups(d.configPath);
  expect(all).toHaveLength(2);
  expect(readFileSync(all[0]!, "utf8")).toBe(before);
  expect(readFileSync(all[1]!, "utf8")).toBe(warned);
  expect(JSON.parse(readFileSync(join(d.home, ".toodo", "state", CONFIG_REMOVALS_FILE), "utf8"))).toEqual([]);
});

test("a config with a newer schemaVersion is refused before anything is written", async () => {
  const d = deps();
  const before = JSON.stringify({ schemaVersion: CONFIG_SCHEMA_VERSION + 1, futureKey: { a: 1 }, defaultModel: "a/b" });
  await Bun.write(d.configPath, before);
  for (const input of [{ migrate: true }, {}]) {
    await expect(runSetup(d, input)).rejects.toThrow(SetupError);
    expect(readFileSync(d.configPath, "utf8")).toBe(before);
  }
  expect(backups(d.configPath)).toEqual([]);
  expect(existsSync(join(d.home, ".dori", "state", CONFIG_REMOVALS_FILE))).toBe(false);
});

test("migrate from schema 9 removes every Discord setting in one run and does not report it again", async () => {
  const d = deps();
  const retained = { defaultModel: "a/b", leadCwd: "~", stateDir: "~/state", ownerLanguage: "English" };
  const discordSettings = {
    discord: { ownerId: "legacy-owner" },
    discordChannels: ["legacy-main"],
    alertsChannel: "legacy-alerts",
    decisionsChannel: "legacy-decisions",
    platforms: ["discord"],
    buttonHooks: {},
    threadCloseAfterHours: 24,
  };
  const retiredKeys = [...Object.keys(discordSettings), "autopilot.threadChannel"].sort();
  const before = JSON.stringify({
    schemaVersion: 9, ...retained, ...discordSettings, autopilot: { threadChannel: "legacy-threads", tickSec: 120 },
  });
  await Bun.write(d.configPath, before);

  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readJson(d.configPath)).toEqual({ schemaVersion: CONFIG_SCHEMA_VERSION, ...retained, autopilot: { tickSec: 120 } });
  expect(log.flatMap((line) => /^SETUP_KEY_REMOVED (\S+) \(/.exec(line)?.[1] ?? []).sort()).toEqual(retiredKeys);
  expect(log.filter((line) => line.startsWith("SETUP_KEY_REMOVAL_PENDING "))).toEqual([]);
  expect(backups(d.configPath).map((path) => readFileSync(path, "utf8"))).toEqual([before]);

  log = [];
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(log).toEqual([`SETUP config unchanged: ${d.configPath}`, "SETUP_MIGRATE_DONE"]);
});

test("migrate removes autopilot.mode (any value) at once with one warning; a second migrate says nothing of it", async () => {
  const core = { defaultModel: "a/b", leadCwd: "~", stateDir: "~/.dori/state" };
  for (const mode of ["on", "shadow", "off"]) {
    const d = deps({ home: join(state.dir, mode), configPath: join(state.dir, mode, "config.json") });
    log = [];
    await Bun.write(d.configPath, JSON.stringify({ schemaVersion: 6, ...core, autopilot: { mode, tickSec: 120 } }));
    expect(await runSetup(d, { migrate: true })).toBe(0);
    expect(readJson(d.configPath)).toMatchObject({ schemaVersion: CONFIG_SCHEMA_VERSION, autopilot: { tickSec: 120 } });
    expect(readJson(d.configPath).autopilot).toEqual({ tickSec: 120 });
    expect(log.filter((l) => l.startsWith("SETUP_KEY_REMOVED autopilot.mode ("))).toHaveLength(1);
    expect(log.some((l) => l.startsWith("SETUP_KEY_REMOVAL_PENDING autopilot"))).toBe(false);
    log = [];
    expect(await runSetup(d, { migrate: true })).toBe(0);
    expect(log.some((l) => l.includes("autopilot.mode"))).toBe(false);
    expect(readJson(d.configPath).autopilot).toEqual({ tickSec: 120 });
  }
});

test("a pre-v2 config without worktreeRoot gets its old default written; a set value and a new file are left alone", async () => {
  const d = deps();
  const core = { defaultModel: "a/b", defaultCwd: "~", stateDir: "~/.dori/state" };
  await Bun.write(d.configPath, JSON.stringify({ schemaVersion: 1, ...core }));
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readJson(d.configPath)).toMatchObject({ schemaVersion: CONFIG_SCHEMA_VERSION, worktreeRoot: "/data/repos/worktrees" });
  expect(log.some((l) => l.startsWith("SETUP_KEY_SET worktreeRoot ("))).toBe(true);

  await Bun.write(d.configPath, JSON.stringify({ worktreeRoot: "/srv/worktrees", ...core }));
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readJson(d.configPath).worktreeRoot).toBe("/srv/worktrees");

  const fresh = deps({ home: join(state.dir, "fresh"), configPath: join(state.dir, "fresh", "config.json") });
  expect(await runSetup(fresh)).toBe(0);
  expect(readJson(fresh.configPath)).not.toHaveProperty("worktreeRoot");
});

test("a current config that needs no change is neither written nor backed up", async () => {
  const d = deps();
  const text = `${JSON.stringify({ schemaVersion: CONFIG_SCHEMA_VERSION, defaultModel: "a/b", leadCwd: "~", stateDir: "~/.dori/state" }, null, 2)}\n`;
  await Bun.write(d.configPath, text);
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readFileSync(d.configPath, "utf8")).toBe(text);
  expect(backups(d.configPath)).toEqual([]);
  expect(log).toContain(`SETUP config unchanged: ${d.configPath}`);
});

/** A home with the Toodo root's layout marker, so the path defaults are <home>/.toodo's. */
const markedHome = (d: SetupDeps): string => {
  const root = join(d.home, ".toodo");
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, ".layout"), "");
  return root;
};

/** What a config resolves to, minus the keys whose presence alone differs once a no-op value is removed. */
const effective = (c: DoriConfig) => {
  const { leadModel: _model, leadThinking: _thinking, review, ...rest } = c;
  return { ...rest, reviewedRepos: review?.repos ?? [], lead: leadCommand(c, "PROMPT") };
};

test("migrate to 11 removes the values equal to the built-in default or with no effect, and the config resolves the same", async () => {
  const d = deps();
  const root = markedHome(d);
  const model = "anthropic-subscription/claude-opus-5-5";
  const agentCommand = ["omo", "--model", "{model}", "--thinking", "medium", "{prompt}"];
  const deploy = { argv: ["deploy"], secrets: ["DEPLOY_TOKEN"], lanes: ["*"] };
  const before = {
    schemaVersion: 10, stateDir: "~/.toodo/state", leadCwd: "~/.toodo/dori", worktreeRoot: join(root, "worktree"),
    agentCommand, defaultModel: model, leadModel: model, leadThinking: "medium", ownerLanguage: "Korean",
    review: { repos: [] }, secretCommands: { deploy: { ...deploy, repos: [] } },
  };
  await Bun.write(d.configPath, JSON.stringify(before));
  const copy = join(state.dir, "before.json");
  await Bun.write(copy, JSON.stringify(before));

  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readJson(d.configPath)).toEqual({ schemaVersion: 11, agentCommand, defaultModel: model, ownerLanguage: "Korean", secretCommands: { deploy } });
  expect(log.flatMap((line) => /^SETUP_KEY_REMOVED (\S+) \(/.exec(line)?.[1] ?? []).sort())
    .toEqual(["leadCwd", "leadModel", "leadThinking", "review", "secretCommands.deploy.repos", "stateDir", "worktreeRoot"]);
  expect(effective(await loadConfig(d.configPath, d.home))).toEqual(effective(await loadConfig(copy, d.home)));
  expect(leadCommand(await loadConfig(d.configPath, d.home), "PROMPT")).toEqual(["omo", "--model", model, "--thinking", "medium", "PROMPT"]);
});

test("migrate to 11 keeps every value that differs from the default, and leaves a file already at 11 alone", async () => {
  const d = deps();
  markedHome(d);
  const kept = {
    stateDir: "~/state", leadCwd: "~/.toodo/lead", worktreeRoot: "~/.toodo/worktree",
    agentCommand: ["omo", "--model", "{model}", "--thinking=medium", "{prompt}"], defaultModel: "a/b", leadModel: "c/d", leadThinking: "high",
    review: { repos: ["o/r"] }, secretCommands: { deploy: { argv: ["deploy"], secrets: [], lanes: ["*"], repos: ["o/r"] } },
  };
  await Bun.write(d.configPath, JSON.stringify({ schemaVersion: 10, ...kept }));
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readJson(d.configPath)).toEqual({ schemaVersion: 11, ...kept });
  expect(log.filter((line) => line.startsWith("SETUP_KEY_REMOVED "))).toEqual([]);

  const current = `${JSON.stringify({ schemaVersion: 11, stateDir: "~/.toodo/state", leadModel: "a/b", defaultModel: "a/b", review: { repos: [] } }, null, 2)}\n`;
  await Bun.write(d.configPath, current);
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readFileSync(d.configPath, "utf8")).toBe(current);
});

test("legacy pane keys are migrated into state before they are removed from the config", async () => {
  const d = deps();
  await Bun.write(d.configPath, JSON.stringify({ leadPane: "p9", laneWorkspace: "w9" }));
  expect(await runSetup(d)).toBe(0);
  expect(readManagedPanes(join(d.home, ".toodo", "state"))).toEqual({ leadPane: "p9", migrated: true });
  expect(readJson(d.configPath)).not.toHaveProperty("leadPane");
  expect(log).toContain("SETUP_KEY_REMOVED leadPane (no longer read from config.json)");
});

test("migrate removes a retired laneRuntime from the local runner's runner-config.json, keeping a backup", async () => {
  const d = deps();
  await Bun.write(d.configPath, JSON.stringify({ defaultModel: "a/b", leadCwd: "~", stateDir: "~/.dori/state" }));
  const runnerConfig = join(d.home, ".dori", "runner", "runner-config.json");
  await Bun.write(runnerConfig, JSON.stringify({ laneRuntime: "hc", grants: {} }));
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(readJson(runnerConfig)).not.toHaveProperty("laneRuntime");
  expect(existsSync(`${runnerConfig}.bak`)).toBe(true);
  expect(log.some((line) => line.startsWith("SETUP_RUNNER_KEY_REMOVED laneRuntime (hc is the only terminal runtime; every lane opens on hc) from "))).toBe(true);
});

test("migrate prunes, asks only keys never shown before, records them, and touches no unit", async () => {
  const d = deps();
  const stateDir = join(d.home, ".dori", "state");
  await Bun.write(d.configPath, JSON.stringify({ defaultModel: "a/b", leadCwd: "~", stateDir: "~/.dori/state", memoryCheck: true }));
  const seen = DORI_CONFIG_KEYS.map((s) => s.key).filter((k) => k !== "ownerLanguage" && k !== "ciMergeBase");
  await Bun.write(join(stateDir, SETUP_KEYS_FILE), JSON.stringify(seen));
  const { prompt, asked } = recording({ ownerLanguage: "Korean" });
  expect(await runSetup(deps({ prompt, interactive: true }), { migrate: true })).toBe(0);
  expect(asked.map((q) => q.split(" ")[0])).toEqual(["ownerLanguage", "ciMergeBase"]);
  const cfg = readJson(d.configPath);
  expect(cfg.ownerLanguage).toBe("Korean");
  expect(cfg).toMatchObject({ schemaVersion: CONFIG_SCHEMA_VERSION, memoryCheck: true });
  expect(log.some((l) => l.startsWith("SETUP_KEY_REMOVAL_PENDING memoryCheck ("))).toBe(true);
  expect(backups(d.configPath)).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(stateDir, SETUP_KEYS_FILE), "utf8"))).toEqual(DORI_CONFIG_KEYS.map((s) => s.key).sort());
  expect(host.calls).toEqual([]);
  expect(log.at(-1)).toBe("SETUP_MIGRATE_DONE");
});

test("the lead directory defaults to the Toodo root's lead/, which setup creates; a legacy defaultCwd keeps its value as leadCwd", async () => {
  const fresh = deps();
  expect(await runSetup(fresh)).toBe(0);
  expect(readJson(fresh.configPath)).not.toHaveProperty("leadCwd");
  expect(existsSync(join(fresh.home, ".toodo", "lead"))).toBe(true);

  for (const input of [{}, { migrate: true }]) {
    const d = deps();
    log = [];
    await Bun.write(d.configPath, JSON.stringify({ defaultModel: "a/b", defaultCwd: "~/work", stateDir: "~/.dori/state" }));
    expect(await runSetup(d, input)).toBe(0);
    const cfg = readJson(d.configPath);
    expect(cfg.leadCwd).toBe("~/work");
    expect(cfg).not.toHaveProperty("defaultCwd");
    expect(log).toContain("SETUP_KEY_RENAMED defaultCwd -> leadCwd");
  }

  // An existing file from before the new default, with neither key, keeps the home directory it ran the lead in.
  for (const input of [{}, { migrate: true }]) {
    const d = deps();
    await Bun.write(d.configPath, JSON.stringify({ defaultModel: "a/b", stateDir: "~/.dori/state" }));
    expect(await runSetup(d, input)).toBe(0);
    expect(readJson(d.configPath)).toMatchObject({ schemaVersion: CONFIG_SCHEMA_VERSION, leadCwd: "~" });
  }
});

test("setup and migrate warn about each missing GitHub sign-in with its fix and still succeed", async () => {
  const d = deps({ githubSignIns: async () => [
    { id: "gh", level: "FAIL", detail: "not installed", fix: "install gh" },
    { id: "git push", level: "OK", detail: "https://github.com as ana" },
  ] });
  for (const input of [{}, { migrate: true }]) {
    log = [];
    expect(await runSetup(d, input)).toBe(0);
    expect(log.filter((l) => l.startsWith("SETUP_WARN "))).toEqual(["SETUP_WARN gh: not installed\n     fix: install gh"]);
    expect(log.at(-1)).toBe(input.migrate ? "SETUP_MIGRATE_DONE" : "SETUP_DONE");
  }
});

test("migrate without a config creates nothing", async () => {
  const d = deps();
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(existsSync(join(d.home, ".toodo"))).toBe(false);
  expect(log).toEqual([`SETUP_MIGRATE_SKIPPED no config at ${d.configPath}; run dori setup`]);
});

test("unsetting defaultModel, leadCwd and stateDir leaves their built-in defaults and is no problem", async () => {
  const d = deps();
  await Bun.write(d.configPath, JSON.stringify({ schemaVersion: CONFIG_SCHEMA_VERSION, defaultModel: "a/b", leadCwd: "~/work", stateDir: "~/state" }));
  expect(await runSetup(d, { unset: ["defaultModel", "leadCwd", "stateDir"] })).toBe(0);
  expect(readJson(d.configPath)).toEqual({ schemaVersion: CONFIG_SCHEMA_VERSION });
  expect(log.some((line) => line.startsWith("SETUP_KEY_MISSING "))).toBe(false);
  expect(log.at(-1)).toBe("SETUP_DONE");
  log = [];
  expect(await runSetup(d, { migrate: true })).toBe(0);
  expect(log.at(-1)).toBe("SETUP_MIGRATE_DONE");
});
