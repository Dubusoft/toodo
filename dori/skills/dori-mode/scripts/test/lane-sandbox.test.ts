import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { SENSITIVE } from "../src/doctor.ts";
import { CREDENTIAL_DENY, installedLaneSandbox, LANE_SANDBOX_MACOS_TEMPLATE, LANE_SANDBOX_TEMPLATE, laneSandboxScript, refreshLaneSandbox, ROOT_DENY, RUNNER_DENY } from "../src/lane-sandbox-install.ts";
import { LINUX_TEMPLATE_BASH } from "./linux-template-bash.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tempDir = (): string => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dori-sandbox-"));
  dirs.push(d);
  return d;
};

/**
 * The Linux template installed as a wrapper in a directory of its own: the wrapper writes its Landlock guard file
 * beside its resolved path, which must land in neither the repository nor a test's fixture.
 */
const wrapperDir = realpathSync(mkdtempSync(join(tmpdir(), "lane-sandbox-wrapper-")));
const LINUX_WRAPPER = join(wrapperDir, "lane-sandbox");
const GUARD_FILE = join(wrapperDir, "lane-landlock.ts");
copyFileSync(LANE_SANDBOX_TEMPLATE, LINUX_WRAPPER);
afterAll(() => rmSync(wrapperDir, { recursive: true, force: true }));
/** The bash the Linux wrapper runs under, and the tests that need one able to run it all the way. */
const LINUX_BASH = LINUX_TEMPLATE_BASH ?? Bun.which("bash") ?? "bash";
const linuxTest = test.skipIf(LINUX_TEMPLATE_BASH === undefined);

const guardWarning = "lane-sandbox: warning: deletion guard is off (requires Bun and Landlock ABI 2 or later)\n";

/**
 * Control the host probe independently of the kernel running these mount tests. The fake answers only the probe the
 * lane's own command line uses, `bun <guard file> --probe` from /, and only when that file holds the guard, so a probe
 * that drifts from the lane's command line fails.
 */
const fakeBun = (bin: string, available: boolean) => {
  const probe = `[ "$#" = 2 ] && [ "$1" = "${GUARD_FILE}" ] && [ "$2" = --probe ] && [ "$PWD" = / ] || exit 2\n`
    + `while IFS= read -r line; do case "$line" in *landlock_restrict_self*) exit ${available ? 0 : 1} ;; esac; done < "$1"\n`;
  writeFileSync(join(bin, "bun"), `#!/bin/sh\n${probe}exit 2\n`, { mode: 0o755 });
};

/** Record the original mount-only argv with a recording bwrap and no Landlock, even on a recent Linux host. */
const sandboxArgv = async (home: string, env: Record<string, string>, work = join(home, "work"), err = ""): Promise<string[]> => {
  const bin = join(home, "fake-bin");
  // Outside $HOME (--explain would list it) and outside the repo, in a dir of its own.
  const out = join(mkdtempSync(join(tmpdir(), "bwrap-argv-")), "argv");
  dirs.push(dirname(out));
  mkdirSync(bin, { recursive: true });
  fakeBun(bin, false);
  writeFileSync(join(bin, "bwrap"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${out}"\n`);
  chmodSync(join(bin, "bwrap"), 0o755);
  mkdirSync(work, { recursive: true });
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "true"], { cwd: work, env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  expect({ code: await child.exited, err: await new Response(child.stderr).text() }).toEqual({ code: 0, err: err + guardWarning });
  return readFileSync(out, "utf8").split("\n");
};

/** The argv index of the empty read-only file bound over `path`, which is how a hidden file shows (-1 when there is none). */
const hiddenFile = (argv: string[], path: string): number => argv.findIndex((a, i) => a === "--ro-bind-data" && argv[i + 2] === path);

test("the real BrowserSkill home is bound read-only, including an explicit BSK_HOME", async () => {
  const home = join(tempDir(), "home");
  const bskHome = join(home, ".bsk");
  mkdirSync(bskHome, { recursive: true });
  const bind = (argv: string[], path: string) => argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === path && argv[i + 2] === path);
  // ~/.bsk is a top-level entry of $HOME, bound read-write with the others; the read-only bind after it wins.
  const lastReadWrite = (argv: string[], path: string) => argv.findLastIndex((a, i) => (a === "--bind" || a === "--bind-try") && (argv[i + 1] === path || argv[i + 2] === path));

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });
  expect(bind(argv, bskHome)).toBeGreaterThan(-1);
  expect(bind(argv, bskHome)).toBeGreaterThan(lastReadWrite(argv, bskHome));

  const customBskHome = tempDir();
  const customArgv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", BSK_HOME: customBskHome });
  expect(bind(customArgv, customBskHome)).toBeGreaterThan(-1);
  expect(lastReadWrite(customArgv, customBskHome)).toBe(-1);
});

linuxTest("a sandboxed lane reads the runner dir read-only, its own token and the lane socket included, but not the runner's keys, state, outbox, other sockets or any other lane's token, nor the env file", async () => {
  const home = join(tempDir(), "home");
  const runner = join(home, ".dori", "runner");
  for (const d of ["briefs", "sock", "bin", "keys", "relay", "bodies", "logs", "lanes/lane-b"]) mkdirSync(join(runner, d), { recursive: true });
  const own = join(runner, "briefs", "lane-a.2.token");
  for (const f of [own, join(runner, "briefs", "lane-b.1.token"), join(runner, "briefs", "lane-a.md"), join(runner, "briefs", "lane-b.md"), join(home, ".dori", "env"),
    join(runner, "keys", "runner.key"), join(runner, "state.sqlite"), join(runner, "state.sqlite-wal"), join(runner, "outbox.sqlite"), join(runner, "runner.log"), join(runner, "runner.json")]) writeFileSync(f, "x");

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: own });

  const tokenBind = argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === own && argv[i + 2] === own);
  const runnerRo = argv.findIndex((a, i) => a === "--remount-ro" && argv[i + 1] === runner);
  expect(tokenBind).toBeGreaterThan(-1);
  // The token's mount point has to exist before the runner dir's tmpfs turns read-only.
  expect(tokenBind).toBeLessThan(runnerRo);
  expect(argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === runner)).toBeGreaterThan(-1);
  const runnerPaths = [...new Set(argv.filter((a) => a.startsWith(runner)))].sort();
  expect(runnerPaths).toEqual([
    runner, join(runner, "bin"), join(runner, "briefs"), join(runner, "briefs", "lane-a.2.token"), join(runner, "briefs", "lane-a.files"), join(runner, "briefs", "lane-a.md"),
    join(runner, "briefs", "lane-a.out"), join(runner, "briefs", "lane-b.md"), join(runner, "lanes"), join(runner, "logs"), join(runner, "runner.json"), join(runner, "runner.log"),
    join(runner, "sock"), join(runner, "sock", "lane.d"),
  ].sort());
  // What is not a secret is bound back read-only, before the tmpfs turns read-only.
  for (const p of [join(runner, "briefs", "lane-b.md"), join(runner, "lanes"), join(runner, "logs")]) {
    expect({ p, at: argv.flatMap((a, i) => (argv[i + 1] === p && argv[i + 2] === p ? [a] : [])) }).toEqual({ p, at: ["--ro-bind-try"] });
    expect(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === p)).toBeLessThan(runnerRo);
  }
  // sock itself is only a mount point (--dir); the lane socket's directory is the one thing bound into it. A directory,
  // not the socket file: a restarted runner's new socket at the same path shows through a directory bind only.
  expect(argv.flatMap((a, i) => (argv[i + 1] === join(runner, "sock") ? [a] : []))).toEqual(["--dir"]);
  const laneDir = join(runner, "sock", "lane.d");
  expect(argv.flatMap((a, i) => (argv[i + 1] === laneDir && argv[i + 2] === laneDir ? [a] : []))).toEqual(["--ro-bind-try"]);
  const input = join(runner, "briefs", "lane-a.files"), output = join(runner, "briefs", "lane-a.out");
  expect(argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === input && argv[i + 2] === input)).toBeLessThan(runnerRo);
  expect(argv.findIndex((a, i) => a === "--dir" && argv[i + 1] === output)).toBeLessThan(runnerRo);
  expect(argv.findIndex((a, i) => a === "--bind" && argv[i + 1] === output && argv[i + 2] === output)).toBeGreaterThan(runnerRo);
  // A worker host's dori lives in bin: bound read-only, never read-write, so a lane cannot rewrite what the runner runs.
  const bin = join(runner, "bin");
  expect(argv.flatMap((a, i) => (argv[i + 1] === bin && argv[i + 2] === bin ? [a] : []))).toEqual(["--ro-bind-try"]);
  // The env file shows only as hidden: an empty read-only file over it, after the runner dir.
  const env = join(home, ".dori", "env");
  expect(argv.flatMap((a, i) => (argv[i + 2] === env ? [a] : []))).toEqual(["--ro-bind-data"]);
  expect(hiddenFile(argv, env)).toBeGreaterThan(runnerRo);
  expect(argv.indexOf(env)).toBeGreaterThan(runnerRo);
});

test("the install wrapper's optional input binds the missing input and output directories with the -try forms, and an unknown LANE_SANDBOX_INPUT is refused", async () => {
  const home = tempDir(), work = join(home, "work");
  mkdirSync(work);
  const argvFile = join(home, "argv");
  // Like real bwrap, refuse a strict bind (--bind, --ro-bind) whose source is missing; the -try forms skip it.
  const bin = fakeBwrap(home, `printf '%s\\n' "$@" > "${argvFile}"; while [ "$#" -gt 0 ]; do case "$1" in --bind | --ro-bind) [ -e "$2" ] || exit 9 ;; esac; shift; done`);
  const run = async (input: string) => {
    const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "true"], {
      cwd: work, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, DORI_LANE_KEY: "lane-a", LANE_SANDBOX_INPUT: input }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    return { code: await child.exited, err: await new Response(child.stderr).text() };
  };
  fakeBun(bin, false);
  expect(await run("optional")).toEqual({ code: 0, err: guardWarning });
  const argv = readFileSync(argvFile, "utf8").split("\n");
  expect(argv.flatMap((a, i) => (a.startsWith("--") && argv[i + 1]?.endsWith("/briefs/lane-a.files") && argv[i + 2] === argv[i + 1] ? [a] : []))).toEqual(["--ro-bind-try"]);
  expect(argv.flatMap((a, i) => (a.startsWith("--") && argv[i + 1]?.endsWith("/briefs/lane-a.out") && argv[i + 2] === argv[i + 1] ? [a] : []))).toEqual(["--bind-try"]);
  expect(await run("maybe")).toEqual({ code: 2, err: "lane-sandbox: unknown LANE_SANDBOX_INPUT 'maybe' (expected empty or optional)\n" });
});

test("the D-Bus session bus and the systemd user manager's sockets are covered, so a lane cannot start a unit outside the sandbox", async () => {
  const home = join(tempDir(), "home");
  const run = join(home, "..", "run-user");
  mkdirSync(join(run, "systemd"), { recursive: true });
  mkdirSync(join(run, "at-spi"));
  const servers = [join(run, "bus"), join(run, "at-spi", "bus")].map((path) => Bun.listen({ unix: path, socket: { data() {} } }));
  try {
    const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", XDG_RUNTIME_DIR: run });
    const over = (p: string) => argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === "/dev/null" && argv[i + 2] === p);
    expect(over(join(run, "bus"))).toBeGreaterThan(-1);
    expect(over(join(run, "at-spi", "bus"))).toBeGreaterThan(-1);
    expect(argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === join(run, "systemd"))).toBeGreaterThan(-1);
    expect(argv.findIndex((a, i) => a === "--unsetenv" && argv[i + 1] === "DBUS_SESSION_BUS_ADDRESS")).toBeGreaterThan(-1);
  } finally {
    for (const s of servers) s.stop(true);
  }
});

linuxTest("herdr-core's (hc) runtime and state dirs and each socket HC_SOCKET or its config names are hidden after every read-write bind, its config is read-only and the hc variables are unset", async () => {
  const root = tempDir();
  const home = join(root, "home");
  const run = join(root, "run-user"), other = join(root, "other");
  for (const d of [join(run, "herdr-core"), other, join(home, "hcs"), join(home, ".config", "herdr-core")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".config", "herdr-core", "config.toml"), 'socket = "~/hcs/x.sock"\n');
  const core = join(run, "herdr-core", "default.sock");
  const named = [join(other, "y.sock"), join(other, "y.holder.ab.sock"), join(home, "hcs", "x.sock"), join(home, "hcs", "x.holder.cd.sock")];
  const servers = [core, ...named].map((path) => Bun.listen({ unix: path, socket: { data() {} } }));
  try {
    const env = { DORI_LANE_KEY: "lane-a", XDG_RUNTIME_DIR: run, HC_SOCKET: named[0] as string, HC_TERMINAL_SOCKET: core, HC_SESSION: "default", HC_TERMINAL_ID: "t1", HC_SCOPE: "s" };
    const argv = await sandboxArgv(home, env);
    const state = join(home, ".local", "state", "herdr-core");
    // The state dir is made on the host when missing, so a core started after the lane cannot show through.
    expect(statSync(state).isDirectory()).toBe(true);
    for (const dir of [state, join(run, "herdr-core")]) {
      const tmpfs = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === dir);
      expect(tmpfs).toBeGreaterThan(lastReadWrite(argv, home));
      expect(argv.findIndex((a, i) => i > tmpfs && a === "--remount-ro" && argv[i + 1] === dir)).toBeGreaterThan(tmpfs);
    }
    // Each named socket and its holder sockets: an empty read-only file after every read-write bind (~/hcs is one).
    for (const s of named) expect(hiddenFile(argv, s)).toBeGreaterThan(lastReadWrite(argv, home));
    // HC_TERMINAL_SOCKET is in the hidden runtime dir, so it has no mount point of its own.
    expect(argv).not.toContain(core);
    const config = join(home, ".config");
    expect(argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === join(config, "herdr-core"))).toBeGreaterThan(argv.findIndex((a, i) => a === "--bind" && argv[i + 1] === config));
    for (const v of ["HC_SOCKET", "HC_SESSION", "HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE"]) expect(argv.findIndex((a, i) => a === "--unsetenv" && argv[i + 1] === v)).toBeGreaterThan(-1);

    const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--explain"], { cwd: join(home, "work"), env: { PATH: process.env.PATH ?? "", HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    for (const p of [state, join(run, "herdr-core"), ...named]) expect(explainRows(out)).toContain(`hide ${p}`);
  } finally {
    for (const s of servers) s.stop(true);
  }
});

test("every GitHub token variable is unset for an ordinary lane, whatever an inherited DORI_GITHUB_APP says", async () => {
  const home = join(tempDir(), "home");
  const names = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const unset = (argv: string[]): string[] => argv.flatMap((a, i) => (a === "--unsetenv" && names.includes(argv[i + 1] ?? "") ? [argv[i + 1] as string] : []));
  expect(unset(await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", DORI_GITHUB_APP: "1", GH_TOKEN: "inherited" }))).toEqual(names);
  expect(unset(await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", GH_TOKEN: "inherited" }))).toEqual(names);
});

test("~/.config is no longer a hidden tree: it is bound read-write, an ssh agent socket in it stays reachable, and what the host runs stays read-only", async () => {
  const home = join(tempDir(), "home");
  const config = join(home, ".config");
  mkdirSync(join(config, "gcloud"), { recursive: true });
  const agent = join(config, "ssh", "agent.sock");
  mkdirSync(join(config, "ssh"), { recursive: true });
  writeFileSync(agent, "");
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", SSH_AUTH_SOCK: agent });
  // The agent socket needs no bind of its own: ~/.config is read-write and nothing hides it.
  expect([...new Set(argv.filter((a) => a.startsWith(config)))].sort()).toEqual([
    config, join(config, "autostart"), join(config, "environment.d"), join(config, "gcloud"), join(config, "gh"), join(config, "git"), join(config, "herdr-core"), join(config, "systemd"),
  ].sort());
  expect(argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === config)).toBe(-1);
  // gcloud is a credential store: its own empty tmpfs, after every read-write bind.
  expect(argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === join(config, "gcloud"))).toBeGreaterThan(lastReadWrite(argv, home));
  // $HOME itself stays read-only (no new top-level entry), each existing entry of it is read-write. The host's startup
  // files, bin dirs and git and gh config are bound read-only after those, before the cwd; a startup file is never read-write.
  expect(argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === home && argv[i + 2] === home)).toBeGreaterThan(-1);
  expect(argv.some((a, i) => (a === "--bind" || a === "--bind-try") && argv[i + 1] === home)).toBe(false);
  const cwd = argv.findLastIndex((a, i) => a === "--bind" && argv[i + 1] === join(home, "work"));
  for (const p of [".bashrc", ".zshrc", ".gitconfig"]) expect({ p, rw: argv.some((a, i) => (a === "--bind" || a === "--bind-try") && argv[i + 1] === join(home, p)) }).toEqual({ p, rw: false });
  for (const p of [".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".local/bin", ".bun/bin", ".cargo/bin", ".config/systemd", ".config/autostart", ".config/environment.d", ".gitconfig", ".config/git", ".config/gh"]) {
    const ro = argv.findIndex((a, i) => (a === "--ro-bind-try" || a === "--ro-bind") && argv[i + 1] === join(home, p) && argv[i + 2] === join(home, p));
    const top = argv.findIndex((a, i) => a === "--bind" && argv[i + 1] === join(home, p.split("/")[0] ?? p));
    expect({ p, after: ro > top, before: ro < cwd }).toEqual({ p, after: true, before: true });
  }
  // An agent socket outside $HOME is visible through the host's own binds already.
  const outside = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", SSH_AUTH_SOCK: "/run/user/1/openssh_agent" });
  expect(outside).not.toContain("/run/user/1/openssh_agent");
});

test("no ssh private key is bound, even when the ssh agent holds no identities", async () => {
  const home = join(tempDir(), "home");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  for (const f of ["id_rsa", "id_ed25519", "id_ed25519.pub", "known_hosts"]) writeFileSync(join(home, ".ssh", f), "x");
  const bin = join(home, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ssh-add"), "#!/bin/sh\necho 'The agent has no identities.'\nexit 1\n");
  chmodSync(join(bin, "ssh-add"), 0o755);
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });
  expect(argv.filter((a) => a.startsWith(join(home, ".ssh", "id_")) && !a.endsWith(".pub"))).toEqual([]);
  expect(argv).toContain(join(home, ".ssh", "known_hosts"));
  // A public key is not a secret: bound back read-only.
  const pub = join(home, ".ssh", "id_ed25519.pub");
  expect(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === pub && argv[i + 2] === pub)).toBeGreaterThan(-1);
});

linuxTest("each existing path in ~/.dori/lane-sandbox-hide is covered after every bind, a cwd or LANE_SANDBOX_RW under it included", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const backup = join(root, "backup"), copy = join(root, "env-copy");
  mkdirSync(join(backup, "snap"), { recursive: true });
  mkdirSync(join(home, ".dori"), { recursive: true });
  writeFileSync(copy, "x");
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `# backups\n  ${backup}  \n${copy} # a stray copy\n${join(root, "missing")}\n${join(home, ".dori", "env")}\n\n`);
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_RW: join(backup, "snap") });

  const dir = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === backup);
  const file = hiddenFile(argv, copy);
  const rw = argv.findIndex((a, i) => a === "--bind-try" && argv[i + 1] === join(backup, "snap"));
  expect(rw).toBeGreaterThan(-1);
  expect(dir).toBeGreaterThan(rw);
  expect(file).toBeGreaterThan(rw);
  expect(argv.findIndex((a, i) => a === "--remount-ro" && argv[i + 1] === backup)).toBeGreaterThan(dir);
  // A missing path is skipped (bwrap would create it), under ~/.dori too.
  expect(argv).not.toContain(join(root, "missing"));
  expect(argv).not.toContain(join(home, ".dori", "env"));
});

/** The argv index of the last read-write bind other than the private TMPDIR's (which is bound after every hide). */
const lastReadWrite = (argv: string[], home: string): number => argv.findLastIndex((a, i) => (a === "--bind" || a === "--bind-try") && argv[i + 2] !== join(home, ".lane-tmp"));

test("~/.dori/secrets is hidden after every read-write bind, even with no ~/.dori/lane-sandbox-hide file", async () => {
  const home = join(tempDir(), "home");
  const secrets = join(home, ".dori", "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "NPM_TOKEN.cred"), "x");

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });

  expect(existsSync(join(home, ".dori", "lane-sandbox-hide"))).toBe(false);
  expect(argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === join(home, ".dori"))).toBeGreaterThan(-1);
  const hide = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === secrets && argv[i + 2] === "--remount-ro" && argv[i + 3] === secrets);
  expect(hide).toBeGreaterThan(lastReadWrite(argv, home));
  expect(argv.filter((a) => a === secrets || a.startsWith(`${secrets}/`))).toEqual([secrets, secrets]);
});

linuxTest("~/.dori is the host's, read-only, with the state dir hidden; every read-write mount in the runner dir has its mount point created before that tmpfs turns read-only", async () => {
  const home = join(realpathSync(tempDir()), "home");
  const dori = join(home, ".dori"), runner = join(dori, "runner");
  mkdirSync(join(dori, "state"), { recursive: true });

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });

  expect(argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === dori && argv[i + 2] === dori)).toBeGreaterThan(-1);
  // bwrap cannot mkdir a mount point in the read-only host bind, so the wrapper makes the heavy dir on the host.
  expect(existsSync(join(dori, "heavy"))).toBe(true);
  const rwInDori = argv.flatMap((a, i) => ((a === "--bind" || a === "--bind-try") && argv[i + 2]?.startsWith(`${dori}/`) ? [argv[i + 2]] : []));
  expect(rwInDori).toContain(join(dori, "heavy"));
  // The state dir (supervisor key, registry, decisions) is hidden after every read-write bind.
  // Only review-inputs is bound back into it, read-only, before the tmpfs turns read-only.
  const state = join(dori, "state");
  const stateTmpfs = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === state);
  const reviewInputs = argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === join(state, "review-inputs") && argv[i + 2] === join(state, "review-inputs"));
  expect(stateTmpfs).toBeGreaterThan(lastReadWrite(argv, home));
  expect(reviewInputs).toBeGreaterThan(stateTmpfs);
  expect(argv.findIndex((a, i) => a === "--remount-ro" && argv[i + 1] === state)).toBeGreaterThan(reviewInputs);
  expect(argv.filter((a) => a === state || a.startsWith(`${state}/`))).toEqual([state, join(state, "review-inputs"), join(state, "review-inputs"), state]);
  // bwrap cannot mkdir a missing mount point on the read-only tmpfs (EROFS), so each one is a --dir before the remount.
  const runnerRo = argv.findIndex((a, i) => a === "--remount-ro" && argv[i + 1] === runner);
  expect(runnerRo).toBeGreaterThan(-1);
  const createdBefore = argv.slice(0, runnerRo).flatMap((a, i, before) => (a === "--dir" ? [before[i + 1]] : []));
  const rwInRunner = rwInDori.filter((p) => p?.startsWith(`${runner}/`));
  expect(rwInRunner).toEqual([join(runner, "briefs", "lane-a.out")]);
  expect(rwInRunner.filter((p) => !createdBefore.includes(p))).toEqual([]);
});

test("a cwd-less lane's cwd under the runner dir is bound read-write into that dir's tmpfs, once", async () => {
  const home = realpathSync(join(tempDir()));
  const cwd = join(home, ".dori", "runner", "lanes", "lane-a");
  mkdirSync(cwd, { recursive: true });

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" }, cwd);

  const runnerRo = argv.findIndex((a, i) => a === "--remount-ro" && argv[i + 1] === join(home, ".dori", "runner"));
  // The cwd is in the lanes dir bound back read-only into the runner dir's tmpfs, so it needs no mount point of its own.
  const lanes = join(home, ".dori", "runner", "lanes");
  expect(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === lanes && argv[i + 2] === lanes)).toBeLessThan(runnerRo);
  expect(argv.flatMap((a, i) => (argv[i + 1] === cwd && (argv[i + 2] === cwd || a === "--dir") ? [a] : []))).toEqual(["--bind"]);
  expect(argv.findIndex((a, i) => a === "--bind" && argv[i + 1] === cwd)).toBeGreaterThan(runnerRo);
});

linuxTest("a hidden path under ~/.dori is hidden too; inside a hidden subtree only a path under an entry bound back gets its own cover", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const research = join(home, ".dori", "research", "lane-x"), gh = join(home, ".config", "gh"), gcloud = join(home, ".config", "gcloud");
  for (const d of [research, gh, gcloud, join(home, ".ssh")]) mkdirSync(d, { recursive: true });
  for (const f of [join(research, "report.md"), join(research, "secret.txt"), join(gh, "hosts.yml"), join(home, ".ssh", "id_ed25519"), join(home, ".gitconfig")]) writeFileSync(f, "x");
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${join(research, "secret.txt")}\n${join(gh, "hosts.yml")}\n${join(home, ".ssh", "id_ed25519")}\n`);

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });
  const over = (p: string) => hiddenFile(argv, p);

  expect(over(join(research, "secret.txt"))).toBeGreaterThan(lastReadWrite(argv, home));
  expect(argv).not.toContain(join(research, "report.md"));
  // Bound back with gh, so covered on its own after that bind.
  expect(over(join(gh, "hosts.yml"))).toBeGreaterThan(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === gh));
  // Hidden with its subtree: no mount point there to cover (bwrap would fail on the read-only tmpfs).
  expect(argv).not.toContain(join(home, ".ssh", "id_ed25519"));
  // A credential store with no tree over it is an empty tmpfs of its own, after every read-write bind.
  expect(argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === gcloud)).toBeGreaterThan(lastReadWrite(argv, home));
  // A review lane keeps no git config: the host's is covered, and neither gh nor git is bound back.
  const review = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_PROFILE: "review" });
  expect(review.findIndex((a, i) => a === "--ro-bind-data" && /^\d+$/.test(review[i + 1] ?? "") && review[i + 2] === join(home, ".gitconfig"))).toBeGreaterThan(-1);
  expect(review).not.toContain(gh);
});

linuxTest("a glob in the hide list or the shared credential list hides each existing match, dotfiles and ~/.dori entries included, and --explain lists each", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const keys = join(root, "keys"), research = join(home, ".dori", "research");
  for (const d of [join(keys, "sub"), join(research, "ap-1-1")]) mkdirSync(d, { recursive: true });
  for (const f of [join(keys, "a.pem"), join(keys, ".b.pem"), join(keys, "c.txt"), join(keys, "sub", "d.pem"), join(research, "secret-x"), join(research, "ap-1-1", "report.md"), join(home, ".zsh_history"), join(home, ".node_repl_history")]) writeFileSync(f, "x");
  // dir/.* never matches the directory itself or its parent; a glob matching nothing adds nothing.
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${join(keys, "*.pem")}\n${join(keys, ".*")}\n${join(root, "none", "*.key")}\n${join(research, "secret-x")}\n`);
  const env = { DORI_LANE_KEY: "lane-a" };

  const argv = await sandboxArgv(home, env);
  const after = (p: string) => hiddenFile(argv, p) > lastReadWrite(argv, home);
  for (const p of [join(keys, "a.pem"), join(keys, ".b.pem"), join(research, "secret-x"), join(home, ".zsh_history"), join(home, ".node_repl_history")]) expect({ p, hidden: after(p) }).toEqual({ p, hidden: true });
  const hides = argv.flatMap((a, i) => (a === "--tmpfs" ? [argv[i + 1]] : a === "--ro-bind-data" ? [argv[i + 2]] : []));
  for (const p of [keys, root, home, join(keys, "c.txt"), join(keys, "sub", "d.pem"), join(research, "ap-1-1", "report.md")]) expect({ p, hidden: hides.includes(p) }).toEqual({ p, hidden: false });
  expect(argv.some((a) => a.includes("*"))).toBe(false);

  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--explain"], { cwd: join(home, "work"), env: { PATH: `${join(home, "fake-bin")}:${process.env.PATH ?? ""}`, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  for (const p of [join(keys, "a.pem"), join(keys, ".b.pem"), join(research, "secret-x"), join(home, ".zsh_history"), join(home, ".node_repl_history")]) expect(explainRows(out)).toContain(`hide ${p}`);
});

test("the top-level directory holding $HOME is the sandbox's own, not a read-only bind of the host's root-owned one", async () => {
  // Under TMPDIR (/tmp, /dev/shm) the top-level entry is skipped anyway; next to this file it is one the script binds.
  const home = mkdtempSync(join(import.meta.dir, ".sandbox-home-"));
  dirs.push(home);
  const top = `/${home.split("/")[1]}`;

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });

  // A host bind shows root as the overflow uid inside the user namespace, and omo refuses that trust ancestor.
  expect(argv.filter((a, i) => a.startsWith("--") && argv[i + 1] === top)).toEqual([]);
  // The other entries on the way down to $HOME stay readable: this test file sits beside the home.
  const sibling = join(import.meta.dir, "lane-sandbox.test.ts");
  expect(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === sibling && argv[i + 2] === sibling)).toBeGreaterThan(-1);
});

test("LANE_SANDBOX_VERIFY binds nothing: a lane's only output path is DORI_LANE_OUT", async () => {
  const home = join(tempDir(), "home");
  const state = join(home, "..", "ws", "state");
  const verify = join(state, "verify");
  mkdirSync(verify, { recursive: true });

  const rw = (argv: string[]) => argv.flatMap((a, i) => (a === "--bind" || a === "--bind-try" ? [argv[i + 2] ?? ""] : []));
  const bound = rw(await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_VERIFY: verify }));
  expect(bound).not.toContain(verify);
  expect(bound).not.toContain(state);
  expect(bound).not.toContain(join(state, ".."));
});

test("a cwd-less lane gets the worktree root and each repo's .git under the repos root read-write, but no repo's hooks, working tree or the repos root itself", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const repos = join(root, "repos"), worktrees = join(root, "worktrees");
  for (const d of [join(repos, "app", ".git", "hooks"), join(repos, "lib", ".git"), join(repos, "plain"), join(repos, "wt"), worktrees]) mkdirSync(d, { recursive: true });
  // A worktree checked out under the repos root has a .git file, not a directory: nothing to bind there.
  writeFileSync(join(repos, "wt", ".git"), "gitdir: elsewhere\n");
  mkdirSync(join(home, ".dori"), { recursive: true });
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${join(repos, "lib", ".git")}\n`);

  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_REPOS: `${repos}/`, LANE_SANDBOX_WORKTREES: worktrees });

  const rw = argv.flatMap((a, i) => (a === "--bind" || a === "--bind-try" ? [argv[i + 2] ?? ""] : []));
  expect(rw).toContain(worktrees);
  expect(rw.filter((p) => p.startsWith(`${repos}/`) || p === repos).sort()).toEqual([join(repos, "app", ".git"), join(repos, "lib", ".git")]);
  const at = (flag: string, p: string) => argv.findIndex((a, i) => a === flag && argv[i + 1] === p && argv[i + 2] === p);
  const hooks = join(repos, "app", ".git", "hooks");
  expect(at("--ro-bind-try", hooks)).toBeGreaterThan(at("--bind", join(repos, "app", ".git")));
  expect(at("--ro-bind-try", hooks)).toBeGreaterThan(at("--bind", join(repos, "lib", ".git")));
  // A hidden .git stays hidden: the hide list comes after the repos binds.
  expect(argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === join(repos, "lib", ".git"))).toBeGreaterThan(at("--bind", join(repos, "lib", ".git")));

  const without = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });
  expect(without.flatMap((a, i) => (a === "--bind" || a === "--bind-try" ? [without[i + 2] ?? ""] : [])).filter((p) => p.startsWith(repos) || p.startsWith(worktrees))).toEqual([]);
});

test("refreshLaneSandbox replaces an outdated install, keeps the old copy, and leaves a current or missing one alone", () => {
  const home = tempDir();
  const installed = installedLaneSandbox(home);
  expect(refreshLaneSandbox(home)).toBeUndefined();
  expect(existsSync(installed)).toBe(false);

  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(installed, "#!/bin/sh\nold sandbox\n");
  expect(refreshLaneSandbox(home)).toStartWith(`LANE_SANDBOX_UPDATED ${installed}`);
  const native = process.platform === "darwin" ? LANE_SANDBOX_MACOS_TEMPLATE : LANE_SANDBOX_TEMPLATE;
  expect(readFileSync(installed)).toEqual(readFileSync(native));
  expect(statSync(installed).mode & 0o777).toBe(0o755);
  expect(readFileSync(`${installed}.bak`, "utf8")).toBe("#!/bin/sh\nold sandbox\n");

  expect(refreshLaneSandbox(home)).toBeUndefined();
  if (process.platform === "darwin") {
    expect(refreshLaneSandbox(home, undefined, "linux")).toStartWith(`LANE_SANDBOX_UPDATED ${installed}`);
    expect(readFileSync(installed)).toEqual(readFileSync(LANE_SANDBOX_TEMPLATE));
    expect(readFileSync(`${installed}.bak`)).toEqual(readFileSync(native));
    expect(refreshLaneSandbox(home, undefined, "linux")).toBeUndefined();
  }
});

/**
 * Runs `lane-sandbox --check` with PATH limited to `bin` plus the tools the wrapper writes its guard file with, and
 * DORI_LANE_KEY unset, like the lead.
 */
const check = async (bin: string) => {
  const tools = join(dirname(bin), "tools");
  mkdirSync(tools, { recursive: true });
  for (const tool of ["readlink", "mv", "rm"]) {
    if (!existsSync(join(tools, tool))) symlinkSync(Bun.which(tool) ?? `/bin/${tool}`, join(tools, tool));
  }
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--check"], { env: { PATH: `${bin}:${tools}`, HOME: bin }, stdout: "pipe", stderr: "pipe" });
  return { code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
};
const fakeBwrap = (dir: string, body: string): string => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bwrap"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "bwrap"), 0o755);
  return bin;
};

test("--check exits 3 with one stderr line when bwrap is not on PATH", async () => {
  const empty = join(tempDir(), "empty");
  mkdirSync(empty);
  const r = await check(empty);
  expect(r.code).toBe(3);
  expect(r.err.trim().split("\n")).toEqual(["lane-sandbox: bwrap not found on PATH"]);
});

test("--check exits 0 when bwrap --ro-bind / / true succeeds, even without DORI_LANE_KEY", async () => {
  const dir = tempDir();
  const bin = fakeBwrap(dir, `[ "$*" = "--ro-bind / / true" ] || exit 9`);
  expect(await check(bin)).toEqual({ code: 0, out: "DORI_LANE_FILES=1\nDORI_LANE_DELETE_GUARD=0\n", err: "" });
  fakeBun(bin, true);
  expect(await check(bin)).toEqual({ code: 0, out: "DORI_LANE_FILES=1\nDORI_LANE_DELETE_GUARD=1\n", err: "" });
});

test("without DORI_LANE_KEY a command is refused, never run unsandboxed", async () => {
  const dir = tempDir();
  const bin = fakeBwrap(dir, "exit 99");
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "echo", "plain"], { cwd: dir, env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: dir }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, out, err }).toEqual({ code: 2, out: "", err: "lane-sandbox: DORI_LANE_KEY is not set; refusing to run echo unsandboxed (set DORI_LANE_KEY=<key>, or use --explain or --check)\n" });
});

test("--check exits 3 with bwrap's reason on one line when bwrap cannot create a sandbox", async () => {
  const bin = fakeBwrap(tempDir(), 'echo "bwrap: No permissions to create new namespace" >&2; exit 1');
  const r = await check(bin);
  expect(r.code).toBe(3);
  expect(r.err.trim().split("\n")).toEqual(["lane-sandbox: bwrap cannot create a sandbox: bwrap: No permissions to create new namespace"]);
});

// macOS (Seatbelt) wrapper. sandbox-exec does not exist here, so the template runs with a recording one in place of
// /usr/bin/sandbox-exec, and the profile it would have been given is evaluated below with SBPL's last-match-wins rule.

type Seatbelt = { profile: string; params: Record<string, string>; command: string[]; env: Record<string, string>; err: string };

/** Runs the macOS template with `sbx` as its sandbox-exec, in `cwd`, with only `env` (plus PATH and HOME). */
const runMacos = async (home: string, cwd: string, args: string[], env: Record<string, string>, sbx: string) => {
  const script = join(home, "..", "lane-sandbox-macos.sh");
  writeFileSync(script, readFileSync(LANE_SANDBOX_MACOS_TEMPLATE, "utf8").replace(/^SBX=.*$/m, `SBX=${sbx}`).replace(/^CERTS=.*$/m, `CERTS=${join(home, "..", "cert.pem")}`));
  const child = Bun.spawn(["bash", script, ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
};

/** The sandbox-exec argv and environment a lane in `cwd` would get. */
const seatbelt = async (home: string, cwd: string, env: Record<string, string>): Promise<Seatbelt> => {
  const out = join(home, "..", "sbx-argv");
  const sbx = join(home, "..", "fake-sandbox-exec");
  writeFileSync(sbx, `#!/bin/sh\nprintf '%s\\0' "$@" > "${out}"\nprintf 'TMPDIR=%s\\0LANE_SANDBOX_ACTIVE=%s\\0SSL_CERT_FILE=%s\\0OMO_PROFILE=%s\\0GH_CONFIG_DIR=%s\\0' "$TMPDIR" "$LANE_SANDBOX_ACTIVE" "$SSL_CERT_FILE" "$OMO_PROFILE" "$GH_CONFIG_DIR" > "${out}.env"\n`);
  chmodSync(sbx, 0o755);
  const r = await runMacos(home, cwd, ["omo", "--model", "m"], env, sbx);
  expect(r.code).toBe(0);
  const argv = readFileSync(out, "utf8").split("\0").slice(0, -1);
  expect(argv[0]).toBe("-p");
  const params: Record<string, string> = {};
  let i = 2;
  for (; argv[i] === "-D"; i += 2) {
    const kv = argv[i + 1] ?? "";
    params[kv.slice(0, kv.indexOf("="))] = kv.slice(kv.indexOf("=") + 1);
  }
  expect(argv[i]).toBe("--");
  const envOut = Object.fromEntries(readFileSync(`${out}.env`, "utf8").split("\0").slice(0, -1).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  return { profile: argv[1] ?? "", params, command: argv.slice(i + 1), env: envOut, err: r.err };
};

type Sexp = string | { raw: string } | Sexp[];
const parseSbpl = (text: string): Sexp[] => {
  const tokens = text.match(/#"(?:[^"\\]|\\.)*"|"(?:[^"\\]|\\.)*"|[()]|[^\s()]+/g) ?? [];
  let pos = 0;
  const read = (): Sexp => {
    const t = tokens[pos++] as string;
    if (t === "(") {
      const list: Sexp[] = [];
      while (tokens[pos] !== ")") list.push(read());
      pos++;
      return list;
    }
    if (t.startsWith('#"')) return { raw: t.slice(2, -1) };
    if (t.startsWith('"')) return { raw: t.slice(1, -1) };
    return t;
  };
  const all: Sexp[] = [];
  while (pos < tokens.length) all.push(read());
  return all;
};

/**
 * Whether the profile lets `op` reach `path`: among the rules naming `op` itself the last match wins, and only when none
 * matches do the wildcard rules ("file-write*", "default") decide, again last match first. That is Seatbelt's order as
 * measured on macOS: an unconditional "(deny file-write-unlink)" refused deletes under a later
 * "(allow file-write* ...)". "network-outbound" is a connect to the unix socket at `path` (Seatbelt checks it apart
 * from file reads); "file-write-unlink" is deleting `path` or renaming it away, which a rule for "file-write*" covers
 * too, as in SBPL.
 */
const allows = (sb: Seatbelt, op: "file-read-data" | "file-write-data" | "file-write-unlink" | "network-outbound", path: string): boolean => {
  const str = (x: Sexp): string => {
    if (Array.isArray(x) && x[0] === "param") return sb.params[(x[1] as { raw: string }).raw] ?? "\0unset";
    return (x as { raw: string }).raw;
  };
  const matches = (filter: Sexp): boolean => {
    if (!Array.isArray(filter)) throw new Error(`unexpected filter ${JSON.stringify(filter)}`);
    const [kind, arg] = filter;
    if (kind === "remote" && filter[1] === "unix-socket") return matches(filter[2] as Sexp);
    if (kind === "path-literal") return path === str(arg as Sexp);
    if (kind === "subpath") return path === str(arg as Sexp) || path.startsWith(`${str(arg as Sexp)}/`);
    if (kind === "literal") return path === str(arg as Sexp);
    if (kind === "regex") return new RegExp(str(arg as Sexp)).test(path);
    if (kind === "require-not") return !matches(arg as Sexp);
    if (kind === "require-any") return filter.slice(1).some(matches);
    throw new Error(`unexpected filter ${String(kind)}`);
  };
  let exact: boolean | undefined;
  let wildcard: boolean | undefined;
  for (const rule of parseSbpl(sb.profile)) {
    if (!Array.isArray(rule) || (rule[0] !== "allow" && rule[0] !== "deny")) continue;
    const opName = rule[1] as string;
    const isExact = opName === op;
    const hit = isExact || opName === "default" || (opName.endsWith("*") && op.startsWith(opName.slice(0, -1)));
    if (!hit) continue;
    const filters = rule.slice(2);
    if (filters.length > 0 && !filters.some(matches)) continue;
    if (isExact) exact = rule[0] === "allow";
    else wildcard = rule[0] === "allow";
  }
  const verdict = exact ?? wildcard;
  if (verdict === undefined) throw new Error("profile has no default rule");
  return verdict;
};

/**
 * A temp dir outside /tmp and the per-user temp dirs under /var/folders, which the profile makes deletable: a fixture
 * there would read as deletable throughout.
 */
const macTempDir = (): string => {
  const base = realpathSync(process.env.TMPDIR ?? "/tmp");
  const parent = /^(\/private)?\/(tmp|var\/folders)(\/|$)/.test(base) ? join(homedir(), ".cache") : base;
  mkdirSync(parent, { recursive: true });
  const d = mkdtempSync(join(parent, "dori-sandbox-"));
  dirs.push(d);
  return d;
};

/** A home with a runner dir, two lanes' briefs and tokens, the env file and ssh keys; a git worktree beside it. */
const macHome = () => {
  const root = realpathSync(macTempDir());
  const home = join(root, "home");
  const runner = join(home, ".dori", "runner");
  mkdirSync(join(runner, "briefs"), { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  for (const f of ["briefs/lane-a.2.token", "briefs/lane-b.1.token", "briefs/lane-a.md", "briefs/lane-b.md"]) writeFileSync(join(runner, f), "x");
  writeFileSync(join(home, ".dori", "env"), "SECRET=1");
  const wt = join(root, "wt");
  mkdirSync(wt);
  const git = Bun.spawnSync(["git", "init", "-q", wt]);
  expect(git.exitCode).toBe(0);
  return { root, home, runner, wt, token: join(runner, "briefs", "lane-a.2.token") };
};

test("macOS refuses review lanes before running a command or printing an explain table", async () => {
  const { root, home, wt } = macHome();
  for (const arg of ["--explain", "true"]) {
    const result = await runMacos(home, wt, [arg], { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_PROFILE: "review" }, join(root, "unused-sandbox-exec"));
    expect({ arg, ...result }).toMatchObject({ arg, code: 2, out: "", err: expect.stringContaining("not supported on macOS") });
  }
});

test("macOS: a lane may write anywhere but what the host runs, delete only in its own work area, and cannot read ~/.dori/env, ssh keys or another lane's token", async () => {
  const { home, runner, wt, token } = macHome();
  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  writeFileSync(join(home, ".config", "gh", "config.yml"), "aliases: {}\n");
  writeFileSync(join(home, ".config", "gh", "hosts.yml"), "oauth_token: x\n");
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: token });
  const lt = join(home, ".cache", "omo-tmp", "lane-sandbox", "lane-a");

  expect(sb.command).toEqual(["omo", "--model", "m"]);
  expect(sb.env).toEqual({ TMPDIR: lt, LANE_SANDBOX_ACTIVE: "1", SSL_CERT_FILE: "", OMO_PROFILE: "dori-lane", GH_CONFIG_DIR: join(lt, "gh") });
  expect(statSync(lt).mode & 0o700).toBe(0o700);
  expect(sb.err).toBe("");
  // gh gets a config dir of its own: config.yml copied, the hosts.yml login left behind; one already set is kept.
  expect(readFileSync(join(lt, "gh", "config.yml"), "utf8")).toBe("aliases: {}\n");
  expect(existsSync(join(lt, "gh", "hosts.yml"))).toBe(false);
  expect((await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", GH_CONFIG_DIR: "/mine/gh" })).env.GH_CONFIG_DIR).toBe("/mine/gh");
  // /usr/bin/log refuses to run sandboxed, like /bin/ps.
  expect(sb.profile).toContain('(allow process-exec (literal "/bin/ps") (literal "/usr/bin/log") (with no-sandbox))');

  const write = (p: string) => allows(sb, "file-write-data", p);
  const read = (p: string) => allows(sb, "file-read-data", p);
  expect(read(join(runner, "briefs/lane-a.files/input.bin"))).toBe(true);
  expect(write(join(runner, "briefs/lane-a.files/input.bin"))).toBe(false);
  expect(read(join(runner, "briefs/lane-a.out/report.md"))).toBe(true);
  expect(write(join(runner, "briefs/lane-a.out/report.md"))).toBe(true);
  expect(read(join(runner, "briefs/lane-b.files/input.bin"))).toBe(true);
  expect(write(join(runner, "briefs/lane-b.files/input.bin"))).toBe(false);
  expect(write(join(runner, "briefs/lane-b.out/report.md"))).toBe(false);
  for (const ok of [join(wt, "src", "a.ts"), join(wt, ".git", "index"), join(lt, "x"), join(home, ".omo", "x"), join(home, ".cache", "x"), join(home, ".dori", "heavy", "x"), join(home, ".npm", "x"), "/tmp/x", "/dev/null", join(home, "probe"), join(home, "Documents", "x"), join(home, "work", "x"), "/opt/homebrew/x", "/usr/local/x", "/etc/hosts"]) {
    expect({ ok, write: write(ok) }).toEqual({ ok, write: true });
  }
  // Deletes and renames away only in the lane's own work area (the DELETABLE set), never elsewhere.
  const unlink = (p: string) => allows(sb, "file-write-unlink", p);
  const deletableHome = [".claude", ".codex", ".local/state/claude", ".gradle", ".android", ".swiftpm"].flatMap((d) => [join(home, d), join(home, d, "x")]);
  for (const ok of [join(wt, "src", "a.ts"), join(wt, ".git", "index"), join(lt, "x"), join(realpathSync("/tmp"), "x"), join(realpathSync("/var/tmp"), "sh-thd-1"), join(home, ".omo", "x"), join(home, ".cache", "x"), join(home, ".npm", "x"), join(home, ".dori", "heavy", "x"), join(runner, "briefs", "lane-a.out", "x"), ...deletableHome]) {
    expect({ ok, unlink: unlink(ok) }).toEqual({ ok, unlink: true });
  }
  for (const no of [join(home, "Documents", "x"), home, join(home, "probe"), join(home, "work", "x"), "/opt/homebrew/x", "/usr/local/x", join(wt, ".git", "hooks", "pre-commit"), join(home, ".gradle", "gradle.properties"), join(home, ".zshrc"), join(runner, "briefs", "lane-b.out", "x")]) {
    expect({ no, unlink: unlink(no) }).toEqual({ no, unlink: false });
  }
  for (const no of [join(home, ".dori", "config.json"), join(home, ".dori", "env"), join(home, ".dori", "state", "x"), join(home, ".dori", "state", "runner-keys", "supervisor.key"), join(home, ".dori", "src", "x"), join(runner, "bin", "dori"), join(home, ".zshrc"), join(home, ".ssh", "authorized_keys"), join(home, "Library", "LaunchAgents", "x.plist"), join(home, "Library", "Keychains", "x"), join(home, ".local", "bin", "x"), join(home, ".bun", "bin", "x"), join(home, ".cargo", "bin", "x"), join(home, ".gitconfig"), join(home, ".config", "git", "config"), join(home, ".config", "gh", "config.yml"), join(wt, ".git", "hooks", "pre-commit"), join(home, ".aws", "credentials")]) {
    expect({ no, write: write(no) }).toEqual({ no, write: false });
  }
  for (const ok of [token, join(runner, "briefs", "lane-a.md"), join(runner, "briefs", "lane-b.md"), join(runner, "runner.json"), join(runner, "runner.log"), join(runner, "logs", "cleanup.json"), join(runner, "lanes", "lane-b", "x"), join(home, ".dori", "lane-sandbox-hide"), join(home, ".dori", "gateway-locks", "x"), join(runner, "bin", "dori"), join(runner, "sock", "lane.d", "lane"), join(home, ".dori", "config.json"), join(home, ".dori", "src", "cli.ts"), join(home, ".dori", "research", "ap-1-1", "report.md"), join(home, ".dori", "lead", "notes.md"), join(home, ".dori", "heavy", "x"), join(home, ".ssh", "id_ed25519.pub"), join(home, ".ssh", "known_hosts"), join(home, ".ssh", "config"), join(home, ".config", "herdr-core", "config.toml"), join(home, ".dori", "state", "review-inputs", "x"), "/etc/hosts", join(wt, "README.md")]) {
    expect({ ok, read: read(ok) }).toEqual({ ok, read: true });
  }
  for (const no of [join(home, ".dori", "env"), join(home, ".dori", "env", "x"), join(home, ".dori", "secrets", "NPM_TOKEN.cred"), join(home, ".dori", "state", "runners.sqlite"), join(home, ".dori", "state", "runner-keys", "supervisor.key"), join(home, ".ssh", "id_ed25519"), join(home, ".ssh", "id_rsa"), join(home, ".ssh", "github_deploy"), join(home, ".ssh", "keys", "work.pem"), join(home, ".ssh", "config.d", "x"), join(home, ".ssh", "x.pub", "y"), join(runner, "briefs", "lane-b.1.token"), join(runner, "briefs", "lane-a.token"), join(runner, "keys", "runner.key"), join(runner, "relay", "key"), join(runner, "secrets", "x"), join(runner, "browser", "Cookies"), join(runner, "sock", "control"), join(runner, "bodies", "1.body"), join(runner, "state.sqlite"), join(runner, "state.sqlite-wal"), join(runner, "outbox.sqlite"), join(runner, "outbox.sqlite-shm")]) {
    expect({ no, read: read(no) }).toEqual({ no, read: false });
  }
}, 30_000);

test("macOS: the unlink refusal names the deletable set it spares, since no later file-write* grant re-opens deletes", async () => {
  const { home, wt, token } = macHome();
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: token });
  const lt = join(home, ".cache", "omo-tmp", "lane-sandbox", "lane-a");
  // Balanced, outside strings and regexes, so sandbox-exec can parse the profile.
  let depth = 0;
  for (const t of sb.profile.match(/#"(?:[^"\\]|\\.)*"|"(?:[^"\\]|\\.)*"|[()]|[^\s()]+/g) ?? []) {
    depth += t === "(" ? 1 : t === ")" ? -1 : 0;
    expect(depth).toBeGreaterThanOrEqual(0);
  }
  expect(depth).toBe(0);
  expect(sb.profile).not.toContain("(deny file-write-unlink)");
  const refusals = parseSbpl(sb.profile).filter((r) => Array.isArray(r) && r[1] === "file-write-unlink");
  expect(refusals.map((r) => (r as Sexp[]).slice(0, 2))).toEqual([["deny", "file-write-unlink"]]);
  const spared = (((refusals[0] as Sexp[])[2] as Sexp[])[1] as Sexp[]).slice(1);
  const sparedPaths = spared.flatMap((f) => (Array.isArray(f) && f[0] === "subpath" ? [sb.params[((f[1] as Sexp[])[1] as { raw: string }).raw]] : []));
  expect(sparedPaths).toEqual(expect.arrayContaining([wt, join(home, ".omo"), join(home, ".cache"), lt]));
  // The paths whose unlink the kernel refused under the unconditional refusal: omo's lock owners and leases, the
  // lane's compile cache, its worktree's node_modules and npm's logs.
  for (const ok of [join(home, ".omo", "agent", "trust.json.lock.owner"), join(home, ".omo", "engine-trust", "leases", "x"), join(lt, "node-compile-cache", "x"), join(wt, "node_modules", "x"), join(home, ".npm", "_logs", "x.log")]) {
    expect({ ok, unlink: allows(sb, "file-write-unlink", ok) }).toEqual({ ok, unlink: true });
  }
  // The refusals after the grants still refuse deletes inside the set; outside it nothing re-opens them.
  for (const no of [join(home, ".gradle", "gradle.properties"), join(wt, ".git", "hooks", "pre-commit"), join(home, ".dori", "secrets", "x"), join(home, "Documents", "x")]) {
    expect({ no, unlink: allows(sb, "file-write-unlink", no) }).toEqual({ no, unlink: false });
  }
});

test("macOS: a read grant never re-opens a runner secret, ~/.ssh or a credential store: their refusals come after every grant", async () => {
  const { home, runner, wt, token } = macHome();
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: token, LANE_SANDBOX_RO: [join(home, ".dori"), join(runner, "keys"), join(home, ".ssh"), join(home, ".aws"), join(home, ".config")].join(":") });
  const read = (p: string) => allows(sb, "file-read-data", p);

  for (const ok of [join(home, ".dori", "research", "x"), token, join(home, ".ssh", "known_hosts"), join(home, ".config", "gh", "config.yml"), join(home, ".config", "herdr-core", "config.toml")]) {
    expect({ ok, read: read(ok) }).toEqual({ ok, read: true });
  }
  for (const no of [join(home, ".dori", "env"), join(home, ".dori", "secrets", "x"), join(home, ".dori", "state", "x"), join(runner, "briefs", "lane-b.1.token"), join(runner, "keys", "runner.key"), join(runner, "state.sqlite"), join(home, ".ssh", "id_ed25519"), join(home, ".aws", "credentials"), join(home, ".config", "cloudflare", "x")]) {
    expect({ no, read: read(no) }).toEqual({ no, read: false });
  }
});

test("macOS: of the runner's sockets only the lane socket can be dialed, and under ~/.config only the ssh agent socket; ~/.config files read except credential stores", async () => {
  const { home, runner, wt } = macHome();
  const agent = join(home, ".config", "ssh-agent", "socket");
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", SSH_AUTH_SOCK: agent });
  const dial = (p: string) => allows(sb, "network-outbound", p);
  const read = (p: string) => allows(sb, "file-read-data", p);

  expect(dial(join(runner, "sock", "lane.d", "lane"))).toBe(true);
  expect(read(join(runner, "sock", "lane.d", "lane"))).toBe(true);
  for (const no of [join(runner, "sock", "lane"), join(runner, "sock", "control"), join(runner, "sock", "cli"), join(home, ".config", "ssh-agent", "other.sock")]) {
    expect({ no, dial: dial(no) }).toEqual({ no, dial: false });
  }
  expect(dial(agent)).toBe(true);
  expect(dial("/private/tmp/com.apple.launchd.x/Listeners")).toBe(true);
  for (const ok of [join(home, ".config", "gh", "config.yml"), join(home, ".config", "git", "ignore"), join(home, ".config", "herdr-core", "config.toml"), join(home, ".config", "nvim", "init.lua")]) {
    expect({ ok, read: read(ok) }).toEqual({ ok, read: true });
  }
  for (const no of [join(home, ".config", "gh", "hosts.yml"), join(home, ".config", "cloudflare", "x"), join(home, ".cloudflared", "cert.pem")]) {
    expect({ no, read: read(no) }).toEqual({ no, read: false });
  }
});

test("macOS: each path in ~/.dori/lane-sandbox-hide is refused for reads, writes and socket connects, even as the cwd", async () => {
  const { root, home } = macHome();
  const backup = join(root, "backup");
  const cwd = join(backup, "wt");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `# backups\n  ${backup}  \n`);
  const sb = await seatbelt(home, cwd, { DORI_LANE_KEY: "lane-a" });

  expect(allows(sb, "file-read-data", join(backup, "snap", ".dori", "env"))).toBe(false);
  expect(allows(sb, "file-write-data", join(cwd, "a"))).toBe(false);
  expect(allows(sb, "network-outbound", join(backup, "s.sock"))).toBe(false);
  expect(allows(sb, "file-read-data", join(root, "other"))).toBe(true);
  expect(sb.profile).not.toContain(root);
});

test("macOS: a glob in the hide list or the shared credential list refuses every path it matches, now or later, and ~/.dori entries are refused too", async () => {
  const { root, home, wt } = macHome();
  const keys = join(root, "keys"), research = join(home, ".dori", "research");
  mkdirSync(keys);
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${join(keys, "*.pem")}\n${join(keys, "id_[!x]?")}\n${join(research, "secret-x")}\n`);
  const env = { DORI_LANE_KEY: "lane-a" };
  const sb = await seatbelt(home, wt, env);
  const read = (p: string) => allows(sb, "file-read-data", p);

  for (const no of [join(keys, "a.pem"), join(keys, ".b.pem"), join(keys, "a.pem", "x"), join(keys, "id_ab"), join(research, "secret-x"), join(research, "secret-x", "y"), join(home, ".zsh_history"), join(home, ".node_repl_history")]) {
    expect({ no, read: read(no) }).toEqual({ no, read: false });
  }
  expect(allows(sb, "file-write-data", join(keys, "a.pem"))).toBe(false);
  for (const ok of [join(keys, "c.txt"), join(keys, "sub", "d.pem"), join(keys, "a.pem.bak"), join(keys, "id_xb"), join(keys, "id_abc"), join(research, "secret-xy"), join(research, "ap-1-1", "report.md"), join(home, ".zsh_historyx")]) {
    expect({ ok, read: read(ok) }).toEqual({ ok, read: true });
  }

  const explained = await runMacos(home, wt, ["--explain"], env, join(root, "no-sandbox-exec"));
  expect({ code: explained.code, err: explained.err }).toEqual({ code: 0, err: "" });
  for (const row of [`hide ${join(keys, "*.pem")}`, `hide ${join(research, "secret-x")}`, `hide ${join(home, ".*_history")}`]) expect(explainRows(explained.out)).toContain(row);
}, 30_000);

test("macOS: the credential stores under $HOME (cloud, kube, gpg, docker and git logins) are refused for reads", async () => {
  const { home, wt } = macHome();
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" });
  const read = (p: string) => allows(sb, "file-read-data", p);
  for (const no of [".aws/credentials", ".azure/msal_token_cache.json", ".oci/config", ".gnupg/private-keys-v1.d/k.key", ".password-store/a.gpg", ".kube/config", ".docker/config.json",
    ".netrc", ".git-credentials", ".vault-token", ".terraform.d/credentials.tfrc.json", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml",
    ".secrets/x", ".local/share/toodo-server/mcp-token", ".m2/settings.xml", ".zsh_history", ".config/gh/hosts.yml",
    ".config/cloudflare/x", ".cloudflared/cert.pem", "Library/Cookies/Cookies.binarycookies", "Library/Application Support/Google/Chrome/Default/Cookies", "Library/Application Support/Google/Chrome/Profile 1/Login Data"]) {
    expect({ no, read: read(join(home, no)) }).toEqual({ no, read: false });
  }
  for (const ok of [".docker/cli-plugins/x", ".cargo/registry/index/x", ".gitconfig", ".config/gh/config.yml", "Library/Application Support/Google/Chrome/Default/Preferences"]) {
    expect({ ok, read: read(join(home, ok)) }).toEqual({ ok, read: true });
  }
});

linuxTest("both templates carry the shared credential list as rendered, the same set doctor probes, and Linux hides each listed store", async () => {
  const credentials = (template: string) => new Set(/^CREDENTIALS="([^"]*)"/m.exec(readFileSync(template, "utf8"))?.[1]?.split(/\s+/).filter(Boolean));
  const doctorDeny = new Set(SENSITIVE);
  const listed = (name: string, template: string) => new RegExp(`^${name}="([^"]*)"`, "m").exec(readFileSync(template, "utf8"))?.[1]?.split(/\s+/).filter(Boolean);
  for (const template of [LANE_SANDBOX_TEMPLATE, LANE_SANDBOX_MACOS_TEMPLATE]) {
    expect(readFileSync(template, "utf8")).toBe(laneSandboxScript(template));
    expect(credentials(template)).toEqual(doctorDeny);
    expect(listed("ROOT_CREDENTIALS", template)).toEqual([...ROOT_DENY]);
    expect(listed("RUNNER_CREDENTIALS", template)).toEqual([...RUNNER_DENY]);
  }
  // Cloudflare's CLI login and tunnel credentials are on the shared list; the macOS browser stores, whose paths hold spaces, are the macOS template's own list.
  for (const p of [".config/cloudflare", ".cloudflared"]) expect(doctorDeny).toContain(p);
  const mac = readFileSync(LANE_SANDBOX_MACOS_TEMPLATE, "utf8");
  for (const p of ["Library/Application Support/Google/Chrome/*/Cookies", "Library/Application Support/Google/Chrome/*/Login Data", "Library/Cookies"]) expect(mac).toContain(`"${p}"`);

  const home = join(realpathSync(tempDir()), "home");
  for (const d of [".cargo", ".aws", ".dori"]) mkdirSync(join(home, d), { recursive: true });
  for (const f of [".cargo/credentials.toml", ".aws/credentials", ".zsh_history", ".dori/env"]) writeFileSync(join(home, f), "x");
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });
  const at = (...seq: string[]) => argv.findIndex((_, i) => seq.every((s, j) => argv[i + j] === s));
  const rw = lastReadWrite(argv, home);
  expect(hiddenFile(argv, join(home, ".cargo/credentials.toml"))).toBeGreaterThan(rw);
  expect(at("--tmpfs", join(home, ".aws"), "--remount-ro", join(home, ".aws"))).toBeGreaterThan(rw);
  expect(hiddenFile(argv, join(home, ".zsh_history"))).toBeGreaterThan(rw);
  expect(hiddenFile(argv, join(home, ".dori/env"))).toBeGreaterThan(rw);
});

test("macOS: ~/.dori/secrets is refused for reads, writes and socket connects with no hide file", async () => {
  const { home, wt } = macHome();
  const secrets = join(home, ".dori", "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "NPM_TOKEN.cred"), "x");

  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" });

  expect(sb.params.DORI_SECRETS).toBe(secrets);
  expect(sb.profile).toContain('(deny file-read* (subpath (param "DORI_SECRETS")))');
  expect(sb.profile).toContain('(deny file-write* (subpath (param "DORI_SECRETS")))');
  expect(sb.profile).toContain('(deny network-outbound (remote unix-socket (subpath (param "DORI_SECRETS"))))');
  for (const op of ["file-read-data", "file-write-data", "network-outbound"] as const) {
    expect({ op, ok: allows(sb, op, join(secrets, "NPM_TOKEN.cred")) }).toEqual({ op, ok: false });
  }
});

test("macOS: a lane may rewrite and replace its own login keychain and Claude Code's lock dir, but no other file in its Keychains, and may delete no other keychain", async () => {
  const { root, home, wt } = macHome();
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" });
  const kc = join(home, "Library", "Keychains");
  const write = (p: string) => allows(sb, "file-write-data", p);
  const unlink = (p: string) => allows(sb, "file-write-unlink", p);

  // securityd renames the temp copy over the original, so both may be written and renamed away.
  for (const ok of [join(kc, "login.keychain-db"), join(kc, "login.keychain-db.sb-d1fd7dce-8dNHuB"), join(home, ".local", "state", "claude", "locks", "x.lock")]) {
    expect({ ok, write: write(ok), unlink: unlink(ok) }).toEqual({ ok, write: true, unlink: true });
  }
  expect({ write: write(join(home, ".local", "state", "other")), unlink: unlink(join(home, ".local", "state", "other")) }).toEqual({ write: true, unlink: false });
  for (const no of [join(kc, "login.keychain-db-journal"), join(kc, "login.keychain-db-wal"), join(kc, "login.keychain-db.sb-x", "y"), join(kc, "metadata.keychain-db"), join(kc, ".fl34AC2A0A"), join(kc, "78D2CB8D", "keychain-2.db")]) {
    expect({ no, write: write(no), unlink: unlink(no) }).toEqual({ no, write: false, unlink: false });
  }
  // Another user's keychain is outside the profile's write refusals (the OS refuses it), but no lane deletes or
  // replaces it.
  for (const p of [join(root, "other", "Library", "Keychains", "login.keychain-db"), join(root, "other", "Library", "Keychains", "login.keychain-db.sb-x")]) {
    expect({ p, unlink: unlink(p) }).toEqual({ p, unlink: false });
  }
  expect(sb.profile).not.toContain(root);
});

test("macOS: a cwd-less lane may write and delete in the worktree root and each repo's .git under the repos root, but no repo's hooks, and may delete nothing in a repo's working tree", async () => {
  const { root, home, runner } = macHome();
  const cwd = join(runner, "lanes", "lane-a");
  mkdirSync(cwd, { recursive: true });
  const repos = join(root, "work.repos"), worktrees = join(root, "worktrees");
  mkdirSync(join(repos, "app", ".git"), { recursive: true });
  const sb = await seatbelt(home, cwd, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_REPOS: repos, LANE_SANDBOX_WORKTREES: worktrees });
  const write = (p: string) => allows(sb, "file-write-data", p);
  const unlink = (p: string) => allows(sb, "file-write-unlink", p);

  for (const ok of [worktrees, join(worktrees, "app-lane-a", "src", "a.ts"), join(repos, "app", ".git"), join(repos, "app", ".git", "FETCH_HEAD"), join(repos, "app", ".git", "refs", "heads", "feat", "x"), join(repos, "app", ".git", "worktrees", "app-lane-a", "HEAD")]) {
    expect({ ok, write: write(ok), unlink: unlink(ok) }).toEqual({ ok, write: true, unlink: true });
  }
  for (const no of [join(repos, "app", ".git", "hooks"), join(repos, "app", ".git", "hooks", "pre-commit")]) {
    expect({ no, write: write(no), unlink: unlink(no) }).toEqual({ no, write: false, unlink: false });
  }
  // A repo's working tree and the repos root are written like any path outside the refusals, but nothing there is
  // deleted.
  for (const p of [join(repos, "app", "src", "a.ts"), join(repos, "app", ".gitignore"), join(repos, "app", "vendor", ".git", "x"), join(repos, "probe"), join(`${repos}x`, "app", ".git", "x"), join(root, "workXrepos", "app", ".git", "x")]) {
    expect({ p, unlink: unlink(p) }).toEqual({ p, unlink: false });
  }
  expect(allows(sb, "file-read-data", join(home, ".dori", "env"))).toBe(false);
  expect(sb.profile).not.toContain(root);
});

test("macOS: a lane's tools get the system root bundle as SSL_CERT_FILE, and one already set is kept", async () => {
  const { root, home, wt } = macHome();
  writeFileSync(join(root, "cert.pem"), "");
  expect((await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" })).env.SSL_CERT_FILE).toBe(join(root, "cert.pem"));
  expect((await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", SSL_CERT_FILE: "/opt/corp.pem" })).env.SSL_CERT_FILE).toBe("/opt/corp.pem");
}, 30_000);

test("macOS: a lane's omo runs under the dori-lane profile, and an OMO_PROFILE already set is kept", async () => {
  const { home, wt } = macHome();
  expect((await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" })).env.OMO_PROFILE).toBe("dori-lane");
  expect((await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", OMO_PROFILE: "mine" })).env.OMO_PROFILE).toBe("mine");
}, 30_000);

test("macOS: a cwd-less lane reads the directories above its cwd (realpath opens them) and the other lanes' entries, but no runner secret", async () => {
  const { home, runner } = macHome();
  const cwd = join(runner, "lanes", "lane-a");
  mkdirSync(join(runner, "lanes", "lane-b"), { recursive: true });
  mkdirSync(cwd);
  const sb = await seatbelt(home, cwd, { DORI_LANE_KEY: "lane-a" });
  const read = (p: string) => allows(sb, "file-read-data", p);

  for (const ok of [join(home, ".dori"), runner, join(runner, "lanes"), join(cwd, "x"), join(runner, "lanes", "lane-b"), join(runner, "lanes", "lane-b", "x"), join(runner, "briefs")]) {
    expect({ ok, read: read(ok) }).toEqual({ ok, read: true });
  }
  for (const no of [join(home, ".dori", "env"), join(runner, "keys"), join(runner, "keys", "runner.key"), join(runner, "sock"), join(runner, "briefs", "lane-b.1.token")]) {
    expect({ no, read: read(no) }).toEqual({ no, read: false });
  }
});

test("refresh selects the maintained macOS or Linux template from the injected native platform", () => {
  for (const platform of ["darwin", "linux"] as const) {
    const home = tempDir(), installed = installedLaneSandbox(home);
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(installed, "old");
    expect(refreshLaneSandbox(home, undefined, platform)).toContain(platform === "darwin" ? "lane-sandbox-macos.sh" : "lane-sandbox.sh");
    expect(readFileSync(installed)).toEqual(readFileSync(platform === "darwin" ? LANE_SANDBOX_MACOS_TEMPLATE : LANE_SANDBOX_TEMPLATE));
    expect(readFileSync(installed, "utf8")).toContain("DORI_LANE_FILES=1");
  }
});

test("Linux non-try input binding refuses a missing managed source", async () => {
  const home = tempDir(), work = join(home, "work");
  mkdirSync(work);
  const bin = fakeBwrap(home, 'while [ "$#" -gt 0 ]; do case "$1" in --ro-bind) case "$2" in *.files) [ -d "$2" ] || exit 9 ;; esac ;; esac; shift; done');
  fakeBun(bin, false);
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "true"], {
    cwd: work, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, DORI_LANE_KEY: "lane-a" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  expect(await child.exited).toBe(9);
  expect(await new Response(child.stderr).text()).toBe(guardWarning);
});

test("macOS: every path reaches the profile resolved (as /var does to /private/var), and only as a -D parameter", async () => {
  const { root, home, wt } = macHome();
  // Reached through symlinks, the way macOS reaches /private/var/folders through /var.
  symlinkSync(home, join(root, "home-link"));
  symlinkSync(wt, join(root, "wt-link"));
  const extra = join(root, "extra");
  const sb = await seatbelt(join(root, "home-link"), join(root, "wt-link"), { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_RW: `${join(root, "home-link", "rw")}:${extra}`, LANE_SANDBOX_VERIFY: join(root, "verify") });

  for (const ok of [join(wt, "a"), join(home, "rw", "a"), join(extra, "a")]) expect({ ok, unlink: allows(sb, "file-write-unlink", ok) }).toEqual({ ok, unlink: true });
  for (const no of [join(root, "verify", "a"), join(root, "a")]) expect({ no, unlink: allows(sb, "file-write-unlink", no) }).toEqual({ no, unlink: false });
  expect(allows(sb, "file-read-data", join(home, ".dori", "env"))).toBe(false);
  expect(Object.values(sb.params).filter((p) => p.includes("-link"))).toEqual([]);
  // No host path is written into the profile text itself.
  expect(sb.profile).not.toContain(root);
});

test("macOS: a cwd as broad as $HOME gets no write grant of its own, so what the host runs stays refused", async () => {
  const { home } = macHome();
  const sb = await seatbelt(home, home, { DORI_LANE_KEY: "lane-a" });
  expect(sb.err).toBe(`lane-sandbox: warning: cwd ${home} is too broad; not making it writable\n`);
  expect(Object.entries(sb.params).filter(([k, v]) => /^W\d+$/.test(k) && v === home)).toEqual([]);
  for (const no of [".ssh/x", ".zshrc", ".dori/env", "Library/LaunchAgents/x.plist"]) expect({ no, write: allows(sb, "file-write-data", join(home, no)) }).toEqual({ no, write: false });
  for (const no of [home, join(home, "x")]) expect({ no, unlink: allows(sb, "file-write-unlink", no) }).toEqual({ no, unlink: false });
});

test("macOS: without DORI_LANE_KEY the command is refused, never run unsandboxed, and --check names a missing or failing sandbox-exec", async () => {
  const { root, home, wt } = macHome();
  const never = join(root, "never-called");
  writeFileSync(never, "#!/bin/sh\nexit 99\n");
  chmodSync(never, 0o755);
  expect(await runMacos(home, wt, ["echo", "plain"], {}, never)).toEqual({ code: 2, out: "", err: "lane-sandbox: DORI_LANE_KEY is not set; refusing to run echo unsandboxed (set DORI_LANE_KEY=<key>, or use --explain or --check)\n" });

  const missing = await runMacos(home, wt, ["--check"], {}, join(root, "no-such-sandbox-exec"));
  expect({ code: missing.code, err: missing.err }).toEqual({ code: 3, err: `lane-sandbox: ${join(root, "no-such-sandbox-exec")} not found\n` });

  const failing = join(root, "failing-sandbox-exec");
  writeFileSync(failing, "#!/bin/sh\necho 'sandbox-exec: syntax error' >&2\necho 'line 2' >&2\nexit 65\n");
  chmodSync(failing, 0o755);
  const bad = await runMacos(home, wt, ["--check"], { DORI_LANE_KEY: "lane-a" }, failing);
  expect({ code: bad.code, err: bad.err }).toEqual({ code: 3, err: "lane-sandbox: sandbox-exec cannot create a sandbox: sandbox-exec: syntax error line 2\n" });

  // A passing check runs /usr/bin/true under the same profile a lane gets.
  const argvFile = join(root, "check-argv");
  const passing = join(root, "passing-sandbox-exec");
  writeFileSync(passing, `#!/bin/sh\nprintf '%s\\0' "$@" > "${argvFile}"\n`);
  chmodSync(passing, 0o755);
  expect(await runMacos(home, wt, ["--check"], {}, passing)).toEqual({ code: 0, out: "DORI_LANE_FILES=1\n", err: "" });
  const argv = readFileSync(argvFile, "utf8").split("\0").slice(0, -1);
  expect(argv[0]).toBe("-p");
  expect(argv[1]).toContain("(deny file-write-unlink (require-not (require-any");
  expect(argv.at(-1)).toBe("/usr/bin/true");
}, 30_000);

test("a granted lane gets its runner's write grants read-write and read grants read-only, before its cwd; an ungranted lane names neither", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const runs = join(root, "blog-writer", "runs"), notes = join(home, "notes");
  mkdirSync(runs, { recursive: true });
  mkdirSync(notes, { recursive: true });
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_RW: runs, LANE_SANDBOX_RO: notes });

  const rw = argv.findIndex((a, i) => a === "--bind-try" && argv[i + 1] === runs && argv[i + 2] === runs);
  const ro = argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === notes && argv[i + 2] === notes);
  const cwd = argv.findLastIndex((a, i) => a === "--bind" && argv[i + 1] === join(home, "work"));
  expect(rw).toBeGreaterThan(-1);
  expect(ro).toBeGreaterThan(-1);
  // A read grant above a writable path must not shadow it: the read-write re-binds, grants and cwd come after it. With
  // no ~/.dori the root is ~/.toodo.
  const out = join(home, ".toodo", "runner", "briefs", "lane-a.out");
  expect(ro).toBeLessThan(argv.findIndex((a, i) => a === "--bind" && argv[i + 1] === out));
  expect(rw).toBeGreaterThan(ro);
  expect(cwd).toBeGreaterThan(ro);
  // ~/notes is a top-level entry of $HOME, bound read-write with the others; the read-only grant after it wins.
  expect(argv.findLastIndex((a, i) => (a === "--bind" || a === "--bind-try") && argv[i + 1] === notes)).toBeLessThan(ro);

  const plain = await sandboxArgv(home, { DORI_LANE_KEY: "lane-b" });
  expect(plain.some((a) => a.startsWith(runs))).toBe(false);
  expect(plain.some((a, i) => a === "--ro-bind-try" && plain[i + 1] === notes)).toBe(false);
});

test("the hide list wins over a lane's grants: a granted path under a hidden one is covered after it is bound", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const hidden = join(root, "private");
  const runs = join(hidden, "runs"), notes = join(hidden, "notes");
  mkdirSync(runs, { recursive: true });
  mkdirSync(notes, { recursive: true });
  mkdirSync(join(home, ".dori"), { recursive: true });
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${hidden}\n`);
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_RW: runs, LANE_SANDBOX_RO: notes });

  const hide = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === hidden);
  expect(hide).toBeGreaterThan(argv.findIndex((a, i) => a === "--bind-try" && argv[i + 1] === runs));
  expect(hide).toBeGreaterThan(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === notes));
});

test("macOS: a granted lane may write and delete in its write grants and read its read grants; the hide list still wins, and an ungranted lane may not delete there", async () => {
  const { root, home, wt } = macHome();
  const runs = join(root, "blog-writer", "runs"), notes = join(root, "notes");
  mkdirSync(runs, { recursive: true });
  mkdirSync(notes, { recursive: true });
  const granted = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_RW: runs, LANE_SANDBOX_RO: notes });
  expect(allows(granted, "file-write-data", join(runs, "topic.lock"))).toBe(true);
  expect(allows(granted, "file-write-unlink", join(runs, "topic.lock"))).toBe(true);
  expect(allows(granted, "file-read-data", join(notes, "a.md"))).toBe(true);
  expect(allows(granted, "file-write-data", join(notes, "a.md"))).toBe(false);
  expect(allows(granted, "file-write-unlink", join(notes, "a.md"))).toBe(false);

  const plain = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" });
  expect(allows(plain, "file-write-data", join(runs, "topic.lock"))).toBe(true);
  expect(allows(plain, "file-write-unlink", join(runs, "topic.lock"))).toBe(false);

  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${join(root, "blog-writer")}\n${notes}\n`);
  const hidden = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", LANE_SANDBOX_RW: runs, LANE_SANDBOX_RO: notes });
  expect(allows(hidden, "file-write-data", join(runs, "topic.lock"))).toBe(false);
  expect(allows(hidden, "file-read-data", join(notes, "a.md"))).toBe(false);
}, 30_000);

/** Whether stat succeeds on `path`, the test bash's `[ -e ]` makes. */
const statable = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
};

/** The `<mode> <path>` lines a template's --explain prints, comments dropped. */
const explainRows = (out: string): string[] => out.split("\n").filter((l) => l !== "" && !l.startsWith("#"));

/**
 * The mounts bwrap makes from `argv`, as --explain rows in mount order: a bind is rw or ro (ro over /dev/null hides the
 * path), a tmpfs other than the root that is remounted read-only later hides its path and any other tmpfs starts empty;
 * a -try bind is skipped when stat fails on its source, as the wrapper's [ -e ] and bwrap skip it. Existence is not
 * enough: a host sandbox can let a path be seen yet refuse its stat (macOS lanes hide ~/.zsh_history that way).
 */
const mountTable = (argv: string[]): string[] => {
  const rows: string[] = [];
  const withTwo = new Set(["--bind", "--bind-try", "--ro-bind", "--ro-bind-try", "--ro-bind-data", "--symlink", "--setenv"]);
  for (let i = 0; i < argv.length && argv[i] !== "--";) {
    const o = argv[i] as string;
    if (withTwo.has(o)) {
      const src = argv[i + 1] as string, dst = argv[i + 2] as string;
      i += 3;
      if (o.endsWith("-try") && !statable(src)) continue;
      if (o === "--bind" || o === "--bind-try") rows.push(`rw ${dst}`);
      // The ssh_config.d copies under /etc or /usr show as ro; any other --ro-bind-data is the empty file a hidden path gets.
      else if (o === "--ro-bind-data") rows.push(`${dst.startsWith("/etc/") || dst.startsWith("/usr/") ? "ro" : "hide"} ${dst}`);
      else if (o === "--ro-bind" || o === "--ro-bind-try") rows.push(`${src === "/dev/null" ? "hide" : "ro"} ${dst}`);
    } else if (o === "--tmpfs") {
      const p = argv[i + 1] as string;
      i += 2;
      const end = argv.indexOf("--");
      const later = argv.slice(i, end < 0 ? undefined : end).some((a, j, rest) => a === "--remount-ro" && rest[j + 1] === p);
      rows.push(`${p !== "/" && later ? "hide" : "empty"} ${p}`);
    } else i += o === "--unshare-pid" || o === "--die-with-parent" ? 1 : 2;
  }
  return rows;
};

linuxTest("--explain prints the mount table bwrap gets, grants, repos, hide list and the hidden sockets included", async () => {
  const root = realpathSync(tempDir());
  const home = join(root, "home");
  const hidden = join(root, "private"), runs = join(root, "runs"), notes = join(root, "notes"), underHidden = join(hidden, "granted");
  const repos = join(root, "repos"), worktrees = join(root, "worktrees");
  for (const d of [hidden, runs, notes, underHidden, join(repos, "app", ".git", "hooks"), worktrees, join(home, ".dori", "runner", "briefs")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(hidden, "key"), "x");
  writeFileSync(join(home, ".gitconfig"), "x");
  const token = join(home, ".dori", "runner", "briefs", "lane-a.1.token");
  writeFileSync(token, "x");
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `# private\n${hidden}\n${join(hidden, "key")}\n${join(root, "missing")}\n`);
  const env = { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: token, LANE_SANDBOX_RW: `${runs}:${underHidden}`, LANE_SANDBOX_RO: notes, LANE_SANDBOX_REPOS: repos, LANE_SANDBOX_WORKTREES: worktrees };

  const argv = await sandboxArgv(home, env);
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--explain"], { cwd: join(home, "work"), env: { PATH: `${join(home, "fake-bin")}:${process.env.PATH ?? ""}`, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, err }).toEqual({ code: 0, err: "" });

  const rows = explainRows(out);
  expect(rows).toEqual(mountTable(argv));
  for (const row of [`rw ${runs}`, `ro ${notes}`, `rw ${worktrees}`, `rw ${join(repos, "app", ".git")}`, `ro ${join(repos, "app", ".git", "hooks")}`, `ro ${token}`, `ro ${home}`, `ro ${join(home, ".dori")}`, `hide ${join(home, ".dori", "runner")}`, `rw ${join(home, ".lane-tmp")}`]) expect(rows).toContain(row);
  // The hide list comes after every grant, so a granted path under a hidden one stays covered.
  expect(rows.indexOf(`hide ${hidden}`)).toBeGreaterThan(rows.indexOf(`rw ${underHidden}`));
  expect(rows).toContain(`hide ${join(hidden, "key")}`);
  // A missing -try source (an absent dotfile) is not listed: bwrap skips it.
  expect(rows.some((r) => r.endsWith(` ${join(home, ".zshrc")}`))).toBe(false);
});

const outsideTmp = (): string => {
  // /tmp is bound read-write after $HOME, so a fake home under it would read as writable: keep it outside /tmp.
  const base = realpathSync(process.env.TMPDIR ?? "/tmp");
  const parent = base === "/tmp" || base.startsWith("/tmp/") ? join(homedir(), ".cache") : base;
  mkdirSync(parent, { recursive: true });
  const fixture = realpathSync(mkdtempSync(join(parent, "dori-explain-")));
  dirs.push(fixture);
  return fixture;
};

linuxTest("Linux runs the Landlock guard file beside the wrapper, bound read-only at its own path, with exactly the deletion grants, and distinguishes w from rw", () => {
  const base = outsideTmp(), home = join(base, "home"), cwd = join(home, "projects", "my app");
  const repos = join(base, "repos"), worktrees = join(base, "worktrees"), grant = join(base, "write grant");
  const root = join(home, ".toodo"), out = join(root, "runner", "briefs", "lane-a.out");
  const state = [".claude", ".codex", ".local/state/claude", ".gradle", ".android", ".swiftpm",
    ".omo", ".cache", ".npm", ".bun/install/cache", ".cargo/registry", ".cargo/git"].map(p => join(home, p));
  const gitDirs = ["app", "lib"].map(p => join(repos, p, ".git"));
  for (const dir of [cwd, worktrees, grant, out, ...state, ...gitDirs]) mkdirSync(dir, { recursive: true });
  git("init", "-q", cwd);
  const secret = join(home, ".gradle", "gradle.properties");
  writeFileSync(secret, "hidden");
  const bin = fakeBwrap(base, `printf '%s\\n' "$@"`);
  fakeBun(bin, true);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, DORI_LANE_KEY: "lane-a",
    LANE_SANDBOX_RW: `${grant}:${join(base, "missing")}`, LANE_SANDBOX_REPOS: repos, LANE_SANDBOX_WORKTREES: worktrees };
  const run = (...args: string[]) => {
    const child = Bun.spawnSync([LINUX_BASH, LINUX_WRAPPER, ...args], { cwd, env });
    expect([child.exitCode, child.stderr.toString()]).toEqual([0, ""]);
    return child.stdout.toString().trimEnd().split("\n");
  };
  const command = ["echo", "two words", "--", "tail"];
  const argv = run(...command);
  const start = argv.indexOf("--") + 1, end = argv.indexOf("--", start + 2);
  expect(argv.slice(start, start + 2)).toEqual([join(bin, "bun"), GUARD_FILE]);
  expect(readFileSync(GUARD_FILE, "utf8")).toBe(`${guardSource()}\n`);
  // The guard reaches the sandbox only as a read-only bind of the real file at its own path, never as a
  // --ro-bind-data copy, which bwrap unlinks and Bun then cannot load.
  const mounts = argv.slice(0, start);
  expect(mounts.flatMap((a, i) => (mounts[i + 1] === GUARD_FILE && mounts[i + 2] === GUARD_FILE ? [a] : []))).toEqual(["--ro-bind"]);
  expect(mounts.filter(a => a === GUARD_FILE)).toHaveLength(2);
  expect(mounts.filter((a, i) => a === "--ro-bind-data" && mounts[i + 2]?.includes("landlock"))).toEqual([]);
  expect(argv.slice(end + 1)).toEqual(command);
  const expected = [cwd, join(cwd, ".git"), worktrees, ...gitDirs, out, join(home, ".lane-tmp"), "/tmp",
    ...state, join(root, "research"), join(root, "heavy"), grant];
  expect(argv.slice(start + 2, end).sort()).toEqual(expected.sort());
  const rows = run("--explain");
  expect(rows[0]).toContain("deletion guard is on; w allows writes but refuses deletes and renames away");
  for (const path of expected) expect(rows).toContain(`rw ${path}`);
  for (const name of ["projects", ".local", ".bun", ".cargo"]) expect(rows).toContain(`w ${join(home, name)}`);
  expect(rows.filter(row => row.includes("landlock"))).toEqual([`ro ${GUARD_FILE}`]);
  expect(rows.indexOf(`hide ${secret}`)).toBeGreaterThan(rows.indexOf(`rw ${join(home, ".gradle")}`));
});

/** The guard source the template embeds between its LANDLOCK heredoc markers. */
const guardSource = (): string => {
  const source = laneSandboxScript(LANE_SANDBOX_TEMPLATE).split("<<'LANDLOCK' || :\n")[1]?.split("\nLANDLOCK\n")[0];
  if (!source) throw new Error("Missing embedded Landlock guard");
  return source;
};

/** Check the kernel independently so a broken helper probe cannot silently skip the enforcement test. */
const hasLandlock = () => {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) return false;
  return Bun.spawnSync([process.execPath, "-e", `
    import { dlopen } from "bun:ffi";
    const { symbols } = dlopen("libc.so.6", { syscall: { args: ["i64", "ptr", "i64", "i64"], returns: "i64" } });
    process.exit(symbols.syscall(444n, null, 0n, 1n) >= 2n ? 0 : 1);
  `]).exitCode === 0;
};

test.skipIf(!hasLandlock())("Linux Landlock allows writes but confines unlink, rmdir and rename to the work area", () => {
  const root = tempDir(), work = join(root, "work"), guard = join(tempDir(), "lane-landlock.ts");
  writeFileSync(guard, `${guardSource()}\n`);
  // Exactly the lane's command line: the guard file, then its arguments.
  const invoke = (...args: string[]) => Bun.spawnSync([process.execPath, guard, ...args], { cwd: root });
  expect(invoke("--probe").exitCode).toBe(0);
  for (const dir of [root, work]) {
    mkdirSync(join(dir, "empty"), { recursive: true });
    for (const name of ["file", "source", "move", "write"]) writeFileSync(join(dir, name), "before");
  }
  const result = invoke(work, "--", "sh", "-ec", `
    printf after > write
    if unlink file; then exit 10; fi
    if rmdir empty; then exit 11; fi
    if mv source destination; then exit 12; fi
    if mv move work/incoming; then exit 13; fi
    cd work
    unlink file
    rmdir empty
    mv source destination
    mkdir sub
    mv move sub/moved
  `);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(join(root, "write"), "utf8")).toBe("after");
  for (const name of ["file", "empty", "source", "move"]) {
    expect(existsSync(join(root, name))).toBe(true);
    expect(existsSync(join(work, name))).toBe(false);
  }
  for (const name of ["destination", "sub/moved"]) expect(readFileSync(join(work, name), "utf8")).toBe("before");
  const failed = invoke(work, "--", "./no-such-command");
  expect(failed.exitCode).toBe(126);
  expect(failed.stderr.toString()).toMatch(/^lane-sandbox: execvp failed \(errno 2\)\n$/);
});

test("Linux without Landlock warns once, runs the command directly and reports every writable bind as rw", async () => {
  const home = realpathSync(tempDir()), cwd = join(home, "work"), bin = join(home, "fake-bin");
  mkdirSync(join(home, "notes"));
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" });
  expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["true", ""]);
  const child = Bun.spawnSync([LINUX_BASH, LINUX_WRAPPER, "--explain"], {
    cwd, env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, DORI_LANE_KEY: "lane-a" },
  });
  expect([child.exitCode, child.stderr.toString()]).toEqual([0, ""]);
  const text = child.stdout.toString();
  expect(text.split("\n")[0]).toContain("deletion guard is off");
  expect(explainRows(text)).toEqual(mountTable(argv));
  expect(explainRows(text)).toContain(`rw ${join(home, "notes")}`);
});

linuxTest("--explain regression: every credential store, ssh key and other lane's token is hidden, and the writable set is exactly the expected one", async () => {
  const fixture = outsideTmp();
  const home = join(fixture, "home");
  const root = join(home, ".dori");
  const R = join(root, "runner");
  const runs = join(fixture, "runs"), repos = join(fixture, "repos"), worktrees = join(fixture, "worktrees");
  for (const d of [runs, join(repos, "app", ".git", "hooks"), worktrees, join(R, "briefs", "lane-a.files"), join(R, "sock", "lane.d")]) mkdirSync(d, { recursive: true });
  // The read-write caches a lane gets, so each -try bind of them is listed.
  for (const d of [".omo", ".cache", ".npm", ".bun/install/cache", ".cargo/registry", ".cargo/git"]) mkdirSync(join(home, d), { recursive: true });
  const secrets = [
    ...CREDENTIAL_DENY, ".dori/env", ".dori/secrets", ".dori/state", ".dori/data", ".dori/backup", ".ssh/id_ed25519",
    ".dori/runner/briefs/x.1.token", ".dori/runner/keys/runner.key", ".dori/runner/relay/key", ".dori/runner/sock/control",
    ".dori/runner/bodies/1.body", ".dori/runner/state.sqlite", ".dori/runner/state.sqlite-wal", ".dori/runner/outbox.sqlite",
  ];
  // Not secrets: readable, never writable.
  const readable = [".dori/lane-sandbox-hide", ".dori/gateway-locks/l", ".dori/runner/briefs/x.md", ".dori/runner/lanes/x/notes.md", ".dori/runner/runner.log", ".ssh/id_ed25519.pub"];
  for (const p of readable) {
    mkdirSync(join(home, p, ".."), { recursive: true });
    writeFileSync(join(home, p), "x\n");
  }
  for (const p of secrets) {
    mkdirSync(join(home, p, ".."), { recursive: true });
    writeFileSync(join(home, p), p.endsWith("lane-sandbox-hide") ? "# nothing extra\n" : "secret\n");
  }
  for (const f of [".ssh/known_hosts", ".dori/runner/briefs/lane-a.md"]) writeFileSync(join(home, f), "x\n");
  // What the host runs outside the sandbox stays read-only under the read-write home.
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  for (const f of [".zshrc", ".gitconfig"]) writeFileSync(join(home, f), "x\n");
  const token = join(R, "briefs", "lane-a.1.token");
  writeFileSync(token, "own\n");
  const env = { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: token, LANE_SANDBOX_RW: runs, LANE_SANDBOX_REPOS: repos, LANE_SANDBOX_WORKTREES: worktrees };

  const argv = await sandboxArgv(home, env);
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--explain"], { cwd: join(home, "work"), env: { PATH: `${join(home, "fake-bin")}:${process.env.PATH ?? ""}`, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const rows = explainRows(out);
  expect(rows).toEqual(mountTable(argv));
  const table = rows.map((l) => ({ mode: l.slice(0, l.indexOf(" ")), path: l.slice(l.indexOf(" ") + 1) }));
  // A later row wins at and below its path.
  const verdict = (p: string) => table.findLast((r) => p === r.path || p.startsWith(`${r.path}/`))?.mode;

  // Each secret is hidden by its own row or by a hidden subtree over it (~/.config, ~/.ssh, ~/.dori/runner).
  expect(secrets.map((p) => [p, verdict(join(home, p))]).filter(([, mode]) => mode !== "hide")).toEqual([]);
  // The lane's own files and what is not a secret show, read-only.
  for (const p of [token, join(R, "briefs", "lane-a.md"), join(home, ".ssh", "known_hosts"), join(home, ".zshrc"), join(home, ".gitconfig"), join(home, ".local", "bin"), ...readable.map((r) => join(home, r))]) expect([p, verdict(p)]).toEqual([p, "ro"]);
  // No row names another lane's token, so nothing re-exposes it.
  expect(table.filter((r) => r.path.endsWith(".token") && r.path !== token)).toEqual([]);
  // The writable set, pinned: a new read-write bind (or a lost one) changes it. Each existing top-level entry of $HOME is
  // read-write too, but the host-run files, ~/.ssh and the Toodo root are not among them. Nothing hidden is writable,
  // and the root's work dirs (heavy, research) are writable.
  const writable = table.filter((r) => r.mode === "rw" && verdict(r.path) === "rw");
  const topLevel = writable.filter((r) => dirname(r.path) === home).map((r) => basename(r.path));
  for (const n of [".zshrc", ".gitconfig", ".ssh", ".dori", ".bashrc"]) expect({ n, writable: topLevel.includes(n) }).toEqual({ n, writable: false });
  for (const n of [".omo", ".cache", ".npm", ".lane-tmp", "work"]) expect({ n, writable: topLevel.includes(n) }).toEqual({ n, writable: true });
  expect(writable.filter((r) => dirname(r.path) !== home).map((r) => r.path).sort()).toEqual([
    "/tmp",
    join(home, ".bun", "install", "cache"), join(home, ".cargo", "git"), join(home, ".cargo", "registry"),
    join(root, "heavy"), join(root, "research"), join(R, "briefs", "lane-a.out"), join(repos, "app", ".git"), runs, worktrees,
  ].sort());
  // /data holds the compatibility links of the home move: read-only, so a lane cannot remove or repoint one.
  if (existsSync("/data")) expect(verdict("/data")).toBe("ro");
});

linuxTest("the gh login file is hidden under the kept gh config bind, and --explain says so; config.yml is not", async () => {
  const home = realpathSync(tempDir());
  const gh = join(home, ".config", "gh");
  mkdirSync(gh, { recursive: true });
  for (const f of ["hosts.yml", "config.yml"]) writeFileSync(join(gh, f), "x");
  const env = { DORI_LANE_KEY: "lane-a" };

  const argv = await sandboxArgv(home, env);
  const over = (p: string) => hiddenFile(argv, p);
  expect(over(join(gh, "hosts.yml"))).toBeGreaterThan(argv.findIndex((a, i) => a === "--ro-bind-try" && argv[i + 1] === gh));
  expect(over(join(gh, "hosts.yml"))).toBeGreaterThan(lastReadWrite(argv, home));
  expect(argv).not.toContain(join(gh, "config.yml"));

  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--explain"], { cwd: join(home, "work"), env: { PATH: `${join(home, "fake-bin")}:${process.env.PATH ?? ""}`, HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const rows = explainRows(out);
  expect(rows).toContain(`hide ${join(gh, "hosts.yml")}`);
  expect(rows.indexOf(`hide ${join(gh, "hosts.yml")}`)).toBeGreaterThan(rows.indexOf(`ro ${gh}`));
  expect(rows).not.toContain(`hide ${join(gh, "config.yml")}`);
});

test("macOS: herdr-core's (hc) state and runtime dirs and each socket HC_SOCKET or its config names are refused, its config is not writable and the hc variables are unset", async () => {
  const { root, home, wt } = macHome();
  const run = join(root, "run"), other = join(root, "other"), state = join(home, ".local", "state", "herdr-core");
  for (const d of [join(run, "herdr-core"), other, join(home, ".config", "herdr-core"), join(state, "default")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".config", "herdr-core", "config.toml"), "socket = '~/hcs/x.sock'\n");
  const env = { DORI_LANE_KEY: "lane-a", XDG_RUNTIME_DIR: run, HC_SOCKET: join(other, "y.sock"), HC_TERMINAL_SOCKET: join(run, "herdr-core", "default.sock"), HC_SESSION: "default", HC_TERMINAL_ID: "t1", HC_SCOPE: "s" };

  const sb = await seatbelt(home, wt, env);
  const refused = [join(run, "herdr-core", "default.sock"), join(run, "herdr-core", "default.holder.ab.sock"), join(other, "y.sock"), join(other, "y.holder.ab.sock"), join(home, "hcs", "x.sock"), join(home, "hcs", "x.holder.cd.sock"), join(state, "default", "default.sock")];
  expect(refused.filter((p) => allows(sb, "network-outbound", p))).toEqual([]);
  // The state dir holds every terminal's screen and the environment the core restarts terminals with.
  expect({ read: allows(sb, "file-read-data", join(state, "default", "terminals.json")), write: allows(sb, "file-write-data", join(state, "default", "restart-env.json")) }).toEqual({ read: false, write: false });
  expect({ read: allows(sb, "file-read-data", join(home, ".config", "herdr-core", "config.toml")), write: allows(sb, "file-write-data", join(home, ".config", "herdr-core", "config.toml")) }).toEqual({ read: true, write: false });
  // Only hc's own sockets: the lane socket and another socket beside HC_SOCKET stay reachable.
  expect(allows(sb, "network-outbound", join(home, ".dori", "runner", "sock", "lane.d", "lane"))).toBe(true);
  expect(allows(sb, "network-outbound", join(other, "z.sock"))).toBe(true);

  const out = join(root, "hc-env");
  const sbx = join(root, "env-sandbox-exec");
  writeFileSync(sbx, `#!/bin/sh\nenv | grep '^HC_' > "${out}"; exit 0\n`);
  chmodSync(sbx, 0o755);
  expect((await runMacos(home, wt, ["true"], env, sbx)).code).toBe(0);
  expect(readFileSync(out, "utf8")).toBe("");
});

test("macOS: no GitHub token variable reaches the lane, whatever an inherited DORI_GITHUB_APP says", async () => {
  const { root, home, wt } = macHome();
  const out = join(root, "github-env");
  const sbx = join(root, "env-sandbox-exec");
  writeFileSync(sbx, `#!/bin/sh\nenv | grep -E '^(GH|GITHUB)_' | sort > "${out}"; exit 0\n`);
  chmodSync(sbx, 0o755);
  const tokens = { GH_TOKEN: "a", GITHUB_TOKEN: "b", GH_ENTERPRISE_TOKEN: "c", GITHUB_ENTERPRISE_TOKEN: "d", GH_CONFIG_DIR: join(root, "gh") };
  expect((await runMacos(home, wt, ["true"], { DORI_LANE_KEY: "lane-a", DORI_GITHUB_APP: "1", ...tokens }, sbx)).code).toBe(0);
  expect(readFileSync(out, "utf8")).toBe(`GH_CONFIG_DIR=${join(root, "gh")}\n`);
  expect((await runMacos(home, wt, ["true"], { DORI_LANE_KEY: "lane-a", ...tokens }, sbx)).code).toBe(0);
  expect(readFileSync(out, "utf8")).toBe(`GH_CONFIG_DIR=${join(root, "gh")}\n`);
});

test("macOS: --explain lists every path the profile names, each with the access the profile gives it", async () => {
  const { root, home, wt, token } = macHome();
  const hidden = join(root, "private"), runs = join(root, "runs"), notes = join(root, "notes"), repos = join(root, "repos"), worktrees = join(root, "worktrees");
  for (const d of [hidden, runs, notes, join(repos, "app", ".git"), worktrees]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".dori", "lane-sandbox-hide"), `${hidden}\n`);
  const env = { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN_FILE: token, LANE_SANDBOX_RW: runs, LANE_SANDBOX_RO: notes, LANE_SANDBOX_REPOS: repos, LANE_SANDBOX_WORKTREES: worktrees, SSH_AUTH_SOCK: join(home, ".config", "ssh-agent", "socket") };

  const sb = await seatbelt(home, wt, env);
  const explained = await runMacos(home, wt, ["--explain"], env, join(root, "no-sandbox-exec"));
  expect({ code: explained.code, err: explained.err }).toEqual({ code: 0, err: "" });
  const rows = explainRows(explained.out).map((l) => ({ mode: l.slice(0, l.indexOf(" ")), path: l.slice(l.indexOf(" ") + 1) }));

  // Every path parameter the profile's file rules use is a row (sockets, /dev and the keychain's temp copies are not paths).
  const named = Object.entries(sb.params).filter(([k]) => /^(W|R|O|U|CRED|HIDE|HC)\d+$|^(DORI_RUNNER|DORI_SECRETS|REVIEW_INPUTS|HOOKS|KEYCHAIN|SSH|SSH_CONFIG|SSH_KNOWN_HOSTS)$/.test(k)).map(([, v]) => v);
  // A glob's parameter is its regex, which the row's pattern (as listed) matches.
  expect(named.filter((p) => !rows.some((r) => r.path === p || (p.startsWith("^") && new RegExp(p).test(r.path))))).toEqual([]);
  expect(sb.params.REPOS_GIT).toBeDefined();
  expect(rows).toContainEqual({ mode: "rw", path: `${repos}/*/.git` });
  // Neither $HOME nor Homebrew is a deletable tree: outside the rows writes are allowed and deletes refused.
  expect(rows.filter((r) => r.path === home || r.path.endsWith("/opt/homebrew"))).toEqual([]);

  // A row's path pattern, * standing for one component, covers the path itself and everything below it.
  const covers = (pattern: string, p: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+")}(/|$)`).test(p);
  const verdict = (p: string) => rows.findLast((r) => covers(r.path, p))?.mode;
  const kc = sb.params.KEYCHAIN;
  for (const row of rows) {
    const at = row.path.replace(/\*/g, "app");
    // ~/.dori/runner itself may be listed (omo resolves a cwd-less lane's parents); the keychain and the readable ssh
    // files are single files.
    const probes = row.path === sb.params.DORI_RUNNER ? [join(at, "x")] : row.path === kc || row.path.startsWith(`${sb.params.SSH}/`) ? [at] : [at, join(at, "x")];
    for (const p of probes) {
      const mode = verdict(p);
      const got = { p, read: allows(sb, "file-read-data", p), write: allows(sb, "file-write-data", p), unlink: allows(sb, "file-write-unlink", p) };
      expect(got).toEqual({ p, read: mode !== "hide", write: mode === "rw", unlink: mode === "rw" });
    }
  }
});

/**
 * A Toodo root at `root`, after the move (the layout marker): something in each store no lane may read, the config, a
 * hook, the lead's dir, a clone, the work dirs and two lanes' runner entries.
 */
const plantRoot = (root: string): void => {
  for (const d of ["secrets", "state/review-inputs", "data", "backup/pre-migrate-1", "gateway-locks", "hooks", "dori", "repos/app/.git", "research", "heavy", "runner/bin", "runner/keys", "runner/sock/lane.d", "runner/briefs/lane-a.files", "runner/lanes/lane-a", "runner/lanes/lane-b"]) mkdirSync(join(root, d), { recursive: true });
  for (const f of ["env", "secrets/s", "state/s", "state/review-inputs/x", "data/toodo.db", "data/web-token", "backup/pre-migrate-1/config.json", "gateway-locks/l", "config.json", "hooks/h", "dori/notes.md", "repos/app/README", "runner/briefs/lane-b.md", "runner/briefs/lane-b.3.token", "runner/keys/runner.key", "runner/state.sqlite"]) writeFileSync(join(root, f), "secret\n");
  writeFileSync(join(root, "lane-sandbox-hide"), "# nothing extra\n");
  writeFileSync(join(root, ".layout"), "");
};

/** The access a lane of the Linux template's --explain table has at each of `paths` under `root`, the last row at or above it winning. */
const linuxVerdicts = async (home: string, cwd: string, env: Record<string, string>, root: string, paths: readonly string[]) => {
  const child = Bun.spawn([LINUX_BASH, LINUX_WRAPPER, "--explain"], { cwd, env: { PATH: process.env.PATH ?? "", HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const table = explainRows(out).map((l) => ({ mode: l.slice(0, l.indexOf(" ")), path: l.slice(l.indexOf(" ") + 1) }));
  const verdict = (p: string) => table.findLast((r) => p === r.path || p.startsWith(`${r.path}/`))?.mode;
  return Object.fromEntries(paths.map((p) => [p, verdict(p === "" ? root : join(root, p))]));
};

/** What a lane may do in a root planted by plantRoot, as linuxVerdicts reports it: the cwd-less lane lane-a's view. */
const ROOT_VERDICTS = {
  // The stores no lane reads, and the runner's secrets: its keys, its state and another lane's token.
  "env": "hide", "secrets/s": "hide", "state/s": "hide", "data/toodo.db": "hide", "data/web-token": "hide", "backup/pre-migrate-1/config.json": "hide",
  "runner/keys/runner.key": "hide", "runner/state.sqlite": "hide", "runner/briefs/lane-b.3.token": "hide",
  // Read-only: the root itself (no new entry), its config and hooks, the lead's dir, a clone's working tree, the review
  // inputs, and what is not a secret: the hide list, the gateway locks and the other lane's runner entries.
  "": "ro", "x": "ro", "config.json": "ro", "hooks/h": "ro", "dori/notes.md": "ro", "repos/app/README": "ro", "state/review-inputs/x": "ro", "runner/bin": "ro",
  "lane-sandbox-hide": "ro", "gateway-locks/l": "ro", "runner/briefs/lane-b.md": "ro", "runner/lanes/lane-b": "ro",
  // Writable: the work dirs and this lane's own runner entries.
  "research/x": "rw", "heavy/x": "rw", "runner/briefs/lane-a.out": "rw", "runner/lanes/lane-a/x": "rw",
} as const;

linuxTest("the Toodo root is read-only but for its work dirs and the lane's own runner entries, and its stores are hidden, with TOODO_HOME outside $HOME", async () => {
  const base = realpathSync(tempDir());
  const home = join(base, "home"), root = join(base, "srv", "toodo");
  plantRoot(root);
  mkdirSync(home, { recursive: true });
  const cwd = join(root, "runner", "lanes", "lane-a");

  expect(await linuxVerdicts(home, cwd, { DORI_LANE_KEY: "lane-a", TOODO_HOME: root }, root, Object.keys(ROOT_VERDICTS))).toEqual(ROOT_VERDICTS);
  // Nothing is made under $HOME for a root elsewhere.
  expect(existsSync(join(home, ".dori"))).toBe(false);
  expect(existsSync(join(home, ".toodo"))).toBe(false);

  // A review lane writes only its findings: the work dirs and its own cwd are read-only too.
  const review = await linuxVerdicts(home, cwd, { DORI_LANE_KEY: "lane-a", TOODO_HOME: root, LANE_SANDBOX_PROFILE: "review" }, root, Object.keys(ROOT_VERDICTS));
  expect(review).toEqual({ ...ROOT_VERDICTS, "research/x": "ro", "heavy/x": "ro", "runner/lanes/lane-a/x": "ro" });
});

linuxTest("after the move (~/.dori a link to ~/.toodo) a cwd-less lane started through the link writes its own runner dir, and every root rule holds at the root's real path", async () => {
  const home = join(realpathSync(tempDir()), "home");
  const root = join(home, ".toodo");
  plantRoot(root);
  symlinkSync(".toodo", join(home, ".dori"));
  const cwd = join(home, ".dori", "runner", "lanes", "lane-a");

  expect(await linuxVerdicts(home, cwd, { DORI_LANE_KEY: "lane-a" }, root, Object.keys(ROOT_VERDICTS))).toEqual(ROOT_VERDICTS);
  const argv = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" }, cwd);
  // The link stays a link in the read-only $HOME: nothing is bound at it, and the lane starts in the real path.
  expect(argv.filter((a) => a === join(home, ".dori") || a.startsWith(`${join(home, ".dori")}/`))).toEqual([]);
  expect(argv[argv.indexOf("--chdir") + 1]).toBe(join(root, "runner", "lanes", "lane-a"));
});

linuxTest("a root under a read-write top-level entry of $HOME (TOODO_HOME=~/work/toodo) is read-only again, and the rest of that entry stays writable", async () => {
  const home = join(realpathSync(tempDir()), "home");
  const root = join(home, "work", "toodo");
  plantRoot(root);
  mkdirSync(join(home, "work", "other"), { recursive: true });

  const got = await linuxVerdicts(home, join(home, "work", "other"), { DORI_LANE_KEY: "lane-a", TOODO_HOME: root }, home, ["work/other/x", "work/toodo", "work/toodo/x", "work/toodo/config.json", "work/toodo/research/x", "work/toodo/env"]);
  expect(got).toEqual({ "work/other/x": "rw", "work/toodo": "ro", "work/toodo/x": "ro", "work/toodo/config.json": "ro", "work/toodo/research/x": "rw", "work/toodo/env": "hide" });
});

/** Runs git with an identity of its own, failing the test on a non-zero exit. */
const git = (...args: string[]): void => {
  expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
};

linuxTest("a cwd's git dir in the Toodo root is bound read-write only when it is a clone's .git under repos/; one elsewhere in the root stays read-only with a warning", async () => {
  const home = join(realpathSync(tempDir()), "home");
  const root = join(home, ".toodo");
  plantRoot(root);
  rmSync(join(root, "repos", "app"), { recursive: true });
  git("init", "-q", join(root, "repos", "app"));
  git("-C", join(root, "repos", "app"), "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", join(root, "repos", "app"), "worktree", "add", "-q", join(root, "worktree", "app-lane-a"));
  // A repo made in the lead's dir, with a worktree outside the root: its git dir is the root's own.
  git("init", "-q", join(root, "dori"));
  git("-C", join(root, "dori"), "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", join(root, "dori"), "worktree", "add", "-q", join(home, "elsewhere"));

  const ok = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" }, join(root, "worktree", "app-lane-a"));
  expect(ok.findIndex((a, i) => a === "--bind" && ok[i + 1] === join(root, "repos", "app", ".git"))).toBeGreaterThan(-1);

  const gitDir = join(root, "dori", ".git");
  const refused = await sandboxArgv(home, { DORI_LANE_KEY: "lane-a" }, join(home, "elsewhere"), `lane-sandbox: warning: the cwd's git dir ${gitDir} is the Toodo root's or holds a protected directory; not binding it rw\n`);
  expect(refused.findIndex((a, i) => a === "--bind" && refused[i + 1] === gitDir)).toBe(-1);
  const rows = mountTable(refused).map((l) => ({ mode: l.slice(0, l.indexOf(" ")), path: l.slice(l.indexOf(" ") + 1) }));
  expect(rows.findLast((r) => gitDir === r.path || gitDir.startsWith(`${r.path}/`))?.mode).toBe("ro");
});

test("macOS: the Toodo root is refused for writes but for its work dirs and the lane's own runner entries, its stores for reads too, and the move's links can be neither removed nor repointed", async () => {
  const { home, wt } = macHome();
  // After the move: the root at ~/.toodo, ~/.dori a link to it, ~/work/repos a link into it.
  const root = join(home, ".toodo");
  plantRoot(root);
  rmSync(join(home, ".dori"), { recursive: true });
  symlinkSync(".toodo", join(home, ".dori"));
  mkdirSync(join(home, "work", "other"), { recursive: true });
  symlinkSync(join(root, "repos"), join(home, "work", "repos"));
  const sb = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a" });
  const read = (p: string) => allows(sb, "file-read-data", p);
  const write = (p: string) => allows(sb, "file-write-data", p);

  for (const no of ["env", "secrets/s", "state/s", "data/toodo.db", "data/web-token", "backup/pre-migrate-1/config.json", "runner/keys/runner.key", "runner/state.sqlite", "runner/briefs/lane-b.3.token"]) {
    expect({ no, read: read(join(root, no)), write: write(join(root, no)) }).toEqual({ no, read: false, write: false });
  }
  for (const ok of ["config.json", "hooks/h", "dori/notes.md", "state/review-inputs/x", "lane-sandbox-hide", "gateway-locks/l", "runner/briefs/lane-b.md", "runner/lanes/lane-b/x"]) {
    expect({ ok, read: read(join(root, ok)), write: write(join(root, ok)) }).toEqual({ ok, read: true, write: false });
  }
  for (const no of [root, join(root, "x"), join(root, "config.json"), join(root, "hooks", "h"), join(root, "dori", "x"), join(root, "repos", "app", "README"), join(home, ".dori"), join(home, "work"), join(home, "work", "repos")]) {
    expect({ no, write: write(no) }).toEqual({ no, write: false });
  }
  for (const ok of [join(root, "research", "x"), join(root, "heavy", "x"), join(root, "runner", "briefs", "lane-a.out", "x"), join(home, "work", "other", "x"), join(home, "Documents", "x")]) {
    expect({ ok, write: write(ok) }).toEqual({ ok, write: true });
  }

  // TOODO_HOME outside $HOME: the same rules at that root, and no ~/.dori is needed.
  const elsewhere = join(dirname(home), "srv", "toodo");
  plantRoot(elsewhere);
  const out = await seatbelt(home, wt, { DORI_LANE_KEY: "lane-a", TOODO_HOME: elsewhere });
  expect({ env: allows(out, "file-read-data", join(elsewhere, "env")), x: allows(out, "file-write-data", join(elsewhere, "x")), research: allows(out, "file-write-data", join(elsewhere, "research", "x")) }).toEqual({ env: false, x: false, research: true });
}, 30_000);

test("macOS: a cwd's git dir elsewhere in the Toodo root than a clone's .git under repos/ is not made writable, with a warning", async () => {
  const { home } = macHome();
  const root = join(home, ".toodo");
  plantRoot(root);
  rmSync(join(home, ".dori"), { recursive: true });
  symlinkSync(".toodo", join(home, ".dori"));
  git("init", "-q", join(root, "dori"));
  git("-C", join(root, "dori"), "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", join(root, "dori"), "worktree", "add", "-q", join(home, "elsewhere"));
  const sb = await seatbelt(home, join(home, "elsewhere"), { DORI_LANE_KEY: "lane-a" });

  expect(sb.err).toBe(`lane-sandbox: warning: the cwd's git dir ${join(root, "dori", ".git")} is the Toodo root's or holds a protected directory; not making it writable\n`);
  expect(allows(sb, "file-write-data", join(root, "dori", ".git", "config"))).toBe(false);
  expect(allows(sb, "file-write-data", join(home, "elsewhere", "x"))).toBe(true);
}, 30_000);
