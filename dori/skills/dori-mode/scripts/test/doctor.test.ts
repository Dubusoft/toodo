import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { defaultConfig, loadConfig } from "../src/config.ts";
import { type Check, configSources, type DoctorDeps, doctorExit, doctorSupervisorUnit, githubSignInChecks, renderDoctor, runDoctor, runnerChecks, windowsTaskName } from "../src/doctor.ts";
import { LANE_SANDBOX_MACOS_TEMPLATE, LANE_SANDBOX_TEMPLATE } from "../src/lane-sandbox-install.ts";
import { defaultRunnerDir, RUNNER_PATHS } from "../src/runner/fs-safety.ts";
import { gatewayView, writeGatewayStatus } from "../src/gateway-status.ts";
import { pendingLeadRestart } from "../src/lead-restart.ts";
import { Registry } from "../src/registry.ts";
import { readDataUsage } from "../src/data-usage.ts";
import type { Ran } from "../src/run.ts";
import { fakeClock, withSqliteStore, withState, writeWakes } from "./fakes.ts";

const PATH = process.env.PATH;
const NOW = 1_800_000_000_000;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); process.env.PATH = PATH; });

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
/** A current wrapper's successful --check. */
const checked = (): Ran => ok("DORI_LANE_FILES=1\n");
const no = (out = "", code = 1): Ran => ({ code, out, err: "" });
const terminals = JSON.stringify({ terminals: [{ address: "t1", state: "live" }] });
const happyRun: Record<string, Ran> = {
  "systemctl --user is-enabled hc-core.service": ok("enabled"),
  "systemctl --user is-active hc-core.service": ok("active"),
  "systemctl --user is-enabled dori-supervisor.service": ok("enabled"),
  "systemctl --user is-active dori-supervisor.service": ok("active"),
  "systemctl --user is-enabled dori-runner.service": no("disabled"),
  "systemctl --user is-active dori-runner.service": no("inactive", 3),
  "systemctl --user is-enabled dori-presence.service": no("disabled"),
  "systemctl --user is-active dori-presence.service": no("inactive", 3),
  "pgrep -f (dori|cli\\.ts) presence": no(),
  "hc --version": ok("hc 0.1.22"),
  "systemctl --user show dori-supervisor.service --property=WorkingDirectory --value": ok("/work"),
  "hc --json ls": ok(terminals),
  "hc --json get t1": ok(JSON.stringify({ address: "t1", state: "live" })),
  "git --version": ok("git version 2.47.1"), "jq --version": ok("jq-1.7"), "bun --version": ok("1.4"),
  "gh --version": ok("gh version 2.63.0 (2024-11-27)"), "gh api --hostname github.com user --jq .login": ok("ana"),
  "git credential fill": ok("protocol=https\nhost=github.com\nusername=ana\npassword=git-secret"),
};
type Patch = { run?: Record<string, Ran>; gateway?: "live" | "none" | "stale"; free?: number; deps?: Partial<DoctorDeps> };
const fixture = (patch: Patch = {}) => {
  const state = withState();
  // A healthy machine's supervisor has created its store.
  withSqliteStore(state.dir);
  cleanups.push(state.done);
  mkdirSync(join(state.dir, ".dori", "runner"), { recursive: true });
  chmodSync(join(state.dir, ".dori", "runner"), 0o700);
  chmodSync(join(state.dir, ".dori"), 0o700);
  // A healthy Linux host: the current wrapper installed, bwrap on PATH, --check passing.
  const wrapper = join(state.dir, ".local", "bin", "lane-sandbox");
  mkdirSync(join(state.dir, ".local", "bin"), { recursive: true });
  copyFileSync(LANE_SANDBOX_TEMPLATE, wrapper);
  const table = { ...happyRun, [`${wrapper} --check`]: checked(), [`env DORI_LANE_KEY=doctor-probe ${wrapper} --explain`]: ok("rw /tmp\n"), ...patch.run };
  const calls: string[] = [];
  const clock = fakeClock(NOW);
  const run = async (argv: readonly string[]): Promise<Ran> => {
    // git-transport.ts puts its credential helper, whose path depends on this host, before the command.
    const line = argv.includes("credential") ? "git credential fill" : argv.join(" ");
    calls.push(line);
    if (argv[0] === "df") return ok(`Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 1 1 ${Math.round((patch.free ?? 100) * 1024 * 1024)} 1% /`);
    return table[line] ?? { code: 127, out: "", err: `unexpected ${line}` };
  };
  const g = patch.gateway ?? "live";
  if (g !== "none") {
    writeGatewayStatus(state.dir, { pid: 1, at: g === "stale" ? NOW - 120_000 : NOW - 3_000 });
  }
  mkdirSync(join(state.dir, "memory", "system"), { recursive: true });
  writeFileSync(join(state.dir, "memory", "system", "human.md"), "## Open\n- one item\n");
  const deps: DoctorDeps = {
    run, clock, configPath: "/home/test/config.json", envPath: "/home/test/.dori/env", toodoChat: async () => 0, exists: () => true, home: state.dir, platform: "linux", which: () => "/usr/bin/bwrap",
    // A runtime dir of its own: the host's may hold a live herdr-core socket.
    env: { XDG_RUNTIME_DIR: join(state.dir, "run") },
    config: {
      ...defaultConfig("/home/test"), stateDir: state.dir, leadCwd: state.dir, leadPane: "hc:t1",
      memoryCheck: { ...defaultConfig("/home/test").memoryCheck, repo: join(state.dir, "memory") },
    },
    ...patch.deps,
  };
  writeFileSync(join(state.dir, "runner-endpoints.json"), JSON.stringify({ worker: "100.101.1.2:7411" }));
  return { deps, calls };
};
const find = (checks: readonly Check[], id: string): Check => {
  const hit = checks.find((c) => c.id === id);
  if (!hit) throw new Error(`no check ${id}: ${checks.map((c) => c.id).join(", ")}`);
  return hit;
};

test("a healthy machine is all OK, exits 0 and prints the summary line", async () => {
  const f = fixture();
  const checks = await runDoctor(f.deps);
  expect(checks.filter((c) => c.level !== "OK")).toEqual([]);
  expect(doctorExit(checks)).toBe(0);
  expect(renderDoctor(checks)).toContain(`DOCTOR ok=${checks.length} warn=0 fail=0`);
});

test("doctor only reads: no unit changes", async () => {
  const f = fixture();
  await runDoctor(f.deps);
  expect(f.calls.filter((c) => /^systemctl --user (enable|disable|start|stop|restart|daemon-reload)/.test(c) || /^kill /.test(c))).toEqual([]);
});

test("doctor warns when the installed lane sandbox differs from the template", async () => {
  const f = fixture();
  writeFileSync(join(f.deps.home, ".local", "bin", "lane-sandbox"), "old sandbox");
  const check = find(await runDoctor({ ...f.deps, run: async (argv) => (argv[1] === "--check" ? checked() : f.deps.run(argv, {})) }), "lane sandbox");
  expect(check).toMatchObject({ level: "WARN" });
  expect(check.detail).toContain("LANE_SANDBOX_OUTDATED");
});

test("doctor names the sensitive host paths a lane can read, probed through the installed wrapper", async () => {
  const f = fixture();
  const home = f.deps.home;
  const wrapper = join(home, ".local", "bin", "lane-sandbox");
  // A wrapper that hides nothing: the probe runs on the host as is.
  writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = --check ]; then echo DORI_LANE_FILES=1; exit 0; fi\nexec "$@"\n');
  chmodSync(wrapper, 0o755);
  for (const d of [".aws", ".ssh", ".config/gh", ".kube"]) mkdirSync(join(home, d), { recursive: true });
  for (const p of [".aws/credentials", ".ssh/id_rsa", ".ssh/id_rsa.pub", ".config/gh/hosts.yml"]) writeFileSync(join(home, p), "x");
  writeFileSync(join(home, ".netrc"), "");
  const backups = join(home, "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "snap"), "x");
  // Glob entries are probed match by match: the shared list's history files, the hide list's keys.
  writeFileSync(join(home, ".node_repl_history"), "x");
  mkdirSync(join(home, "keys"));
  writeFileSync(join(home, "keys", "a.pem"), "x");
  writeFileSync(join(home, "keys", "c.txt"), "x");
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `# backups\n${backups}\n${join(home, "keys", "*.pem")}\n`);
  const argvs: string[][] = [];
  const real = async (argv: readonly string[], opts?: { cwd?: string }): Promise<Ran> => {
    if (argv[0] !== "env") return f.deps.run(argv, {});
    argvs.push([...argv]);
    const child = Bun.spawn([...argv], { cwd: opts?.cwd, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
  };
  const check = find(await runDoctor({ ...f.deps, run: real }), "lane exposure");
  expect(argvs[0]?.slice(0, 3)).toEqual(["env", "DORI_LANE_KEY=doctor-probe", wrapper]);
  expect(check).toMatchObject({ level: "WARN", fix: expect.stringContaining("lane-sandbox-hide") });
  expect(check.detail).toContain("~/.aws");
  expect(check.detail).toContain("~/.ssh/id_rsa");
  expect(check.detail).toContain("~/backups");
  expect(check.detail).toContain("~/.node_repl_history");
  expect(check.detail).toContain("~/keys/a.pem");
  expect(check.detail).not.toContain("~/keys/c.txt");
  // gh's login file is no longer bound on purpose: a wrapper that hides nothing exposes it like any credential.
  expect(check.detail).toContain("~/.config/gh/hosts.yml");
  expect(check.detail).not.toContain("bound on purpose: ~/.config/gh");
  // Empty on the host (an empty file, an empty dir) or a public key: not probed.
  for (const no of ["~/.netrc", "~/.kube", "id_rsa.pub"]) expect(check.detail).not.toContain(no);

  // A wrapper under which the probe reads nothing: OK.
  writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = --check ]; then echo DORI_LANE_FILES=1; exit 0; fi\nexit 0\n');
  expect(find(await runDoctor({ ...f.deps, run: real }), "lane exposure")).toMatchObject({ level: "OK", detail: expect.stringContaining("none readable in a lane") });
});

test("doctor reports readable or hidden stores under TOODO_HOME and checks paths from that root's hide list", async () => {
  const f = fixture();
  const home = f.deps.home;
  const wrapper = join(home, ".local", "bin", "lane-sandbox");
  // A wrapper that hides nothing: whatever doctor probes shows up as readable.
  writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = --check ]; then echo DORI_LANE_FILES=1; exit 0; fi\nexec "$@"\n');
  chmodSync(wrapper, 0o755);
  const root = join(home, "srv", "toodo");
  mkdirSync(join(root, "data"), { recursive: true });
  mkdirSync(join(root, "backup", "pre-migrate-1"), { recursive: true });
  writeFileSync(join(root, "env"), "SECRET=1\n");
  writeFileSync(join(root, "data", "toodo.db"), "SQLite format 3\0");
  writeFileSync(join(root, "data", "web-token"), "fake-web-token\n");
  writeFileSync(join(root, "data", "mcp-token"), "fake-mcp-token\n");
  writeFileSync(join(root, "backup", "pre-migrate-1", "config.json"), "{}\n");
  mkdirSync(join(root, "runner", "keys"), { recursive: true });
  mkdirSync(join(root, "runner", "briefs"), { recursive: true });
  writeFileSync(join(root, "runner", "keys", "runner.key"), "key\n");
  writeFileSync(join(root, "runner", "briefs", "lane-b.1.token"), "token\n");
  writeFileSync(join(root, "runner", "briefs", "lane-b.md"), "brief\n");
  const notes = join(home, "notes");
  mkdirSync(notes);
  writeFileSync(join(notes, "n.md"), "x");
  writeFileSync(join(root, "lane-sandbox-hide"), `${notes}\n`);
  const real = async (argv: readonly string[], opts?: { cwd?: string }): Promise<Ran> => {
    if (argv[0] !== "env") return f.deps.run(argv, {});
    const child = Bun.spawn([...argv], { cwd: opts?.cwd, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
  };

  const deps = { ...f.deps, env: { ...f.deps.env, TOODO_HOME: root }, run: real };
  const check = find(await runDoctor(deps), "lane exposure");
  expect(check).toMatchObject({ level: "WARN", fix: expect.stringContaining("~/srv/toodo/lane-sandbox-hide") });
  for (const p of ["~/srv/toodo/env", "~/srv/toodo/data", "~/srv/toodo/backup", "~/srv/toodo/runner/keys", "~/srv/toodo/runner/briefs/lane-b.1.token", "~/notes"]) expect({ p, probed: check.detail.includes(p) }).toEqual({ p, probed: true });
  // Not secrets: the hide list itself and another lane's brief are readable by design.
  for (const p of ["~/srv/toodo/lane-sandbox-hide", "~/srv/toodo/runner/briefs/lane-b.md"]) expect({ p, probed: check.detail.includes(p) }).toEqual({ p, probed: false });

  // Model a lane that cannot open these fixture paths, while still executing the probe on any other paths.
  writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = --check ]; then echo DORI_LANE_FILES=1; exit 0; fi
if [ "$4" != lane-exposure ]; then exec "$@"; fi
for p do
  shift
  case "$p" in
    "$HOME/srv/toodo/env"|"$HOME/srv/toodo/data"|"$HOME/srv/toodo/backup"|"$HOME/srv/toodo/runner/keys"|"$HOME/srv/toodo/runner/briefs/lane-b.1.token"|"$HOME/notes") ;;
    *) set -- "$@" "$p" ;;
  esac
done
exec "$@"
`);
  expect(find(await runDoctor(deps), "lane exposure")).toMatchObject({ level: "OK", detail: "6 sensitive path(s) checked, none readable in a lane" });
});

test("doctor probes lane exposure through the shipped Linux template, whose lane input and output binds need existing sources", async () => {
  const f = fixture();
  const home = f.deps.home;
  copyFileSync(LANE_SANDBOX_TEMPLATE, join(home, ".local", "bin", "lane-sandbox"));
  chmodSync(join(home, ".local", "bin", "lane-sandbox"), 0o755);
  // Like bwrap, a --ro-bind or --bind whose source is missing fails the run; the command itself reads nothing.
  const bin = join(home, "fake-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "bwrap"), '#!/bin/sh\nprev=\nfor a do [ "$a" = -- ] && exit 0; case "$prev" in --ro-bind|--bind) [ -e "$a" ] || { echo "bwrap: Can\'t find source path $a: No such file or directory" >&2; exit 1; } ;; esac; prev=$a; done\nexit 0\n');
  chmodSync(join(bin, "bwrap"), 0o755);
  process.env.PATH = `${bin}:${PATH}`;
  mkdirSync(join(home, ".aws"));
  writeFileSync(join(home, ".aws", "credentials"), "x");
  const real = async (argv: readonly string[], opts?: { cwd?: string }): Promise<Ran> => {
    if (argv[0] !== "env" && argv[1] !== "--check") return f.deps.run(argv, {});
    const child = Bun.spawn([...argv], { cwd: opts?.cwd, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
  };
  const checks = await runDoctor({ ...f.deps, run: real });
  expect(find(checks, "lane sandbox")).toMatchObject({ level: "OK" });
  expect(find(checks, "lane exposure")).toMatchObject({ level: "OK", detail: expect.stringContaining("none readable in a lane") });
  // The probe lane's directories do not outlive the run.
  for (const n of ["doctor-probe.files", "doctor-probe.out"]) expect(existsSync(join(defaultRunnerDir(home), "briefs", n))).toBe(false);
});

test("doctor fails when a lane can connect to herdr-core's control socket or keeps an hc variable, and passes behind a wrapper that leaves it neither", async () => {
  const f = fixture();
  const home = f.deps.home;
  const wrapper = join(home, ".local", "bin", "lane-sandbox");
  const sock = join(home, "run", "herdr-core", "default.sock");
  mkdirSync(dirname(sock), { recursive: true });
  const server = Bun.listen({ unix: sock, socket: { data() {} } });
  const argvs: string[][] = [];
  const real = async (argv: readonly string[], opts?: { cwd?: string }): Promise<Ran> => {
    if (argv[0] !== "env") return f.deps.run(argv, {});
    argvs.push([...argv]);
    const child = Bun.spawn([...argv], { cwd: opts?.cwd, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
  };
  try {
    // A wrapper that runs the command as it is: the probe connects, and the hc variables reach it.
    writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = --check ]; then echo DORI_LANE_FILES=1; exit 0; fi\nexec "$@"\n');
    const exposed = find(await runDoctor({ ...f.deps, run: real }), "lane hc socket");
    expect(argvs.at(-1)?.slice(0, 2)).toEqual(["env", "DORI_LANE_KEY=doctor-probe"]);
    expect(argvs.at(-1)).toContain(wrapper);
    expect(exposed).toMatchObject({ level: "FAIL", fix: expect.stringContaining("dori update") });
    expect(exposed.detail).toContain(`a lane can connect to ${sock}`);
    expect(exposed.detail).toContain("HC_TERMINAL_ID");

    // A wrapper that unsets the variables and under which the socket is not there (the probe dials a missing path): OK.
    writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = --check ]; then echo DORI_LANE_FILES=1; exit 0; fi\nexec env -u HC_SOCKET -u HC_SESSION -u HC_TERMINAL_SOCKET -u HC_TERMINAL_ID -u HC_SCOPE "$1" "$2" "$3" /nonexistent/hc.sock\n');
    expect(find(await runDoctor({ ...f.deps, run: real }), "lane hc socket")).toMatchObject({ level: "OK", detail: "1 hc socket(s) checked, none reachable from a lane, and no hc variable reaches it" });
  } finally {
    server.stop(true);
  }
  // No hc socket on the host: nothing to probe.
  rmSync(dirname(sock), { recursive: true, force: true });
  expect(find(await runDoctor({ ...f.deps, run: real }), "lane hc socket")).toMatchObject({ level: "OK", detail: "no herdr-core (hc) control socket on this host" });
});

test("doctor separates writable paths without deletion and tolerates unknown explain modes", async () => {
  const f = fixture();
  const home = f.deps.home;
  const run = async (argv: readonly string[]): Promise<Ran> => argv.at(-1) === "--explain"
    ? ok(`rw /tmp\nw ${home}/notes\nw ${home}/private\nhide ${home}/private\nfuture /other\n`)
    : f.deps.run(argv, {});
  const check = find(await runDoctor({ ...f.deps, run }), "lane permissions");
  expect(check.detail.split("; each lane")[0]).toBe("writable: /tmp; writable, deletes refused: ~/notes; hidden: ~/private");
});

test("doctor shows what a lane may write and what it cannot see, read off the installed wrapper's --explain", async () => {
  const f = fixture();
  const home = f.deps.home;
  const wrapper = join(home, ".local", "bin", "lane-sandbox");
  // Exercise the original mount-only table even on a host with Landlock.
  writeFileSync(join(dirname(wrapper), "bun"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const backups = join(home, "backups");
  mkdirSync(join(backups, "granted"), { recursive: true });
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${backups}\n`);
  const argvs: string[][] = [];
  const real = async (argv: readonly string[], opts?: { cwd?: string }): Promise<Ran> => {
    if (argv[0] !== "env") return f.deps.run(argv, {});
    argvs.push([...argv]);
    // A runner grant under a hidden path: the table binds it, then hides it again.
    const child = Bun.spawn([...argv], { cwd: opts?.cwd, env: { PATH: `${dirname(wrapper)}:${process.env.PATH}`, HOME: home, LANE_SANDBOX_RW: join(backups, "granted") }, stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
  };
  const check = find(await runDoctor({ ...f.deps, run: real }), "lane permissions");
  expect(argvs).toContainEqual(["env", "DORI_LANE_KEY=doctor-probe", wrapper, "--explain"]);
  expect(check.level).toBe("OK");
  expect(check.detail).toMatch(/^writable: [^;]*~\/\.cache[^;]*; hidden: [^;]*~\/\.dori\/runner[^;]*~\/backups[^;]*; each lane adds /);
  // Hidden after it is bound, so not writable.
  expect(check.detail).not.toContain("~/backups/granted");
  expect(check.detail).toContain(`${wrapper} --explain`);

  const failing = async (argv: readonly string[]): Promise<Ran> => (argv.at(-1) === "--explain" ? { code: 2, out: "", err: "usage: lane-sandbox\n" } : f.deps.run(argv, {}));
  expect(find(await runDoctor({ ...f.deps, run: failing }), "lane permissions")).toMatchObject({ level: "WARN", detail: `${wrapper} --explain failed: usage: lane-sandbox` });
});

test("doctor warns about $HOME dot entries and ~/.dori entries a lane can read that dori does not know, unless hidden", async () => {
  const f = fixture();
  const home = f.deps.home;
  expect(find(await runDoctor(f.deps), "lane home entries")).toMatchObject({ level: "OK" });

  // Known: a shell file, a credential store (hidden by the sandbox), dori's own entries and its credential stores.
  for (const d of [".aws", ".config/gcloud", ".dori/research", ".dori/state", ".dori/lead"]) mkdirSync(join(home, d), { recursive: true });
  for (const p of [".zshrc", ".netrc", ".dori/env", ".dori/config.json"]) writeFileSync(join(home, p), "x");
  expect(find(await runDoctor(f.deps), "lane home entries")).toMatchObject({ level: "OK" });

  // Unknown: a new tool's dot dir, a stray file next to dori's env, and a hidden entry only once it is in the hide list.
  mkdirSync(join(home, ".newtool"), { recursive: true });
  mkdirSync(join(home, ".private"), { recursive: true });
  for (const p of [".dori/env.bak", ".dori/notes", "plain-file"]) writeFileSync(join(home, p), "x");
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `# owner's list\n${join(home, ".private")}\n`);
  const check = find(await runDoctor(f.deps), "lane home entries");
  expect(check).toMatchObject({ level: "WARN", detail: "a lane can read ~/.dori/env.bak, ~/.dori/notes, ~/.newtool, which dori does not know; check that none holds a credential", fix: expect.stringContaining("~/.dori/lane-sandbox-hide") });
  expect(doctorExit(await runDoctor(f.deps))).toBe(0);

  // No lane sandbox on Windows, so nothing to check there.
  expect((await runDoctor({ ...f.deps, platform: "win32" })).find((c) => c.id === "lane home entries")).toBeUndefined();
});

test("doctor fails a wrapper whose --check passes without the lane-files marker: the runner refuses its sandboxed lanes", async () => {
  const f = fixture();
  const check = find(await runDoctor({ ...f.deps, run: async (argv) => (argv[1] === "--check" ? ok() : f.deps.run(argv, {})) }), "lane sandbox");
  expect(check).toMatchObject({ level: "FAIL", detail: expect.stringContaining("LANE_FILES_SANDBOX_OLD"), fix: expect.stringContaining("dori update") });
});

test("doctor fails when the lane-sandbox wrapper is not installed", async () => {
  const f = fixture();
  rmSync(join(f.deps.home, ".local", "bin", "lane-sandbox"));
  const checks = await runDoctor(f.deps);
  expect(find(checks, "lane sandbox")).toMatchObject({ level: "FAIL", detail: expect.stringContaining("SANDBOX_MISSING"), fix: expect.stringContaining("dori update") });
  expect(doctorExit(checks)).toBe(1);
});

test("doctor fails when bwrap is not on PATH", async () => {
  const f = fixture({ deps: { which: () => undefined } });
  const checks = await runDoctor(f.deps);
  expect(find(checks, "lane sandbox")).toMatchObject({ level: "FAIL", detail: expect.stringContaining("bwrap is not on PATH") });
  expect(doctorExit(checks)).toBe(1);
});

test("doctor fails with the wrapper's stderr when lane-sandbox --check fails", async () => {
  const f = fixture();
  const wrapper = join(f.deps.home, ".local", "bin", "lane-sandbox");
  const check = find(await runDoctor({ ...f.deps, run: async (argv) => (argv[1] === "--check" ? { code: 3, out: "", err: "lane-sandbox: bwrap cannot create a sandbox\n" } : f.deps.run(argv, {})) }), "lane sandbox");
  expect(check).toMatchObject({ level: "FAIL", detail: expect.stringContaining(`${wrapper} --check failed: lane-sandbox: bwrap cannot create a sandbox`) });
});

test("on a Linux worker runner host doctor checks the wrapper dori runner install put in the runner's bin", async () => {
  const f = fixture();
  const runnerDir = defaultRunnerDir(f.deps.home);
  writeFileSync(join(runnerDir, RUNNER_PATHS.identity), JSON.stringify({ label: "worker" }));
  rmSync(join(f.deps.home, ".local", "bin", "lane-sandbox"));
  expect(find(await runDoctor(f.deps), "lane sandbox")).toMatchObject({ level: "FAIL", detail: expect.stringContaining(join(runnerDir, "bin", "lane-sandbox")), fix: expect.stringContaining("dori runner install") });
  mkdirSync(join(runnerDir, "bin"), { recursive: true });
  copyFileSync(LANE_SANDBOX_TEMPLATE, join(runnerDir, "bin", "lane-sandbox"));
  const run = async (argv: readonly string[]) => (argv.join(" ") === `${join(runnerDir, "bin", "lane-sandbox")} --check` ? checked() : f.deps.run(argv, {}));
  expect(find(await runDoctor({ ...f.deps, run }), "lane sandbox")).toMatchObject({ level: "OK" });
});

test("on a macOS worker runner host doctor checks the seatbelt wrapper in the runner's bin, without bwrap", async () => {
  const f = fixture({ deps: { platform: "darwin", which: () => undefined } });
  const runnerDir = defaultRunnerDir(f.deps.home);
  const wrapper = join(runnerDir, "bin", "lane-sandbox");
  writeFileSync(join(runnerDir, RUNNER_PATHS.identity), JSON.stringify({ label: "mini" }));
  expect(find(await runDoctor(f.deps), "lane sandbox")).toMatchObject({ level: "FAIL", detail: expect.stringContaining(wrapper), fix: expect.stringContaining("dori runner install") });
  mkdirSync(join(runnerDir, "bin"), { recursive: true });
  copyFileSync(LANE_SANDBOX_MACOS_TEMPLATE, wrapper);
  const run = async (argv: readonly string[]) => (argv.join(" ") === `${wrapper} --check` ? checked() : f.deps.run(argv, {}));
  expect(find(await runDoctor({ ...f.deps, run }), "lane sandbox")).toMatchObject({ level: "OK", detail: expect.stringContaining("seatbelt") });
  // The Linux wrapper on a Mac is outdated, not current.
  copyFileSync(LANE_SANDBOX_TEMPLATE, wrapper);
  expect(find(await runDoctor({ ...f.deps, run }), "lane sandbox")).toMatchObject({ level: "WARN", detail: expect.stringContaining("templates/lane-sandbox-macos.sh (LANE_SANDBOX_OUTDATED)"), fix: expect.stringContaining("dori runner install") });
});

test("the Windows logon task is named per user, with the characters a task name cannot hold replaced", () => {
  expect(windowsTaskName({ USERNAME: "alice" })).toBe("\\toodo\\toodo-server-alice");
  expect(windowsTaskName({ USERNAME: "Jane Doe" })).toBe("\\toodo\\toodo-server-Jane_Doe");
  expect(windowsTaskName({ USERNAME: "Ζωή" })).toBe("\\toodo\\toodo-server-___");
  expect(windowsTaskName({ USERNAME: "a😀b" })).toBe("\\toodo\\toodo-server-a_b");
  expect(windowsTaskName({})).toMatch(/^\\toodo\\toodo-server-[A-Za-z0-9._-]+$/);
});

test("doctor on a Windows host checks the logon task of the user running it", async () => {
  const f = fixture({ deps: { platform: "win32", which: () => undefined } });
  const queried: string[] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => {
    if (argv[0] !== "schtasks.exe") return f.deps.run(argv, {});
    queried.push(argv[3] ?? "");
    return argv[3] === "\\toodo\\toodo-server-Jane_Doe" ? ok(`"\\toodo\\toodo-server-Jane_Doe","N/A","Running"\r\n`) : no("ERROR: The system cannot find the file specified.");
  };
  const deps = { ...f.deps, env: { ...f.deps.env, USERNAME: "Jane Doe" }, run };
  expect(find(await runDoctor(deps), "logon task toodo-server")).toMatchObject({ level: "OK", detail: "\\toodo\\toodo-server-Jane_Doe Running (it runs at each sign-in to Windows)" });
  expect(queried).toEqual(["\\toodo\\toodo-server-Jane_Doe"]);
  const other = { ...deps, env: { ...deps.env, USERNAME: "someone" } };
  expect(find(await runDoctor(other), "logon task toodo-server")).toMatchObject({ level: "FAIL", detail: "\\toodo\\toodo-server-someone is not registered", fix: "toodo init" });
});

test("doctor warns, without failing, that a Windows host's lanes run without a sandbox", async () => {
  const f = fixture({ deps: { platform: "win32", which: () => undefined } });
  rmSync(join(f.deps.home, ".local", "bin", "lane-sandbox"));
  const check = find(await runDoctor(f.deps), "lane sandbox");
  expect(check).toMatchObject({ level: "WARN", detail: expect.stringContaining("Windows has no lane sandbox") });
});

test("doctor names each runner opted into lanes without a sandbox", async () => {
  const f = fixture({});
  const checks = runnerChecks({ ...f.deps, config: { ...f.deps.config, runners: { mini: { allowUnsandboxed: true }, box: {} } } });
  expect(checks.find((c) => c.id === "runner mini sandbox")).toMatchObject({ level: "WARN", detail: expect.stringContaining("runner mini is opted in with runners.mini.allowUnsandboxed, so its lanes run WITHOUT a sandbox") });
  expect(checks.find((c) => c.id === "runner box sandbox")).toBeUndefined();
});

test("doctor warns when the obsolete local runner unit is enabled", async () => {
  const f = fixture({ run: { "systemctl --user is-enabled dori-runner.service": ok("enabled") } });
  expect(find(await runDoctor(f.deps), "runner unit")).toMatchObject({ level: "WARN", detail: expect.stringContaining("supervisor runs the local runner itself") });
});

test("doctor warns when a lead restart is pending without consuming it or touching the warm lead", async () => {
  const f = fixture();
  const request = { id: "restart-doctor-177", at: NOW, models: [{ model: "qa/lead", thinking: "high" }, { model: "qa/fallback" }] };
  writeFileSync(join(f.deps.config.stateDir, "lead-restart.json"), JSON.stringify(request));
  const checks = await runDoctor(f.deps);
  const check = find(checks, "lead restart");
  expect(check.level).toBe("WARN");
  for (const value of [request.id, "qa/lead", "high", "qa/fallback"]) expect(check.detail).toContain(value);
  expect(doctorExit(checks)).toBe(0);
  expect(pendingLeadRestart(f.deps.config.stateDir)).toEqual({ ...request, explicit: true });
  expect(f.calls).toEqual(expect.arrayContaining(["hc --json ls"]));
  expect(f.calls.filter((c) => c.startsWith("hc ") && !["hc --version", "hc --json ls", "hc --json get t1"].includes(c))).toEqual([]);
});

test("doctor warns when lead wakes not from owner messages exceed the 24-hour threshold, naming their top trigger", async () => {
  const f = fixture();
  const wakes = (trigger: string[], n: number, from: number) => Array.from({ length: n }, (_, i) => ({ at: NOW - from - i, session: "lead", trigger, kinds: {} }));
  const dir = f.deps.config.stateDir;
  writeWakes(dir, wakes(["INBOUND"], 25, 0));
  expect((await runDoctor(f.deps)).some((check) => check.id === "lead wakes")).toBe(false);
  writeWakes(dir, [...wakes(["INBOUND"], 25, 0), ...wakes(["HOST_GUARD OFFLINE"], 15, 100), ...wakes(["LANE_REPORT"], 6, 200)]);
  const check = find(await runDoctor(f.deps), "lead wakes");
  expect(check).toMatchObject({
    level: "WARN", detail: "21 lead wakes not from owner messages in the last 24 hours (threshold 20; lane 6, noise 15); most from HOST_GUARD OFFLINE (15)",
  });
  expect(doctorExit([check])).toBe(0);
});

test("with toodo.service running the supervisor, doctor checks that unit and fails dori-supervisor.service beside it", async () => {
  const host = {
    "systemctl --user is-enabled toodo.service": ok("enabled"),
    "systemctl --user is-active toodo.service": ok("active"),
    "systemctl --user show toodo.service --property=WorkingDirectory --value": ok("/work"),
  };
  const moved = fixture({ run: { ...host, "systemctl --user is-enabled dori-supervisor.service": no("disabled"), "systemctl --user is-active dori-supervisor.service": no("inactive", 3) }, deps: { unit: "toodo.service" } });
  const checks = await runDoctor(moved.deps);
  expect(find(checks, "unit toodo")).toMatchObject({ level: "OK", detail: "enabled, active" });
  expect(checks.some((c) => c.id === "unit dori-supervisor")).toBe(false);
  expect(find(checks, "supervisor WorkingDirectory")).toMatchObject({ level: "OK", detail: "/work" });
  const both = fixture({ run: host, deps: { unit: "toodo.service" } });
  const twice = await runDoctor(both.deps);
  expect(find(twice, "unit dori-supervisor")).toMatchObject({ level: "FAIL", fix: "systemctl --user disable --now dori-supervisor.service" });
});

test("a release checks the Toodo unit, not the legacy unit, before init starts it", async () => {
  const f = fixture({ run: {
    "systemctl --user is-enabled toodo.service": ok("enabled"),
    "systemctl --user is-active toodo.service": no("inactive", 3),
    "systemctl --user is-enabled dori-supervisor.service": no("not-found", 4),
    "systemctl --user is-active dori-supervisor.service": no("inactive", 3),
    "systemctl --user show toodo.service --property=WorkingDirectory --value": ok("\n"),
  } });
  const unit = await doctorSupervisorUnit(f.deps.run, "/bundle/dori-src", (path) => path === "/bundle/bin/toodo");
  const checks = await runDoctor({ ...f.deps, unit });
  expect(find(checks, "unit toodo")).toMatchObject({ level: "FAIL", detail: "enabled, inactive" });
  expect(checks.some((c) => c.id === "unit dori-supervisor" || c.id === "supervisor WorkingDirectory")).toBe(false);
  expect(await doctorSupervisorUnit(f.deps.run, "/checkout", () => false)).toBe("dori-supervisor.service");
});

test("an inactive supervisor is FAIL with the enable command and exit 1; not-found points at setup", async () => {
  const down = fixture({ run: { "systemctl --user is-active dori-supervisor.service": no("inactive", 3) } });
  const checks = await runDoctor(down.deps);
  expect(find(checks, "unit dori-supervisor")).toMatchObject({ level: "FAIL", fix: "systemctl --user enable --now dori-supervisor.service" });
  expect(doctorExit(checks)).toBe(1);
  const missing = fixture({ run: { "systemctl --user is-enabled hc-core.service": no("not-found", 4), "systemctl --user is-active hc-core.service": no("inactive", 3) } });
  expect(find(await runDoctor(missing.deps), "unit hc-core")).toMatchObject({ level: "FAIL", fix: "dori setup --autostart" });
});

test("a legacy presence unit or a stray process is WARN (exit stays 0) with its own fix", async () => {
  const unit = fixture({ run: { "systemctl --user is-enabled dori-presence.service": ok("enabled"), "systemctl --user is-active dori-presence.service": ok("active") } });
  const a = await runDoctor(unit.deps);
  expect(find(a, "legacy presence")).toMatchObject({ level: "WARN", fix: "systemctl --user disable --now dori-presence.service" });
  expect(doctorExit(a)).toBe(0);
  const proc = fixture({ run: { "pgrep -f (dori|cli\\.ts) presence": ok("4242") } });
  const b = await runDoctor(proc.deps);
  expect(find(b, "legacy presence")).toMatchObject({ level: "WARN", fix: "kill 4242" });
  expect(doctorExit(b)).toBe(0);
});

test("hc: a missing or too old binary is FAIL with the installer, an unreachable core is FAIL with the unit start", async () => {
  const healthy = await runDoctor(fixture().deps);
  expect(find(healthy, "hc")).toMatchObject({ level: "OK", detail: "hc 0.1.22" });
  expect(find(healthy, "hc core")).toMatchObject({ level: "OK", detail: "reachable, 1 terminal" });
  const missing = await runDoctor(fixture({ run: { "hc --version": { code: 127, out: "", err: "hc: command not found" } } }).deps);
  expect(find(missing, "hc")).toMatchObject({ level: "FAIL", detail: "hc is not on PATH", fix: expect.stringContaining("install.sh | sh") });
  expect(missing.find((c) => c.id === "hc core")).toBeUndefined();
  expect(find(await runDoctor(fixture({ run: { "hc --version": ok("hc 0.1.3") } }).deps), "hc")).toMatchObject({ level: "FAIL", detail: "hc 0.1.3 is older than 0.1.22" });
  const down = await runDoctor(fixture({ run: { "hc --json ls": no("cannot reach the core", 1) } }).deps);
  expect(find(down, "hc core")).toMatchObject({ level: "FAIL", fix: "systemctl --user start hc-core.service (or hc server start)" });
  expect(find(down, "leadPane")).toMatchObject({ level: "FAIL", detail: "cannot list hc terminals" });
});

test("doctor never checks herdr: no herdr unit, binary or pane is read, and a missing lead pane record is a WARN the supervisor fixes", async () => {
  const f = fixture({ deps: { config: { ...fixture().deps.config, leadPane: "" } } });
  const checks = await runDoctor(f.deps);
  expect(find(checks, "leadPane")).toMatchObject({ level: "WARN", fix: "systemctl --user restart dori-supervisor.service" });
  // herdr-core is hc's own name (its socket and state dirs) and herdr-panes.json the kept state file; herdr itself is never named or run.
  expect(checks.filter((c) => /herdr(?!-core|-panes\.json)/i.test(`${c.id} ${c.detail} ${c.fix ?? ""}`))).toEqual([]);
  expect(f.calls.filter((c) => /herdr(?!-core)/.test(c))).toEqual([]);
});

test("missing WorkingDirectory, missing dirs, missing config keys and a missing lead pane are FAIL", async () => {
  const wd = fixture({ run: { "systemctl --user show dori-supervisor.service --property=WorkingDirectory --value": ok("") } });
  expect(find(await runDoctor(wd.deps), "supervisor WorkingDirectory").detail).toContain("200/CHDIR");
  const dirs = fixture({ deps: { exists: (p) => p === "/work" } });
  const c = await runDoctor(dirs.deps);
  expect(find(c, "stateDir")).toMatchObject({ level: "FAIL" });
  expect(find(c, "leadCwd").fix).toStartWith("mkdir -p ");
  const keys = fixture({ deps: { config: { ...fixture().deps.config, defaultModel: "" } } });
  const k = find(await runDoctor(keys.deps), "config");
  expect(k.level).toBe("FAIL");
  expect(k.detail).toContain("defaultModel");
  const lead = fixture({ run: { "hc --json ls": ok(JSON.stringify({ terminals: [] })) } });
  expect(find(await runDoctor(lead.deps), "leadPane")).toMatchObject({ level: "FAIL", fix: "dori lead-restart" });
  const bad = fixture({ deps: { configError: "Unexpected token" } });
  expect(find(await runDoctor(bad.deps), "config")).toMatchObject({ level: "FAIL" });
});

test("a set but blank leadModel or leadThinking is WARN; set or absent says nothing", async () => {
  const config = fixture().deps.config;
  const blank = find(await runDoctor(fixture({ deps: { config: { ...config, leadModel: " ", leadThinking: "high" } } }).deps), "lead command");
  expect(blank).toMatchObject({ level: "WARN" });
  expect(blank.detail).toStartWith("leadModel set but blank");
  const set = await runDoctor(fixture({ deps: { config: { ...config, leadModel: "m/lead", leadThinking: "high" } } }).deps);
  expect(set.find((c) => c.id === "lead command")).toBeUndefined();
});

test("autopilot quota names the judged provider and its source; derived suggests pinning, no provider is WARN", async () => {
  const config = fixture().deps.config;
  const derived = find(await runDoctor(fixture({ deps: { config: { ...config, defaultModel: "anthropic-subscription/m" } } }).deps), "autopilot quota");
  expect(derived).toMatchObject({ level: "OK" });
  expect(derived.detail).toStartWith("judges claude-sdk-oauth (from defaultModel anthropic-subscription/m); set autopilot.quotaProvider");
  const pinned = find(await runDoctor(fixture({ deps: { config: { ...config, autopilot: { ...config.autopilot, quotaProvider: "anthropic" } } } }).deps), "autopilot quota");
  expect(pinned).toEqual({ id: "autopilot quota", level: "OK", detail: "judges anthropic (autopilot.quotaProvider)" });
  const none = find(await runDoctor(fixture({ deps: { config: { ...config, defaultModel: "bare-model" } } }).deps), "autopilot quota");
  expect(none).toMatchObject({ level: "WARN" });
  expect(none.detail).toContain("cannot judge quota");
  expect(none.fix).toContain("set autopilot.quotaProvider");
});

test("heartbeat: a fresh one is OK; no file or a stale one is FAIL with the restart fix", async () => {
  expect(find(await runDoctor(fixture({ gateway: "live" }).deps), "heartbeat").level).toBe("OK");
  for (const g of ["none", "stale"] as const) expect(find(await runDoctor(fixture({ gateway: g }).deps), "heartbeat")).toMatchObject({ level: "FAIL", fix: "systemctl --user restart dori-supervisor.service" });
});

test("the Toodo chat is checked: reachable is OK with the owner messages waiting, unreachable is FAIL", async () => {
  const f = fixture({ deps: { toodoChat: async () => 2 } });
  expect(find(await runDoctor(f.deps), "toodo chat")).toMatchObject({ level: "OK", detail: "reachable; 2 owner messages waiting" });
  expect(find(await runDoctor({ ...f.deps, toodoChat: async () => { throw new Error("connection refused"); } }), "toodo chat").level).toBe("FAIL");
});

const GH_USER = "gh api --hostname github.com user --jq .login";
const SSH = "ssh -oBatchMode=yes -T git@github.com";

test("gh: signed in is OK with its version, login and where the sign-in comes from", async () => {
  const f = fixture();
  const stored = find(await githubSignInChecks(f.deps), "gh");
  expect(stored.level).toBe("OK");
  for (const part of ["2.63.0", "as ana", "stored"]) expect(stored.detail).toContain(part);
  const env = find(await githubSignInChecks({ ...f.deps, env: { ...f.deps.env, GH_TOKEN: "env-secret" } }), "gh");
  expect(env.level).toBe("OK");
  expect(env.detail).toContain("GH_TOKEN");
  expect(env.detail).not.toContain("env-secret");
});

test("gh: missing or signed out is FAIL with the fix, GitHub out of reach is WARN", async () => {
  const gone = { code: 127, out: "", err: "gh: not found" };
  const missing = find(await githubSignInChecks(fixture({ run: { "gh --version": gone, [GH_USER]: gone } }).deps), "gh");
  expect(missing).toMatchObject({ level: "FAIL", fix: expect.stringContaining("https://cli.github.com") });
  const signedOut = find(await githubSignInChecks(fixture({ run: { [GH_USER]: { code: 4, out: "", err: "not logged in" } } }).deps), "gh");
  expect(signedOut).toMatchObject({ level: "FAIL", fix: expect.stringContaining("gh auth login") });
  const offline = find(await githubSignInChecks(fixture({ run: { [GH_USER]: { code: 1, out: "", err: "error connecting to api.github.com" } } }).deps), "gh");
  expect(offline.level).toBe("WARN");
});

test("git push: an https sign-in is OK with its username, and SSH is not tried", async () => {
  const f = fixture();
  const checks = await runDoctor(f.deps);
  expect(find(checks, "git push")).toMatchObject({ level: "OK", detail: "https://github.com as ana" });
  expect(f.calls).not.toContain(SSH);
  expect(renderDoctor(checks)).not.toContain("git-secret");
});

test("git push: a token stored as the username is not printed", async () => {
  const token = `ghp_${"a".repeat(36)}`;
  const checks = await githubSignInChecks(fixture({ run: { "git credential fill": ok(`username=${token}\npassword=x-oauth-basic`) } }).deps);
  expect(find(checks, "git push").level).toBe("OK");
  expect(renderDoctor(checks)).not.toContain(token);
});

test("git push: without an https sign-in GitHub's SSH greeting is OK for SSH origins only, else FAIL with the fix", async () => {
  const none = { "git credential fill": no("", 128) };
  const greeting = "Hi ana! You've successfully authenticated, but GitHub does not provide shell access.";
  const ssh = find(await githubSignInChecks(fixture({ run: { ...none, [SSH]: { code: 1, out: "", err: greeting } } }).deps), "git push");
  expect(ssh.level).toBe("OK");
  for (const part of ["as ana", "SSH origin"]) expect(ssh.detail).toContain(part);
  const denied = find(await githubSignInChecks(fixture({ run: { ...none, [SSH]: { code: 255, out: "", err: "git@github.com: Permission denied (publickey)." } } }).deps), "git push");
  expect(denied).toMatchObject({ level: "FAIL", fix: expect.stringContaining("gh auth setup-git") });
});

test("git push: without a runner directory the sign-in cannot be checked, a WARN", async () => {
  const f = fixture();
  rmSync(defaultRunnerDir(f.deps.home), { recursive: true });
  expect(find(await githubSignInChecks(f.deps), "git push").level).toBe("WARN");
});

test("a worker host is not asked for a gh sign-in, which only the lead host uses", async () => {
  const f = fixture();
  writeFileSync(join(defaultRunnerDir(f.deps.home), RUNNER_PATHS.identity), JSON.stringify({ label: "worker" }));
  expect((await githubSignInChecks(f.deps)).map((c) => c.id)).toEqual(["git push"]);
});

test("the GitHub App line says it only delivers webhooks and is not checked", async () => {
  const app = find(await runDoctor(fixture().deps), "github app");
  expect(app).toMatchObject({ level: "OK", detail: expect.stringContaining("only delivers webhooks") });
});

test("tools and disk: missing git, jq or bun are FAIL; free space under the guard is WARN", async () => {
  const f = fixture({ run: { "git --version": { code: 127, out: "", err: "" }, "jq --version": { code: 127, out: "", err: "" }, "bun --version": { code: 127, out: "", err: "" } } });
  const checks = await runDoctor(f.deps);
  expect(find(checks, "git").level).toBe("FAIL");
  expect(find(checks, "jq").level).toBe("FAIL");
  expect(find(checks, "bun").level).toBe("FAIL");
  const low = fixture({ free: 5 });
  const d = find(await runDoctor(low.deps), "disk");
  expect(d.level).toBe("WARN");
  expect(d.detail).toContain("diskFreeMinGb is 50");
});

test("gatewayView ages with the injected clock", () => {
  const s = { pid: 1, at: 1000 };
  expect(gatewayView(s, 1000 + 59_000).state).toBe("live");
  expect(gatewayView(s, 1000 + 61_000).state).toBe("stale");
});

test("a leadCwd that is not its own realpath is a WARN naming the real path", async () => {
  const f = fixture();
  const real = realpathSync(f.deps.config.stateDir);
  const link = join(f.deps.home, "lead-link");
  symlinkSync(real, link);
  const deps = { ...f.deps, exists: existsSync };
  expect(find(await runDoctor({ ...deps, config: { ...deps.config, leadCwd: real } }), "leadCwd").level).toBe("OK");
  const checks = await runDoctor({ ...deps, config: { ...deps.config, leadCwd: link } });
  const check = find(checks, "leadCwd realpath");
  expect(check.level).toBe("WARN");
  expect(check.detail).toContain(real);
  expect(check.fix).toContain(real);
});

test("memory check: omo's repo for leadCwd, WARN over humanMaxKb or when nothing is found", async () => {
  const f = fixture();
  const real = { ...f.deps, exists: existsSync };
  expect(find(await runDoctor(real), "memory check").level).toBe("OK");
  const discovered = { ...real, config: { ...real.config, memoryCheck: { ...real.config.memoryCheck, repo: "" } } };
  const missing = find(await runDoctor(discovered), "memory check");
  expect(missing.level).toBe("WARN");
  expect(missing.fix).toContain("leadCwd");
  const agent = join(f.deps.home, ".omo", "memory", "agents", `lead-${createHash("sha256").update(f.deps.config.leadCwd).digest("hex").slice(0, 8)}`, "repo", "system");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "human.md"), "x".repeat(16 * 1024));
  const over = find(await runDoctor(discovered), "memory check");
  expect(over.level).toBe("WARN");
  expect(over.detail).toContain(agent);
  expect(over.detail).toContain("over memoryLimits.humanMaxKb 15");
});

test("item 6: doctor fails on lanes whose recovery is exhausted and warns on lanes still pending recovery", async () => {
  const f = fixture();
  const registry = new Registry(f.deps.config.stateDir);
  const base = { title: "t", thread: "none", brief: "/b", done: "d", openedAt: new Date(NOW).toISOString() };
  await registry.write({ ...base, key: "dead-lane", recoveryPending: true, recoveryAttempts: 3, recoveryExhausted: true } as Parameters<Registry["write"]>[0]);
  await registry.write({ ...base, key: "held-lane", recoveryPending: true } as Parameters<Registry["write"]>[0]);
  await registry.write({ ...base, key: "fine-lane" });
  const checks = (await runDoctor(f.deps)).filter((c) => c.id === "lane recovery");
  expect(checks.map((c) => [c.level, c.detail])).toEqual([
    ["FAIL", "exhausted, not relaunched: dead-lane (3 attempts)"],
    ["WARN", "pending: held-lane"],
  ]);
  expect(doctorExit(await runDoctor(f.deps))).toBe(1);
});


test("doctor names each config value's source: file, default, env or derived, and warns on keys it does not read", async () => {
  const f = fixture();
  const path = join(f.deps.home, "config.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 10, defaultModel: "p/m", discordChannels: ["500"], laneThinking: "high" }));
  const config = await loadConfig(path, f.deps.home);
  const checks = configSources({ ...f.deps, config, configPath: path, env: { DORI_STATE_DIR: config.stateDir } });
  expect(find(checks, "config.defaultModel").detail).toStartWith("file: ");
  expect(find(checks, "config.worktreeRoot").detail).toBe('default: ""');
  expect(find(checks, "config.stateDir").detail).toStartWith("env DORI_STATE_DIR: ");
  expect(find(checks, "config.leadThinking").detail).toBe("unset: (none)");
  expect(find(checks, "config ignored keys")).toMatchObject({ level: "WARN", detail: expect.stringMatching(/^discordChannels, laneThinking in /) });
});

test("worktree records: a moved record gets the repair fix, a gone one prune; data usage is measured and cached for status", async () => {
  const f = fixture();
  const home = f.deps.home;
  const root = join(home, "srv", "toodo");
  const repo = join(root, "repos", "toodo");
  mkdirSync(join(repo, ".git", "worktrees", "moved"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/toodo.git\n');
  writeFileSync(join(repo, ".git", "worktrees", "moved", "gitdir"), "/old/wt/moved/.git\n");
  mkdirSync(join(root, "worktree", "moved"), { recursive: true });
  writeFileSync(join(root, "worktree", "moved", ".git"), `gitdir: ${join(repo, ".git", "worktrees", "moved")}\n`);
  const porcelain = `worktree ${repo}\nHEAD 1\n\nworktree /old/wt/moved\nHEAD 2\nprunable gitdir file points to non-existent location\n\nworktree /old/wt/gone\nHEAD 3\nprunable gitdir file points to non-existent location\n`;
  const calls: string[] = [];
  const run = async (argv: readonly string[]): Promise<Ran> => {
    calls.push(argv.join(" "));
    if (argv.join(" ") === `git -C ${repo} worktree list --porcelain`) return ok(porcelain);
    if (argv[0] === "du") return ok(`${argv[2]?.endsWith("/worktree") ? 2048 : 1024}\t${argv[2]}\n`);
    return f.deps.run(argv, {});
  };
  const checks = await runDoctor({ ...f.deps, env: { ...f.deps.env, TOODO_HOME: root }, run });
  expect(find(checks, "worktree records")).toEqual({
    id: "worktree records", level: "WARN",
    detail: `${repo}: moved without repair /old/wt/moved -> ${join(root, "worktree", "moved")}; ${repo}: gone /old/wt/gone`,
    fix: `git -C ${repo} worktree repair ${join(root, "worktree", "moved")}; git -C ${repo} worktree prune (repair before prune)`,
  });
  expect(find(checks, "unregistered worktrees")).toMatchObject({ level: "OK", detail: "none (0 standalone clone(s), 0 without git)" });
  expect(find(checks, "data usage")).toMatchObject({ level: "OK", detail: "~/srv/toodo 3M: worktree 2M, repos 1M; 0 config backup(s)" });
  expect(readDataUsage(f.deps.config.stateDir)).toMatchObject({ root, totalKb: 3072 });
  expect(calls.filter((c) => / worktree (repair|prune|remove)/.test(c))).toEqual([]);
});
