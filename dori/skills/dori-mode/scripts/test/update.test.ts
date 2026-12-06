import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { run, type Runner } from "../src/run.ts";
import { releaseInstallOf, updateInstall } from "../src/update.ts";

setDefaultTimeout(30_000);

let dir = "";
let origin = "";
let install = "";
let pkg = "";
let calls: string[] = [];
let lines: string[] = [];
let unitState = "active";

const sh = async (cwd: string, ...argv: string[]) => {
  const r = await run(argv, { cwd });
  if (r.code !== 0) throw new Error(`${argv.join(" ")}: ${r.err}`);
  return r.out;
};
const commit = async (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text);
  await sh(cwd, "git", "add", "-A");
  await sh(cwd, "git", "commit", "-qm", `edit ${file}`);
};
/** Real git; systemctl, bun, npm and npx are recorded and answered here. */
const runner: Runner = async (argv, opts) => {
  if (["systemctl", "bun", "npm", "npx"].includes(argv[0]!)) {
    calls.push(argv.join(" "));
    return { code: 0, out: argv[2] === "is-active" ? unitState : "", err: "" };
  }
  return run(argv, opts);
};
const update = (branch: "main" | "dev", force = false) =>
  updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l) }, { packageDir: pkg, branch, force });

const updateWith = (upgradeRunners: () => Promise<number>, branch: "main" | "dev", output = "") =>
  updateInstall({
    run: runner, sleep: async () => undefined, log: (l) => lines.push(l),
    upgradeRunners: async () => ({ code: await upgradeRunners(), output }),
  }, { packageDir: pkg, branch, force: false });

beforeEach(async () => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dori-update-"));
  calls = []; lines = []; unitState = "active";
  origin = join(dir, "origin");
  mkdirSync(join(origin, "pkg"), { recursive: true });
  await sh(origin, "git", "init", "-q", "-b", "main");
  await sh(origin, "git", "config", "user.email", "t@example.com");
  await sh(origin, "git", "config", "user.name", "t");
  writeFileSync(join(origin, "pkg", "bun.lock"), "v1\n");
  await commit(origin, "notes.txt", "one\n");
  await sh(origin, "git", "branch", "dev");
  install = join(dir, "install");
  await sh(dir, "git", "clone", "-q", "-b", "dev", origin, install);
  await sh(install, "git", "config", "user.email", "t@example.com");
  await sh(install, "git", "config", "user.name", "t");
  pkg = join(install, "pkg");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("with toodo.service running the supervisor", () => {
  const hostUpdate = () => updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l) },
    { packageDir: pkg, codeDir: join(install, "dori"), branch: "dev", force: false, unit: "toodo.service" });
  const change = async (file: string) => {
    mkdirSync(dirname(join(origin, file)), { recursive: true });
    await sh(origin, "git", "checkout", "-q", "dev");
    await commit(origin, file, `${file} changed\n`);
  };

  test("a change in dori/ alone reloads only the supervisor Worker", async () => {
    await change("dori/x.ts");
    expect(await hostUpdate()).toBe(0);
    expect(calls).toEqual(["systemctl --user reload toodo.service", "systemctl --user is-active toodo.service"]);
    expect(lines.at(-2)).toMatch(/ supervisor=active \(toodo\.service reloaded the supervisor Worker\)$/);
  });

  test("a change in the core restarts toodo.service", async () => {
    await change("server/src/x.ts");
    expect(await hostUpdate()).toBe(0);
    expect(calls).toEqual(["systemctl --user restart toodo.service", "systemctl --user is-active toodo.service"]);
    expect(lines.at(-1)).toMatch(/, toodo\.service restarted; failed: none$/);
  });

  test("a lockfile change installs the core's dependencies and builds the web app before the restart", async () => {
    await change("package-lock.json");
    expect(await hostUpdate()).toBe(0);
    expect(calls).toEqual(["npm ci --no-audit --no-fund", "npx vite build", "systemctl --user restart toodo.service", "systemctl --user is-active toodo.service"]);
  });

  test("a change in the web app alone builds it and leaves toodo.service running", async () => {
    await change("src/app.tsx");
    expect(await hostUpdate()).toBe(0);
    expect(calls).toEqual(["npx vite build"]);
    expect(lines.at(-2)).toMatch(/ web app only; toodo\.service left running$/);
  });
});

test("nothing new: UP_TO_DATE, no restart; --force restarts anyway", async () => {
  expect(await update("dev")).toBe(0);
  expect(lines.at(-2)).toMatch(/^UP_TO_DATE dev [0-9a-f]{7}$/);
  expect(lines.at(-1)).toBe("UPDATE_SUMMARY changed: none; failed: none");
  expect(calls).toEqual([]);
  expect(await update("dev", true)).toBe(0);
  expect(calls).toContain("systemctl --user restart dori-supervisor.service");
});

test("a new commit outside codeDir fast-forwards the checkout without restarting the supervisor", async () => {
  const old = (await sh(install, "git", "rev-parse", "HEAD")).slice(0, 7);
  await commit(origin, "notes.txt", "one\ntwo\n");
  const opts = { packageDir: pkg, codeDir: pkg, branch: "main" as const, force: false };
  expect(await updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l) }, opts)).toBe(0);
  const now = (await sh(install, "git", "rev-parse", "HEAD")).slice(0, 7);
  expect(now).not.toBe(old);
  expect(lines.at(-1)).toBe(`UPDATE_SUMMARY changed: checkout ${old}..${now}; failed: none`);
  expect(calls).toEqual([]);
  await commit(origin, "pkg/bun.lock", "v2\n");
  expect(await updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l) }, opts)).toBe(0);
  expect(calls).toContain("systemctl --user restart dori-supervisor.service");
});

test("switches dev -> main, keeps local changes, installs on a lockfile change, restarts", async () => {
  const old = (await sh(install, "git", "rev-parse", "HEAD")).slice(0, 7);
  writeFileSync(join(origin, "pkg", "bun.lock"), "v2\n");
  await commit(origin, "notes.txt", "one\ntwo\n");
  writeFileSync(join(install, "local.txt"), "untracked\n");
  await sh(install, "git", "add", "local.txt");
  expect(await update("main")).toBe(0);
  const now = (await sh(install, "git", "rev-parse", "HEAD")).slice(0, 7);
  expect(lines).toContain("BRANCH_SWITCH dev -> main");
  expect(lines.at(-2)).toBe(`UPDATED main ${old}..${now} supervisor=active`);
  expect(lines.at(-1)).toBe(`UPDATE_SUMMARY changed: checkout ${old}..${now}, dependencies, supervisor restarted; failed: none`);
  expect(readFileSync(join(install, "local.txt"), "utf8")).toBe("untracked\n");
  expect(await sh(install, "git", "stash", "list")).toBe("");
  expect(calls).toEqual(["bun install --frozen-lockfile", "systemctl --user restart dori-supervisor.service", "systemctl --user is-active dori-supervisor.service"]);
});

test("workers are migrated on UP_TO_DATE and on UPDATED, and a failure or exception is summarized and exits 2", async () => {
  let n = 0;
  expect(await updateWith(async () => { n++; return 1; }, "dev")).toBe(2);
  expect(n).toBe(1);
  expect(lines.at(-1)).toBe("UPDATE_SUMMARY changed: none; failed: runners exit 1");
  await commit(origin, "notes.txt", "two\n");
  expect(await updateWith(async () => { n++; throw new Error("boom"); }, "main")).toBe(2);
  expect(n).toBe(2);
  expect(lines).toContain("WARN runners: boom");
  expect(lines.some((l) => l.startsWith("UPDATED main "))).toBe(true);
});

test("the summary names each runner the rollout could not upgrade or whose config is missing", async () => {
  const output = [
    "RUNNER_UPGRADED runner=mac-mini version=0123456789ab",
    "RUNNER_UPGRADE_FAILED runner=windows-pc no ssh machine windows-pc, and its runner did not connect within 2 minutes",
    "RUNNER_POLICY_MISSING runner=worker-b; run: dori runner setup --machine worker-b",
    "RUNNER_POLICY_CHECKED runners=3 missing=worker-b failed=none",
  ].join("\n");
  expect(await updateWith(async () => 1, "dev", output)).toBe(2);
  expect(lines.at(-1)).toBe("UPDATE_SUMMARY changed: none; failed: runner windows-pc upgrade, runner worker-b config");
});

test("the lane sandbox is refreshed on UP_TO_DATE and on UPDATED, its line logged and a throw kept as a WARN", async () => {
  const sandbox = (refreshLaneSandbox: () => string | undefined, branch: "main" | "dev") =>
    updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l), refreshLaneSandbox }, { packageDir: pkg, branch, force: false });
  expect(await sandbox(() => "LANE_SANDBOX_UPDATED x", "dev")).toBe(0);
  expect(lines).toContain("LANE_SANDBOX_UPDATED x");
  expect(lines.at(-1)).toBe("UPDATE_SUMMARY changed: lane sandbox; failed: none");
  await commit(origin, "notes.txt", "two\n");
  expect(await sandbox(() => { throw new Error("EACCES"); }, "main")).toBe(2);
  expect(lines).toContain("WARN lane sandbox: EACCES");
  expect(lines.some((l) => l.startsWith("UPDATED main "))).toBe(true);
});

test("the boot-prep script is refreshed before the restart, its line logged and a throw kept as a WARN", async () => {
  const boot = (refreshBootPrep: () => string | undefined, branch: "main" | "dev") =>
    updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l), refreshBootPrep }, { packageDir: pkg, branch, force: false });
  expect(await boot(() => "BOOT_PREP_UPDATED x", "dev")).toBe(0);
  expect(lines).toContain("BOOT_PREP_UPDATED x");
  await commit(origin, "notes.txt", "two\n");
  expect(await boot(() => { calls.push("boot"); throw new Error("EACCES"); }, "main")).toBe(2);
  expect(lines).toContain("WARN boot prep: EACCES");
  expect(calls.indexOf("boot")).toBeLessThan(calls.indexOf("systemctl --user restart dori-supervisor.service"));
});

const migrate = (migrateConfig: () => Promise<{ code: number; output: string }>, branch: "main" | "dev") =>
  updateInstall({ run: runner, sleep: async () => undefined, log: (l) => lines.push(l), migrateConfig }, { packageDir: pkg, branch, force: false });

test("config.json is migrated once on UP_TO_DATE, before the restart on UPDATED, and a throw kept as a WARN that exits 2", async () => {
  let n = 0;
  expect(await migrate(async () => { n++; return { code: 0, output: "SETUP_MIGRATE_DONE\n" }; }, "dev")).toBe(0);
  expect(n).toBe(1);
  await commit(origin, "notes.txt", "two\n");
  expect(await migrate(async () => { calls.push("migrate"); return { code: 0, output: "" }; }, "main")).toBe(0);
  expect(calls.filter((c) => c === "migrate")).toHaveLength(1);
  expect(calls.indexOf("migrate")).toBeLessThan(calls.indexOf("systemctl --user restart dori-supervisor.service"));
  await commit(origin, "notes.txt", "three\n");
  expect(await migrate(async () => { throw new Error("boom"); }, "main")).toBe(2);
  expect(lines).toContain("WARN config migrate: boom");
  expect(lines.at(-2)).toMatch(/^UPDATED main /);
  expect(lines.at(-1)).toMatch(/; failed: config migrate$/);
});

test("a degraded migrate (exit 2) still restarts, lists the changed and missing keys, and exits 2", async () => {
  await commit(origin, "notes.txt", "two\n");
  const output = "SETUP_KEY_REMOVED laneThinking (no longer read from config.json)\nSETUP_CONFIG_BACKUP /c.json.bak\n" +
    "SETUP_KEY_SET stateDir\nSETUP_KEY_MISSING botToken [required]\nSETUP_MIGRATE_DONE with problems: config\n";
  expect(await migrate(async () => ({ code: 2, output }), "main")).toBe(2);
  expect(calls).toContain("systemctl --user restart dori-supervisor.service");
  expect(lines.at(-1)).toMatch(/^UPDATE_SUMMARY changed: checkout [0-9a-f]{7}\.\.[0-9a-f]{7}, config laneThinking removed, config stateDir set, supervisor restarted; failed: config migrate exit 2 \(botToken missing\)$/);
});

test("workers are migrated only after the restarted supervisor is active", async () => {
  await commit(origin, "notes.txt", "two\n");
  expect(await updateWith(async () => { calls.push("migrate"); return 0; }, "main")).toBe(0);
  expect(calls).toEqual(["systemctl --user restart dori-supervisor.service", "systemctl --user is-active dori-supervisor.service", "migrate"]);
  await commit(origin, "notes.txt", "three\n");
  unitState = "failed";
  calls = [];
  expect(await updateWith(async () => { calls.push("migrate"); return 0; }, "main")).toBe(1);
  expect(calls).not.toContain("migrate");
});

test("workers are not migrated when the update fails", async () => {
  await sh(install, "git", "checkout", "-q", "main");
  await commit(install, "mine.txt", "local commit\n");
  await commit(origin, "notes.txt", "upstream\n");
  let n = 0;
  expect(await updateWith(async () => { n++; return 0; }, "main")).toBe(1);
  expect(lines.at(-1)).toMatch(/^UPDATE_NOT_FAST_FORWARD /);
  expect(n).toBe(0);
});

test("a supervisor that is not active afterwards exits 1", async () => {
  unitState = "failed";
  await commit(origin, "notes.txt", "two\n");
  expect(await update("main")).toBe(1);
  expect(lines.at(-2)).toMatch(/ supervisor=failed$/);
  expect(lines.at(-1)).toMatch(/; failed: supervisor=failed$/);
});

test("a stash that does not reapply stops, keeps the stash and does not restart", async () => {
  await commit(origin, "notes.txt", "upstream\n");
  writeFileSync(join(install, "notes.txt"), "local\n");
  expect(await update("main")).toBe(1);
  expect(lines.at(-1)).toMatch(/^UPDATE_STASH_CONFLICT /);
  expect(await sh(install, "git", "stash", "list")).toContain("dori-update");
  expect(calls).toEqual([]);
});

test("a branch that cannot fast-forward stops and restores the checkout", async () => {
  await sh(install, "git", "checkout", "-q", "main");
  await commit(install, "mine.txt", "local commit\n");
  await commit(origin, "notes.txt", "upstream\n");
  writeFileSync(join(install, "notes.txt"), "dirty\n");
  const head = await sh(install, "git", "rev-parse", "HEAD");
  expect(await update("main")).toBe(1);
  expect(lines.at(-1)).toMatch(/^UPDATE_NOT_FAST_FORWARD main /);
  expect(await sh(install, "git", "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(install, "notes.txt"), "utf8")).toBe("dirty\n");
  expect(calls).toEqual([]);
});

describe("a release install", () => {
  const RELEASES = "https://github.com/Dubusoft/toodo/releases";
  /**
   * A bundle whose toodo is `installed`; curl answers `latest` with the release page of `newest` and fetches install.sh.
   * npm's global prefix is <dir>/npm, holding @dubusoft/toodo `npmPackage` when set; its dist-tags have `newest`.
   * On `platform` win32 the package sits in <prefix>/node_modules (`npmLayout` "posix" keeps it in lib/node_modules
   * instead), the bin is <prefix>/toodo.cmd, and the release script is install.ps1 run by powershell.exe.
   */
  const releaseUpdate = (
    installed: string, newest: string, branch: "main" | "dev" = "main", npmPackage?: string,
    platform?: string, npmLayout: "posix" | "win32" = platform === "win32" ? "win32" : "posix",
  ) => {
    const win = platform === "win32";
    const bundle = join(dir, "bundle");
    mkdirSync(join(bundle, "bin"), { recursive: true });
    writeFileSync(join(bundle, "bin", "toodo"), `#!/bin/sh\necho toodo ${installed}\n`, { mode: 0o755 });
    const prefix = join(dir, "npm");
    if (npmPackage !== undefined) {
      const modules = npmLayout === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
      mkdirSync(join(modules, "@dubusoft", "toodo"), { recursive: true });
      writeFileSync(join(modules, "@dubusoft", "toodo", "package.json"), JSON.stringify({ name: "@dubusoft/toodo", version: npmPackage }));
    }
    const npmBin = win ? join(prefix, "toodo.cmd") : join(prefix, "bin", "toodo");
    const recording: Runner = async (argv, opts) => {
      if (win && argv[0] === join(bundle, "bin", "toodo.exe")) return { code: 0, out: `toodo ${installed}\n`, err: "" };
      if (argv[0] === "npm" || argv[0] === npmBin) {
        calls.push(argv.join(" "));
        if (argv[1] === "prefix") return { code: 0, out: `${prefix}\n`, err: "" };
        if (argv[1] === "view") return { code: 0, out: `${newest.replace(/^v/, "")}\n`, err: "" };
        return { code: 0, out: argv[1] === "init" ? "Toodo is running\n" : "", err: "" };
      }
      if (argv[0] === "curl" || argv[0] === "bash" || argv[0] === "powershell.exe") {
        calls.push(argv.join(" "));
        if (argv.includes("%{url_effective}")) return { code: 0, out: `${RELEASES}/tag/${newest}`, err: "" };
        if (argv[0] === "curl") writeFileSync(argv[argv.indexOf("-o") + 1]!, "#!/usr/bin/env bash\n");
        return { code: 0, out: "Toodo is running\n", err: "" };
      }
      return run(argv, opts);
    };
    return updateInstall({ run: recording, sleep: async () => undefined, log: (l) => lines.push(l), ...(platform ? { platform } : {}) },
      { packageDir: pkg, branch, force: false, release: { bundle, releases: RELEASES } });
  };

  test("is told apart from a checkout by the toodo binary beside dori-src and no git", () => {
    const src = join(dir, "bundle", "dori-src");
    mkdirSync(join(dir, "bundle", "bin"), { recursive: true });
    mkdirSync(src, { recursive: true });
    const env = { HOME: dir };
    expect(releaseInstallOf(src, env)).toBeUndefined();
    writeFileSync(join(dir, "bundle", "bin", "toodo"), "");
    expect(releaseInstallOf(src, env)).toEqual({ bundle: join(src, ".."), releases: RELEASES });
    expect(releaseInstallOf(src, { ...env, TOODO_RELEASE_URL: "https://mirror.example/releases" })?.releases).toBe("https://mirror.example/releases");
    expect(releaseInstallOf(install, env)).toBeUndefined();
  });

  test("keeps an install that runs as a background process off the service managers", () => {
    const src = join(dir, "bundle", "dori-src");
    mkdirSync(join(dir, "bundle", "bin"), { recursive: true });
    mkdirSync(src, { recursive: true });
    writeFileSync(join(dir, "bundle", "bin", "toodo"), "");
    mkdirSync(join(dir, ".config", "toodo"), { recursive: true });
    writeFileSync(join(dir, ".config", "toodo", "install.json"), JSON.stringify({ manager: "process" }));
    expect(releaseInstallOf(src, { HOME: dir })?.noService).toBe(true);
    writeFileSync(join(dir, ".config", "toodo", "install.json"), JSON.stringify({ manager: "launchd" }));
    expect(releaseInstallOf(src, { HOME: dir })?.noService).toBeUndefined();
  });

  test("on Windows is told apart by bin\\toodo.exe and reads its install.json from %APPDATA%\\toodo", () => {
    const src = join(dir, "bundle", "dori-src");
    mkdirSync(join(dir, "bundle", "bin"), { recursive: true });
    mkdirSync(src, { recursive: true });
    const env = { HOME: dir, APPDATA: join(dir, "Roaming") };
    writeFileSync(join(dir, "bundle", "bin", "toodo"), "");
    expect(releaseInstallOf(src, env, "win32")).toBeUndefined();
    writeFileSync(join(dir, "bundle", "bin", "toodo.exe"), "");
    mkdirSync(join(dir, "Roaming", "toodo"), { recursive: true });
    writeFileSync(join(dir, "Roaming", "toodo", "install.json"), JSON.stringify({ manager: "process" }));
    expect(releaseInstallOf(src, env, "win32")).toEqual({ bundle: join(src, ".."), releases: RELEASES, noService: true });
  });

  test("on Windows installs a newer release with its install.ps1 in Windows PowerShell", async () => {
    const bundle = join(dir, "bundle");
    const exe = join(bundle, "bin", "toodo.exe");
    const recording: Runner = async (argv, opts) => {
      if (argv[0] === exe) return { code: 0, out: "toodo 2.0.0\n", err: "" };
      if (argv[0] === "npm") return { code: 1, out: "", err: "'npm' is not recognized" };
      if (argv[0] === "curl" || argv[0] === "powershell.exe") {
        calls.push(argv.join(" "));
        if (argv.includes("%{url_effective}")) return { code: 0, out: `${RELEASES}/tag/v2.0.1`, err: "" };
        if (argv[0] === "curl") writeFileSync(argv[argv.indexOf("-o") + 1]!, "param([string]$Version)\n");
        return { code: 0, out: "==> Toodo is running\n", err: "" };
      }
      return run(argv, opts);
    };
    expect(await updateInstall({ run: recording, sleep: async () => undefined, log: (l) => lines.push(l), platform: "win32" },
      { packageDir: pkg, branch: "main", force: false, release: { bundle, releases: RELEASES } })).toBe(0);
    expect(calls).toEqual([
      `curl -fsSL --retry 3 -o NUL -w %{url_effective} ${RELEASES}/latest`,
      expect.stringMatching(/^curl -fsSL --retry 3 -o \S+install\.ps1 https:\/\/github\.com\/Dubusoft\/toodo\/releases\/download\/v2\.0\.1\/install\.ps1$/),
      expect.stringMatching(/^powershell\.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \S+install\.ps1 -Version v2\.0\.1$/),
    ]);
    expect(lines).toContain("UPDATED release v2.0.0 -> v2.0.1");
  });

  test("on the newest release installs nothing", async () => {
    expect(await releaseUpdate("2.0.1", "v2.0.1")).toBe(0);
    expect(lines).toContain("UP_TO_DATE release v2.0.1");
    expect(calls.some((c) => c.startsWith("bash "))).toBe(false);
  });

  test("installs a newer release with its install.sh and Dori", async () => {
    expect(await releaseUpdate("2.0.0", "v2.0.1")).toBe(0);
    expect(calls).toContainEqual(expect.stringMatching(/^curl -fsSL --retry 3 -o \S+\/install\.sh https:\/\/github\.com\/Dubusoft\/toodo\/releases\/download\/v2\.0\.1\/install\.sh$/));
    expect(calls).toContainEqual(expect.stringMatching(/^bash \S+\/install\.sh --version v2\.0\.1$/));
    expect(lines).toContain("UPDATED release v2.0.0 -> v2.0.1");
    expect(lines.at(-1)).toBe("UPDATE_SUMMARY changed: release v2.0.0..v2.0.1; failed: none");
  });

  test("on the dev channel skips a prerelease whose install.sh is not uploaded yet", async () => {
    const bundle = join(dir, "bundle");
    mkdirSync(join(bundle, "bin"), { recursive: true });
    writeFileSync(join(bundle, "bin", "toodo"), "#!/bin/sh\necho toodo 2.0.1-dev.403\n", { mode: 0o755 });
    const asset = (state: string) => [{ name: "install.sh", state }];
    const listing = [
      { tag_name: "v2.0.1-dev.406", draft: false, assets: [] },
      { tag_name: "v2.0.1-dev.405", draft: false, assets: asset("starter") },
      { tag_name: "v2.0.1-dev.404", draft: false, assets: asset("uploaded") },
      { tag_name: "v2.0.1-dev.403", draft: false, assets: asset("uploaded") },
    ];
    const recording: Runner = async (argv, opts) => {
      if (argv[0] === "npm") return { code: 1, out: "", err: "" };
      if (argv[0] === "curl" || argv[0] === "bash") {
        calls.push(argv.join(" "));
        if (argv.some((a) => a.startsWith("https://api.github.com/"))) return { code: 0, out: JSON.stringify(listing), err: "" };
        if (argv[0] === "curl") writeFileSync(argv[argv.indexOf("-o") + 1]!, "#!/usr/bin/env bash\n");
        return { code: 0, out: "", err: "" };
      }
      return run(argv, opts);
    };
    const dev = () => updateInstall({ run: recording, sleep: async () => undefined, log: (l) => lines.push(l) },
      { packageDir: pkg, branch: "dev", force: false, release: { bundle, releases: RELEASES } });
    expect(await dev()).toBe(0);
    expect(calls).toContainEqual(expect.stringMatching(/\/releases\/download\/v2\.0\.1-dev\.404\/install\.sh$/));
    expect(calls.some((c) => /dev\.(405|406)/.test(c.replace("https://api.github.com", "")))).toBe(false);
    expect(lines).toContain("UPDATED release v2.0.1-dev.403 -> v2.0.1-dev.404");
  });

  test("installed from npm, updates through npm to its dist-tag and runs that version's toodo init", async () => {
    expect(await releaseUpdate("2.0.1-dev.290", "2.0.1-dev.292", "dev", "2.0.1-dev.290")).toBe(0);
    expect(calls).toEqual([
      "npm prefix -g",
      "npm view @dubusoft/toodo@dev version",
      "npm install -g @dubusoft/toodo@2.0.1-dev.292",
      `${join(dir, "npm", "bin", "toodo")} init`,
    ]);
    expect(lines).toContain("UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.292");
    expect(lines.at(-1)).toBe("UPDATE_SUMMARY changed: release v2.0.1-dev.290..v2.0.1-dev.292; failed: none");
  });

  test("on Windows an npm install (<prefix>\\node_modules) updates through npm and runs <prefix>\\toodo.cmd init", async () => {
    expect(await releaseUpdate("2.0.1-dev.290", "2.0.1-dev.292", "dev", "2.0.1-dev.290", "win32")).toBe(0);
    expect(calls).toEqual([
      "npm prefix -g",
      "npm view @dubusoft/toodo@dev version",
      "npm install -g @dubusoft/toodo@2.0.1-dev.292",
      `${join(dir, "npm", "toodo.cmd")} init`,
    ]);
    expect(lines).toContain("UPDATED release v2.0.1-dev.290 -> v2.0.1-dev.292");
  });

  test("on Windows a package only at the POSIX lib/node_modules path is not an npm install: install.ps1 updates it", async () => {
    expect(await releaseUpdate("2.0.0", "v2.0.1", "main", "2.0.0", "win32", "posix")).toBe(0);
    expect(calls).toContainEqual(expect.stringMatching(/^powershell\.exe .* -File \S+install\.ps1 -Version v2\.0\.1$/));
    expect(calls.some((c) => c.startsWith("npm install"))).toBe(false);
  });

  test("installed from npm, never moves to a dist-tag older than the running version", async () => {
    expect(await releaseUpdate("2.0.1-dev.290", "1.11.0", "main", "2.0.1-dev.290")).toBe(0);
    expect(lines).toContain("UP_TO_DATE npm @dubusoft/toodo@2.0.1-dev.290 (latest is 1.11.0)");
    expect(calls.some((c) => c.startsWith("npm install"))).toBe(false);
  });

  test("a global npm package of another version is not this install: install.sh updates it", async () => {
    expect(await releaseUpdate("2.0.0", "v2.0.1", "main", "1.11.0")).toBe(0);
    expect(calls).toContainEqual(expect.stringMatching(/^bash \S+\/install\.sh --version v2\.0\.1$/));
    expect(calls.some((c) => c.startsWith("npm install"))).toBe(false);
  });
});
