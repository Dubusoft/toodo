import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { migrateRunnerHome, type MigrationAdapter } from "../src/runner/migrate-home.ts";
import { normalizeRunnerConfig } from "../src/runner/migrate-config.ts";
import { migrationFs } from "../src/runner/migrate-fs.ts";
import { serviceFiles, type MigrationService, type ServicePlatform } from "../src/runner/migrate-service.ts";
import { laneRoot, parsePolicy } from "../src/runner/policy.ts";
import { RunnerState } from "../src/runner/state.ts";
import { Outbox } from "../src/runner/outbox.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const text = (path: string) => readFileSync(path, "utf8");
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const put = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
};
const stamp = "pre-runner-migrate-2026-01-02T03-04-05.000Z";
const journal = "migrate-journal.json";

const fixture = (platform: ServicePlatform = "darwin", nonempty = true) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "dori-migrate-")));
  homes.push(home);
  const legacy = join(home, ".dori"), next = join(home, ".toodo");
  const runner = join(legacy, "runner"), repos = join(home, "work/repos"), trees = join(home, "work/worktrees");
  const config = {
    reposRoot: repos, worktreeRoot: "~/work/worktrees",
    agents: { sandboxed: [`${runner}/bin/lane-sandbox`, `${runner}/untouched`] },
    sandboxCheck: ["~/.dori/runner/bin/lane-sandbox", "--check"],
    allowedRoots: [home, repos, "$HOME/work/worktrees", `${repos}-other`],
    grants: { docs: { read: [`${repos}/docs`], write: [`${trees}/docs`] } },
    workspaces: { "a/b": `${repos}/b` },
    hostCommands: { check: { argv: ["true"], cwd: `${trees}/b` } },
  };
  const wrapper = `#!/bin/sh\nexec "${process.execPath}" "$HOME/.dori/runner/bin/dori.js" "$@"\n`;
  const originals = new Map<string, string>([
    [join(runner, "runner-config.json"), `${JSON.stringify(config)}\n`],
    [join(runner, "runner.json"), '{"label":"fixture"}\n'],
    [join(legacy, "lane-sandbox-hide"), "# operator list\n"],
    [join(runner, "launchd-domain"), "gui/501\n"],
    [join(runner, "bin/dori"), wrapper],
    [join(runner, "bin/lane-sandbox"), "# old sandbox\n"],
    ...serviceFiles(platform, home).map((file): [string, string] => [file, platform === "darwin"
      ? `<plist><dict><key>EnvironmentVariables</key><dict><key>OPERATOR</key><string>keep</string></dict><key>StandardOutPath</key><string>${runner}/${basename(file)}.log</string></dict></plist>\n`
      : "[Service]\nEnvironment=OPERATOR=keep\nExecStart=/bin/bun %h/.dori/runner/bin/dori.js runner serve\n"]),
  ]);
  for (const [path, content] of originals) put(path, content);
  const executable = join(runner, "bin/dori");
  rmSync(executable);
  writeFileSync(executable, wrapper, { mode: 0o700 });
  put(join(runner, "bin/dori.js"), "if (Bun.argv.slice(2).join(' ') !== 'runner probe') process.exit(1);\n");
  put(join(runner, "keys/runner.key"), "secret stays in one place\n");
  put(join(repos, "repo/.git/HEAD"), "ref: refs/heads/dev\n");
  mkdirSync(trees, { mode: 0o750 });
  if (nonempty) put(join(trees, "retained"), "worktree data");
  const now = () => Date.parse("2026-01-02T03:04:05.000Z");
  const state = new RunnerState(runner, { now });
  state.boot();
  state.close();
  const outbox = new Outbox(runner, { now });
  outbox.close();
  using db = new Database(join(runner, "outbox.sqlite"));
  db.run("UPDATE meta SET v=42 WHERE k='next_seq'");
  let online = true;
  const probes: string[] = [];
  const service: MigrationService = {
    platform,
    preflight: async () => {},
    stop: async () => { online = false; },
    start: async () => { online = true; },
    probe: async (path) => {
      if (!online) throw new Error("fixture is offline");
      const child = Bun.spawn([path, "runner", "probe"], { cwd: home, env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`fixture wrapper probe failed: ${err}`);
      probes.push(path);
    },
    verifyOnline: async () => { if (!online) throw new Error("fixture is offline"); },
    readDefinition: async (path) => text(path),
  };
  const adapter: MigrationAdapter = {
    home, now, service, bun: process.execPath,
    fs: { ...migrationFs, resolveHome: (dir, variable = () => undefined) => migrationFs.resolveHome(dir, variable) },
  };
  return { adapter, home, legacy, next, runner, repos, trees, originals, probes, online: () => online };
};

const backup = (root: string) => join(root, "backup", stamp);
const backedUp = (f: ReturnType<typeof fixture>, root: string) => {
  expect(readdirSync(backup(root)).sort()).toEqual([...f.originals.keys()].map((p) => basename(p)).sort());
  for (const [path, original] of f.originals) expect(text(join(backup(root), basename(path)))).toBe(original);
};
const restored = (f: ReturnType<typeof fixture>) => {
  expect(lstatSync(f.legacy).isDirectory()).toBe(true);
  expect(lstatSync(f.repos).isDirectory()).toBe(true);
  expect(exists(f.next)).toBe(false);
  expect(exists(join(f.legacy, ".layout"))).toBe(false);
  expect(lstatSync(f.trees).mode & 0o777).toBe(0o750);
  expect(f.probes.at(-1)).toBe(join(f.runner, "bin/dori"));
  expect(migrationFs.outboxCursor(f.runner)).toBe(42);
  expect(f.online()).toBe(true);
  expect(JSON.parse(text(join(f.legacy, journal))).status).toBe("rolled-back");
  for (const [path, original] of f.originals) expect(text(path)).toBe(original);
  backedUp(f, f.legacy);
};

test("moves the remote runner, keeps compatibility links, and uses unified policy defaults", async () => {
  const f = fixture();
  expect(await migrateRunnerHome(false, f.adapter)).toBe(`MIGRATE_COMPLETE ${f.next}`);
  expect(readlinkSync(f.legacy)).toBe(".toodo");
  expect(readlinkSync(f.repos)).toBe("../.toodo/repos");
  expect(text(join(f.next, ".layout"))).toBe("");
  expect(text(join(f.next, "worktree/retained"))).toBe("worktree data");
  expect(text(join(f.repos, "repo/.git/HEAD"))).toBe("ref: refs/heads/dev\n");
  expect(text(join(f.next, "runner/keys/runner.key"))).toBe("secret stays in one place\n");
  const runner = join(f.next, "runner");
  expect(text(join(runner, "bin/dori"))).toContain(`"${runner}/bin/dori.js"`);
  for (const plist of serviceFiles("darwin", f.home)) {
    expect(text(plist)).toContain(`${runner}/${basename(plist)}.log`);
    expect(text(plist)).toContain("<key>OPERATOR</key><string>keep</string>");
  }
  const config = JSON.parse(text(join(runner, "runner-config.json")));
  expect(config).not.toHaveProperty("reposRoot");
  expect(config).not.toHaveProperty("worktreeRoot");
  expect(config).toMatchObject({
    agents: { sandboxed: [join(runner, "bin/lane-sandbox"), join(f.runner, "untouched")] },
    sandboxCheck: [join(runner, "bin/lane-sandbox"), "--check"],
    allowedRoots: [f.home, join(f.next, "repos"), join(f.next, "worktree"), `${f.repos}-other`],
    grants: { docs: { read: [join(f.next, "repos/docs")], write: [join(f.next, "worktree/docs")] } },
    workspaces: { "a/b": join(f.next, "repos/b") },
    hostCommands: { check: { cwd: join(f.next, "worktree/b") } },
  });
  const policy = parsePolicy({ agents: config.agents, allowedRoots: config.allowedRoots }, f.home, tmpdir(),
    { root: laneRoot(f.home, () => undefined), useUnifiedDefaults: true });
  expect([policy.reposRoot, policy.worktreeRoot]).toEqual([join(f.next, "repos"), join(f.next, "worktree")]);
  expect(JSON.parse(text(join(f.next, journal)))).toMatchObject({
    status: "complete", outboxCursor: 42,
    changedKeys: ["reposRoot", "worktreeRoot", "agents.sandboxed[0]", "sandboxCheck[0]", "allowedRoots", "workspaces", "grants", "hostCommands"],
    steps: { root: "after", "root-link": "after", repos: "after", "repos-link": "after", worktree: "after", marker: "after", rewrite: "after" },
  });
  backedUp(f, f.next);
});

test("Linux replaces empty worktrees with a private directory and rewrites the unit", async () => {
  const f = fixture("linux", false);
  await migrateRunnerHome(false, f.adapter);
  expect(lstatSync(join(f.next, "worktree")).mode & 0o777).toBe(0o700);
  expect(exists(f.trees)).toBe(false);
  expect(text(join(f.home, ".config/systemd/user/dori-runner.service"))).toContain("%h/.toodo/runner/bin/dori.js");
  backedUp(f, f.next);
});

type Fixture = ReturnType<typeof fixture>;
const boundaries = [
  ["root move", (f: Fixture) => ({ symlink: (target: string, path: string) => {
    if (path !== f.legacy) return symlinkSync(target, path);
    put(path, "block link");
    try { symlinkSync(target, path); } finally { rmSync(path); }
  } })],
  ["root link", (f: Fixture) => ({ symlink: (target: string, path: string) => {
    symlinkSync(target, path);
    if (path === f.legacy) mkdirSync(join(f.next, "repos"));
  } })],
  ["repos move", (f: Fixture) => ({ symlink: (target: string, path: string) => {
    if (path !== f.repos) return symlinkSync(target, path);
    put(path, "block link");
    try { symlinkSync(target, path); } finally { rmSync(path); }
  } })],
  ["repos link", (f: Fixture) => ({ symlink: (target: string, path: string) => {
    symlinkSync(target, path);
    if (path === f.repos) mkdirSync(join(f.next, "worktree"));
  } })],
  ["worktree move / marker creation", (f: Fixture) => ({ rename: (from: string, to: string) => {
    renameSync(from, to);
    if (from === f.trees) mkdirSync(join(f.next, ".layout"));
  } })],
  ["empty worktree removal", (f: Fixture) => ({ rmdir: (path: string) => {
    migrationFs.rmdir(path);
    if (path === f.trees) put(join(f.next, "worktree"), "block mkdir");
  } })],
  ["marker and rewrite", (f: Fixture) => ({ write: (path: string, data: string, mode: number) => {
    if (path === join(f.next, "runner/bin/dori")) return migrationFs.write(join(f.next, "runner/bin"), data, mode);
    migrationFs.write(path, data, mode);
  } })],
] as const;

for (const [boundary, inject] of boundaries) {
  test(`automatically restores the old runner after failure at ${boundary}`, async () => {
    const f = fixture("darwin", boundary !== "empty worktree removal");
    await expect(migrateRunnerHome(false, { ...f.adapter, fs: { ...f.adapter.fs, ...inject(f) } }))
      .rejects.toThrow(/MIGRATE_FAILED .*; rolled back$/);
    restored(f);
  });
}

test("a failed new wrapper probe restores all rewritten artifacts", async () => {
  const f = fixture();
  const { service } = f.adapter;
  await expect(migrateRunnerHome(false, { ...f.adapter, service: { ...service, probe: async (path) => {
    if (path.startsWith(f.next)) throw new Error("new probe failed");
    await service.probe(path);
  } } })).rejects.toThrow("new probe failed; rolled back");
  restored(f);
});

test("--rollback recovers a pending root rename from the journal at the new location", async () => {
  const f = fixture();
  const { service } = f.adapter;
  let stopped = false;
  await expect(migrateRunnerHome(false, {
    ...f.adapter, service: { ...service, stop: async (domain) => {
      if (stopped) throw new Error("interrupted before rollback");
      stopped = true;
      await service.stop(domain);
    } },
    fs: { ...f.adapter.fs, write: (path, data, mode) => {
      if (path === join(f.next, journal)) throw new Error("interrupted before rename completion was recorded");
      migrationFs.write(path, data, mode);
    } },
  })).rejects.toThrow("rollback failed: interrupted before rollback");
  expect(JSON.parse(text(join(f.next, journal))).steps.root).toBe("before");
  expect(exists(f.legacy)).toBe(false);
  expect(await migrateRunnerHome(true, f.adapter)).toBe(`MIGRATE_ROLLED_BACK ${f.legacy}`);
  restored(f);
});

test("--rollback saves operator config edits before restoring the original bytes", async () => {
  const f = fixture();
  await migrateRunnerHome(false, f.adapter);
  const changed = '{"detectWorkspaces":false}\n';
  put(join(f.next, "runner/runner-config.json"), changed);
  await migrateRunnerHome(true, f.adapter);
  expect(text(join(f.runner, "runner-config.json.rolled-back-2026-01-02T03-04-05.000Z"))).toBe(changed);
  restored(f);
});

test("--rollback recreates the original wrapper format if none was backed up", async () => {
  const f = fixture("linux", false);
  const wrapper = join(f.runner, "bin/dori");
  const original = text(wrapper);
  rmSync(wrapper);
  await migrateRunnerHome(false, f.adapter);
  await migrateRunnerHome(true, f.adapter);
  expect(text(wrapper)).toBe(original);
  expect(f.probes.at(-1)).toBe(wrapper);
});

const treeHash = (root: string) => {
  const hash = createHash("sha256");
  const visit = (path: string) => {
    const stat = lstatSync(path);
    hash.update(`${path}\0${stat.mode}\0`);
    if (stat.isDirectory()) for (const entry of readdirSync(path).sort()) visit(join(path, entry));
    else hash.update(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path));
  };
  visit(root);
  return hash.digest("hex");
};

for (const [reason, setup, expected] of [
  ["a pre-existing ~/.toodo directory", (f: Fixture) => mkdirSync(f.next), /already exists/],
  ["a pre-existing ~/.toodo file", (f: Fixture) => put(f.next, "existing"), /already exists/],
  ["a dangling ~/.toodo link", (f: Fixture) => symlinkSync("missing", f.next), /already exists/],
  ["a pre-existing layout marker", (f: Fixture) => put(join(f.legacy, ".layout"), ""), /already exists/],
  ["a symlinked ~/.dori", (f: Fixture) => { renameSync(f.legacy, join(f.home, "legacy")); symlinkSync("legacy", f.legacy); }, /not a real directory/],
  ["live lanes", (f: Fixture) => put(join(f.runner, "lanes.json"), '{"live":{"key":"live","pane":"1"}}'), /open lanes: live/],
  ["an operator repos root", (f: Fixture) => put(join(f.runner, "runner-config.json"), '{"reposRoot":"/custom"}'), /config reposRoot="\/custom"/],
  ["two distinct journals", (f: Fixture) => {
    put(join(f.legacy, journal), "{}");
    put(join(f.next, journal), "{}");
  }, /two journals/],
] as const) {
  test(`refuses ${reason} without touching the tree or stopping the service`, async () => {
    const f = fixture();
    setup(f);
    const before = treeHash(f.home);
    await expect(migrateRunnerHome(false, f.adapter)).rejects.toThrow(new RegExp(`^MIGRATE_REFUSED .*${expected.source}`));
    expect(treeHash(f.home)).toBe(before);
    expect(f.online()).toBe(true);
  });
}

test("normalizeRunnerConfig rewrites paths under a ~/.dori that only links to the root, host command scripts included, and leaves a real ~/.dori alone", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "dori-normalize-")));
  homes.push(home);
  const next = join(home, ".toodo");
  put(join(next, ".layout"), "");
  symlinkSync(".toodo", join(home, ".dori"));
  const file = join(next, "runner/runner-config.json");
  put(file, `${JSON.stringify({
    sandboxCheck: ["~/.dori/runner/bin/lane-sandbox", "--check"],
    allowedRoots: [home, `${home}/.dori/lead`],
    hostCommands: { deploy: { argv: ["~/.dori/bin/deploy.sh", "~/.dori/arg"], cwd: `${home}/.dori/lead/app` } },
  })}\n`);
  const root = { root: next, real: next, runner: join(next, "runner") };
  expect(normalizeRunnerConfig(home, root)).toBe(`RUNNER_CONFIG_NORMALIZED ${file} sandboxCheck[0],allowedRoots,hostCommands`);
  expect(JSON.parse(text(file))).toEqual({
    sandboxCheck: [join(next, "runner/bin/lane-sandbox"), "--check"],
    allowedRoots: [home, join(next, "lead")],
    hostCommands: { deploy: { argv: [join(next, "bin/deploy.sh"), "~/.dori/arg"], cwd: join(next, "lead/app") } },
  });
  expect(lstatSync(file).mode & 0o777).toBe(0o600);
  expect(normalizeRunnerConfig(home, root)).toBe("");

  const legacyHome = realpathSync(mkdtempSync(join(tmpdir(), "dori-normalize-")));
  homes.push(legacyHome);
  const legacy = join(legacyHome, ".dori");
  const legacyFile = join(legacy, "runner/runner-config.json");
  const original = `${JSON.stringify({ sandboxCheck: ["~/.dori/runner/bin/lane-sandbox"] })}\n`;
  put(legacyFile, original);
  expect(normalizeRunnerConfig(legacyHome, { root: legacy, real: legacy, runner: join(legacy, "runner") })).toBe("");
  const other = join(legacyHome, ".toodo");
  put(join(other, "runner/runner-config.json"), original);
  expect(normalizeRunnerConfig(legacyHome, { root: other, real: other, runner: join(other, "runner") })).toBe("");
  expect(text(legacyFile)).toBe(original);
  expect(text(join(other, "runner/runner-config.json"))).toBe(original);
});
