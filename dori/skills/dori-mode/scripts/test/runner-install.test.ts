import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALL_EXIT, buildBundle, bundleVersion, hcInstallNote, installRunner, installScript, remoteUnit } from "../src/runner/install.ts";
import { run as realRun, type Ran, type RunOptions } from "../src/run.ts";
import { gitVersion } from "../src/runner/version.ts";
import { checkRunnerDir } from "../src/runner/fs-safety.ts";
import { loadPolicy } from "../src/runner/policy.ts";
import { LANE_SANDBOX_MACOS_TEMPLATE, LANE_SANDBOX_TEMPLATE } from "../src/lane-sandbox-install.ts";
import { enrollOverStdio, RunnerAuth, SupervisorAuth } from "../src/runner/auth.ts";
import { readRunnerEndpoints, removeRunnerEndpoint } from "../src/runner/endpoints.ts";
import { readHcMachines } from "../src/runner/hc-machines.ts";
import { installedTransport } from "../src/runner/machines.ts";
import { FORBIDDEN, walk } from "../src/runner/graph-check.ts";
import { downloadToken, PasteEnrollments } from "../src/runner/paste-enroll.ts";

const CODE = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo";
const FINGERPRINT = "sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const UNIT = "ExecStart=@BUN@ @RUNNER@/bin/dori.js runner serve --label @LABEL@ --listen @LISTEN@\nEnvironment=PATH=@PATH@\n";
const BUNDLE = "console.log('runner bundle');\n";
const machine = { label: "worker-a", target: "dori@worker-a" };
const AGENT = ["omo", "--model", "{model}", "{prompt}"];
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Call = { argv: readonly string[]; opts?: RunOptions };
const fakeRun = (result: Partial<Ran> = {}) => {
  const calls: Call[] = [];
  const run = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> => {
    calls.push({ argv, ...(opts ? { opts } : {}) });
    return { code: 0, out: "", err: "", ...result } as Ran;
  };
  return { run, calls };
};
const posixKind = async () => ({ ok: true as const, kind: "posix" as const });
const request = (issued: { count: number }) => {
  const stateDir = mkdtempSync(join(tmpdir(), "runner-install-state-"));
  dirs.push(stateDir);
  return {
    machine, label: "worker-a", listenAddress: "100.101.1.2:7411", stateDir, agentCommand: AGENT,
    issue: () => { issued.count += 1; return { code: CODE, fingerprint: FINGERPRINT }; },
    enroll: () => { throw new Error("unexpected enrollment request"); },
  };
};

test("the enrollment code and fingerprint go only on stdin, never in an argv element", async () => {
  const { run, calls } = fakeRun();
  const issued = { count: 0 };
  const result = await installRunner({ run, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind }, request(issued));
  expect(result).toEqual({ ok: true, version: bundleVersion(BUNDLE) });
  // The install pass, then the live view step's hc machine ls and add.
  expect(calls.map((c) => c.argv[0])).toEqual(["ssh", "hc", "hc"]);
  const call = calls[0] as Call;
  expect(call.argv).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", "dori@worker-a", "sh -s"]);
  for (const arg of call.argv) {
    expect(arg).not.toContain(CODE);
    expect(arg).not.toContain(FINGERPRINT);
  }
  const stdin = call.opts?.stdin ?? "";
  expect(stdin).toContain(CODE);
  expect(stdin).toContain(FINGERPRINT);
  expect(stdin).toContain("runner serve --enroll-only --label 'worker-a'");
  expect(stdin).not.toContain("--connect");
  expect(stdin).toContain(remoteUnit(UNIT, "worker-a", "100.101.1.2:7411").trimEnd());
  expect(issued.count).toBe(1);
});

test("each script exit maps to its result code", async () => {
  const cases: [Partial<Ran>, string][] = [
    [{ code: 255, err: "ssh: connect to host worker-a port 22: Connection refused" }, "RUNNER_INSTALL_UNREACHABLE"],
    [{ code: 124, timedOut: true }, "RUNNER_INSTALL_UNREACHABLE"],
    [{ code: INSTALL_EXIT.noBun }, "RUNNER_INSTALL_NO_BUN"],
    [{ code: INSTALL_EXIT.notLinux }, "RUNNER_INSTALL_UNSUPPORTED"],
    [{ code: 1, err: "'sh' is not recognized as an internal or external command" }, "RUNNER_INSTALL_UNSUPPORTED"],
    [{ code: INSTALL_EXIT.noHc }, "RUNNER_INSTALL_NO_HC"],
    [{ code: INSTALL_EXIT.enroll, err: "RUNNER_ENROLL_REFUSED code used" }, "RUNNER_INSTALL_ENROLL_FAILED"],
    [{ code: INSTALL_EXIT.systemd, err: "Failed to connect to bus" }, "RUNNER_INSTALL_FAILED"],
    [{ code: 1, err: "mkdir: cannot create directory" }, "RUNNER_INSTALL_FAILED"],
  ];
  for (const [ran, code] of cases) {
    const { run } = fakeRun(ran);
    const result = await installRunner({ run, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind }, request({ count: 0 }));
    expect(result.ok ? "ok" : result.code).toBe(code);
  }
});

test("bad inputs are refused before a code is issued or ssh runs", async () => {
  const { run, calls } = fakeRun();
  const issued = { count: 0 };
  const bad = await installRunner({ run, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind }, { ...request(issued), listenAddress: "h:1; rm -rf ~" });
  expect(bad.ok).toBe(false);
  expect(calls).toHaveLength(0);
  expect(issued.count).toBe(0);
  expect(() => installScript("x\nDORI_RUNNER_EOF\ny", UNIT, "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT })).toThrow("heredoc delimiter");
});

const LOGIN_DIR = "/opt/login&tools|x/bin";
const fakeHost = () => {
  const home = mkdtempSync(join(tmpdir(), "runner-install-home-"));
  dirs.push(home);
  const bin = join(home, "fakebin");
  mkdirSync(bin);
  const log = join(home, "argv.log");
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s %s\\n' '${name}' "$*" >> '${log}'\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool("uname", "echo Linux");
  tool("bun", `[ "$1" = --version ] && { echo 1.3.0; exit 0; }; [ "$3" = omo-profile ] && exit 0; [ "$3" = normalize-config ] && { echo "normalize-config" >> '${join(home, "normalized")}'; exit 0; }; cat > '${join(home, "enroll-stdin")}'; mkdir -p "$HOME/.toodo/runner/keys"; echo pinned > "$HOME/.toodo/runner/keys/supervisor.pub"`);
  tool("loginctl", "exit 0");
  tool("systemctl", "exit 0");
  tool("hc", "exit 0");
  tool("omo", "exit 0");
  // The login shell: its profile prints noise and adds a directory to PATH.
  tool("loginsh", `echo 'Welcome to worker-a'; PATH="${LOGIN_DIR}:$PATH" exec /bin/sh -c "$2"`);
  tool("id", "echo dori");
  return { home, bin, log, tool };
};

const PLIST = readFileSync(join(import.meta.dir, "..", "templates", "dori-runner-launchd.plist"), "utf8");
const SYSTEM_TOOLS = ["mkdir", "chmod", "cat", "mv", "rm", "sed", "mktemp", "unzip", "dirname", "cp", "sleep", "tail", "grep", "awk", "tr"];
/** launchctl's answer to `print <domain>/com.dori.runner` once bootout has taken the runner's agent out of the domain. */
const RUNNER_GONE = '[ "$1" = print ] && case "$2" in */com.dori.runner) exit 113 ;; esac;';
/** A Darwin host whose PATH is only the fake bin, with the system tools the script needs linked into it. */
const darwinHost = (launchctl = `${RUNNER_GONE} exit 0`) => {
  const host = fakeHost();
  host.tool("uname", `case "$1" in -m) echo arm64 ;; *) echo Darwin ;; esac`);
  host.tool("id", `[ "$1" = -u ] && echo 501 || echo dori`);
  host.tool("launchctl", launchctl);
  for (const name of SYSTEM_TOOLS) symlinkSync(Bun.which(name) as string, join(host.bin, name));
  return host;
};
const runDarwin = async (host: ReturnType<typeof fakeHost>, script: string) => {
  const p = Bun.spawn(["/bin/sh", "-s"], { stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe", env: { HOME: host.home, PATH: host.bin, SHELL: join(host.bin, "loginsh") } });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, err, out };
};
const darwinScript = () =>
  installScript(BUNDLE, UNIT, "worker-a", "100.101.1.2:7411", { code: CODE, fingerprint: FINGERPRINT }, remoteUnit(PLIST, "worker-a", "100.101.1.2:7411"), AGENT);
const ARGS = ["runner", "serve", "--label", "worker-a", "--listen", "100.101.1.2:7411"];

const runScript = async (host: ReturnType<typeof fakeHost>, script: string) => {
  const p = Bun.spawn(["/bin/sh", "-s"], {
    stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe",
    env: { HOME: host.home, PATH: `${host.bin}:/usr/bin:/bin`, SHELL: join(host.bin, "loginsh") },
  });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, err, out };
};

test("real runner enroll-only completes two SSH stdio passes without a supervisor listener, then install records the worker endpoint", async () => {
  const host = fakeHost();
  host.tool("bun", `exec '${process.execPath}' "$@"`);
  const req = request({ count: 0 });
  const auth = new SupervisorAuth(req.stateDir, { now: () => 1000 });
  const bundle = `import { runnerHostMain } from ${JSON.stringify(join(import.meta.dir, "../src/runner/main.ts"))};\nprocess.exit(await runnerHostMain(process.argv.slice(3)));\n`;
  const calls: Call[] = [];
  try {
    const result = await installRunner({
      run: async (argv, opts) => {
        if (argv[0] === "hc") return { code: 0, out: "", err: "" };
        calls.push({ argv, opts });
        expect(readRunnerEndpoints(req.stateDir)).toEqual({});
        return runScript(host, opts!.stdin!);
      },
      bundle: async () => bundle, kind: posixKind,
    }, {
      ...req, issue: () => ({ code: auth.issueCode(req.label).code, fingerprint: auth.fingerprint }),
      enroll: (body) => auth.enroll(body),
    });
    expect(result).toEqual({ ok: true, version: bundleVersion(bundle), hc: "enabled" });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.argv.at(-1) === "sh -s")).toBe(true);
    expect(calls[0]!.opts!.stdin).not.toContain("reply=");
    expect(calls[1]!.opts!.stdin).toContain("reply=");
    const worker = new RunnerAuth(join(host.home, ".toodo/runner"));
    expect(worker.supervisorKey()).toBe(auth.publicKey);
    expect(auth.key(req.label)?.pubKey).toBe(worker.keyPair().pub);
    expect(readRunnerEndpoints(req.stateDir)).toEqual({ "worker-a": [req.listenAddress] });
    const log = readFileSync(host.log, "utf8");
    expect(log.match(/systemctl --user restart dori-runner.service/g)).toHaveLength(1);
  } finally { auth.close(); }
});

test("a computer removed in the web app and added again by a pasted command enrolls again and gets its endpoint back", async () => {
  const host = fakeHost();
  host.tool("bun", `exec '${process.execPath}' "$@"`);
  const stateDir = mkdtempSync(join(tmpdir(), "runner-install-state-"));
  dirs.push(stateDir);
  const auth = new SupervisorAuth(stateDir, { now: () => 1000 });
  const bundle = `import { runnerHostMain } from ${JSON.stringify(join(import.meta.dir, "../src/runner/main.ts"))};\nprocess.exit(await runnerHostMain(process.argv.slice(3)));\n`;
  const enrollments = new PasteEnrollments({ auth: () => auth, bundle: async () => bundle, agentCommand: AGENT, stateDir, now: () => 1000 });
  // The bootstrap's two passes (templates/runner-enroll.sh): the first prints the request and exits 9, the exchange
  // accepts it, and the second pins the reply and installs the service.
  const add = async (): Promise<number[]> => {
    const { code } = enrollments.issue("worker-a", "100.101.1.2");
    const token = downloadToken("worker-a", code);
    const first = await runScript(host, await enrollments.script("worker-a", "posix", token));
    if (first.code !== INSTALL_EXIT.enrollPending) return [first.code];
    const request = /^RUNNER_ENROLL_REQUEST (\S+)$/m.exec(first.out)?.[1] as string;
    enrollments.exchange("worker-a", token, request);
    return [first.code, (await runScript(host, await enrollments.script("worker-a", "posix", token))).code];
  };
  try {
    expect(await add()).toEqual([INSTALL_EXIT.enrollPending, 0]);
    expect(readRunnerEndpoints(stateDir)).toEqual({ "worker-a": ["100.101.1.2:7411"] });
    // Remove machine (machine-admin.ts #revoke) drops the key and the endpoint on the supervisor only.
    auth.revoke("worker-a");
    removeRunnerEndpoint(stateDir, "worker-a");
    expect(await add()).toEqual([INSTALL_EXIT.enrollPending, 0]);
    expect(readRunnerEndpoints(stateDir)).toEqual({ "worker-a": ["100.101.1.2:7411"] });
    expect(auth.key("worker-a")).toMatchObject({ pubKey: new RunnerAuth(join(host.home, ".toodo/runner")).keyPair().pub });
    expect(auth.key("worker-a")?.revokedAt).toBeUndefined();
  } finally { auth.close(); }
});

test("Windows enrollment returns its proof on SSH stdout and receives the response only through stdin", async () => {
  const req = request({ count: 0 });
  const runnerDir = join(req.stateDir, "worker");
  mkdirSync(runnerDir, { mode: 0o700 });
  const auth = new SupervisorAuth(req.stateDir, { now: () => 1000 });
  const worker = new RunnerAuth(runnerDir);
  const code = auth.issueCode(req.label).code;
  const params = { auth: worker, code, label: req.label, hostId: "windows-host", expectedFingerprint: auth.fingerprint };
  const calls: Call[] = [];
  // Each Windows pass uploads the script with scp, then runs it over ssh with no stdin.
  const uploads: string[] = [];
  try {
    const result = await installRunner({
      run: async (argv, opts) => {
        calls.push({ argv, opts });
        if (argv[0] === "scp") { uploads.push(readFileSync(argv.at(-2)!, "utf8")); return { code: 0, out: "", err: "" }; }
        expect(opts?.stdin).toBeUndefined();
        const reply = /reply=([A-Za-z0-9+/=]+)/.exec(uploads.at(-1)!)?.[1];
        const request = enrollOverStdio(params, reply);
        return request ? { code: INSTALL_EXIT.enrollPending, out: `RUNNER_ENROLL_REQUEST ${request}\r\n`, err: "" } : { code: 0, out: "", err: "" };
      },
      bundle: async () => BUNDLE, kind: async () => ({ ok: true, kind: "windows" }),
    }, { ...req, issue: () => ({ code, fingerprint: auth.fingerprint }), enroll: (body) => auth.enroll(body) });
    expect(result).toMatchObject({ ok: true });
    // Then the live view step's hc machine ls and add.
    expect(calls.map((call) => call.argv[0])).toEqual(["scp", "ssh", "scp", "ssh", "hc", "hc"]);
    expect(uploads[0]).not.toContain("$Enroll.StandardInput.Write('reply=");
    expect(uploads[1]).toContain("$Enroll.StandardInput.Write('reply=");
    expect(calls.flatMap((call) => call.argv).join(" ")).not.toContain(code);
    expect(worker.supervisorKey()).toBe(auth.publicKey);
  } finally { auth.close(); }
});

test("an ssh install adds the host to this host's hc under its label and records the live view machine and the ssh transport", async () => {
  const lines: string[] = [];
  const { run, calls } = fakeRun();
  const req = request({ count: 0 });
  expect(await installRunner({ run, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind, progress: (l) => lines.push(l) }, req)).toEqual({ ok: true, version: bundleVersion(BUNDLE) });
  expect(calls.slice(1).map((c) => c.argv)).toEqual([["hc", "--json", "machine", "ls"], ["hc", "--json", "machine", "add", "--install", "--name", "worker-a", "dori@worker-a"]]);
  expect(readHcMachines(req.stateDir)).toEqual({ "worker-a": "worker-a" });
  expect(lines).toContain("RUNNER_STEP runner=worker-a live view done: hc machine worker-a; web live view attaches over hc");
  // The machine it just added does not turn its next upgrade into an hc install.
  expect(installedTransport(req.stateDir, "worker-a", new Set(["worker-a"]))).toBe("ssh");

  // A label hc already knows only gets the mapping.
  const knownCalls: string[][] = [];
  const known = request({ count: 0 });
  const knownRun = async (argv: readonly string[]): Promise<Ran> => {
    knownCalls.push([...argv]);
    return { code: 0, out: argv[0] === "hc" ? '{"machines":[{"name":"worker-a"}]}' : "", err: "" };
  };
  expect((await installRunner({ run: knownRun, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind }, known)).ok).toBe(true);
  expect(knownCalls.filter((a) => a[0] === "hc")).toEqual([["hc", "--json", "machine", "ls"]]);
  expect(readHcMachines(known.stateDir)).toEqual({ "worker-a": "worker-a" });
});

test("an ssh install whose hc machine add fails still succeeds, records the ssh transport but no live view machine", async () => {
  const lines: string[] = [];
  const req = request({ count: 0 });
  const run = async (argv: readonly string[]): Promise<Ran> =>
    argv[0] !== "hc" ? { code: 0, out: "", err: "" } : argv[3] === "ls" ? { code: 0, out: '{"machines":[]}', err: "" } : { code: 1, out: "", err: '{"error":{"message":"ssh: connect refused"}}' };
  expect(await installRunner({ run, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind, progress: (l) => lines.push(l) }, req)).toEqual({ ok: true, version: bundleVersion(BUNDLE) });
  expect(readHcMachines(req.stateDir)).toEqual({});
  expect(readRunnerEndpoints(req.stateDir)).toEqual({ "worker-a": [req.listenAddress] });
  expect(installedTransport(req.stateDir, "worker-a", new Set())).toBe("ssh");
  expect(lines).toContain("RUNNER_STEP runner=worker-a live view failed: hc machine add: ssh: connect refused; the web live view falls back to screen polling");
});

test("a malformed SSH enrollment request fails without recording an endpoint", async () => {
  const req = request({ count: 0 });
  const { run, calls } = fakeRun({ code: INSTALL_EXIT.enrollPending, out: "RUNNER_ENROLL_REQUEST garbage" });
  const result = await installRunner({ run, bundle: async () => BUNDLE, kind: posixKind }, req);
  expect(result).toMatchObject({ ok: false, code: "RUNNER_INSTALL_ENROLL_FAILED" });
  expect(calls).toHaveLength(1);
  expect(readRunnerEndpoints(req.stateDir)).toEqual({});
});

test("run by sh, the script installs, enrolls through a pipe, and keeps the keys on reinstall", async () => {
  const host = fakeHost();
  const script = installScript(BUNDLE, remoteUnit(UNIT, "worker-a", "100.101.1.2:7411"), "worker-a", "100.101.1.2:7411", { code: CODE, fingerprint: FINGERPRINT }, undefined, AGENT);
  const first = await runScript(host, script);
  expect(first).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  const policyFile = join(host.home, ".toodo/runner/runner-config.json");
  const wrapperPath = join(host.home, ".toodo/runner/bin/lane-sandbox");
  expect(JSON.parse(readFileSync(policyFile, "utf8"))).toEqual({
    agents: { default: AGENT, sandboxed: [wrapperPath, ...AGENT] }, allowedRoots: [host.home, "/tmp"], sandbox: "required", sandboxCheck: [wrapperPath, "--check"],
  });
  expect(loadPolicy(join(host.home, ".toodo/runner"))).toMatchObject({ sandbox: "required", sandboxCheck: [wrapperPath, "--check"] });
  expect(statSync(policyFile).mode & 0o777).toBe(0o600);
  expect(readFileSync(wrapperPath, "utf8")).toBe(readFileSync(LANE_SANDBOX_TEMPLATE, "utf8"));
  expect(statSync(wrapperPath).mode & 0o777).toBe(0o700);
  const argvLog = readFileSync(host.log, "utf8");
  expect(argvLog).not.toContain(CODE);
  expect(argvLog).not.toContain(FINGERPRINT);
  expect(argvLog).toContain("bun ");
  expect(argvLog).toContain("runner serve --enroll-only --label worker-a");
  expect(argvLog).toContain("systemctl --user restart dori-runner.service");
  expect(argvLog).toContain("loginctl enable-linger dori");
  expect(readFileSync(join(host.home, "enroll-stdin"), "utf8")).toBe(`code=${CODE}\nfingerprint=${FINGERPRINT}\n`);
  expect(readFileSync(join(host.home, ".toodo/runner/bin/dori.js"), "utf8")).toBe(BUNDLE);
  const wrapper = join(host.home, ".toodo/runner/bin/dori");
  expect(readFileSync(wrapper, "utf8")).toBe(`#!/bin/sh\nexec "${join(host.bin, "bun")}" "${join(host.home, ".toodo/runner/bin/dori.js")}" "$@"\n`);
  expect(statSync(wrapper).mode & 0o777).toBe(0o700);
  expect(statSync(join(host.home, ".toodo/runner")).mode & 0o777).toBe(0o700);
  const unit = readFileSync(join(host.home, ".config/systemd/user/dori-runner.service"), "utf8");
  expect(unit).toContain(`ExecStart=${join(host.bin, "bun")} ${join(host.home, ".toodo/runner/bin/dori.js")} runner serve --label worker-a --listen 100.101.1.2:7411`);
  expect(unit).not.toMatch(/@[A-Z]+@/);
  expect(existsSync(join(host.home, ".toodo/runner/dori-runner.service.tmp"))).toBe(false);

  writeFileSync(host.log, "");
  writeFileSync(policyFile, '{"agents":{"mine":["claude"]}}\n', { mode: 0o600 });
  const again = await runScript(host, script);
  expect(again.code).toBe(0);
  expect(readFileSync(policyFile, "utf8")).toBe('{"agents":{"mine":["claude"]}}\n');
  expect(again.out).toContain(`RUNNER_CONFIG_SANDBOX_MISSING sandbox:required agents.sandboxed sandboxCheck in ${policyFile}; add them to sandbox lanes on this runner\n`);
  const second = readFileSync(host.log, "utf8");
  expect(second).not.toContain("--enroll-only");
  expect(second).toContain("systemctl --user restart dori-runner.service");
});

test("run by sh without bun on PATH, the script exits with the no-bun code", async () => {
  const host = fakeHost();
  rmSync(join(host.bin, "bun"));
  const script = installScript(BUNDLE, UNIT, "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT });
  const p = Bun.spawn(["/bin/sh", "-s"], { stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe", env: { HOME: host.home, PATH: host.bin, SHELL: join(host.bin, "loginsh") } });
  expect(await p.exited).toBe(INSTALL_EXIT.noBun);
});

const programArguments = (plist: string): string[] =>
  [...(plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] as string);
const plistPath = (home: string) => join(home, "Library/LaunchAgents/com.dori.runner.plist");

test("on Darwin with bun on PATH, the script writes the launchd agent, boots it into the gui domain, and enrolls through a pipe", async () => {
  const host = darwinHost();
  const script = darwinScript();
  expect(script).toContain('sed -e "s|@BUN@|$BUN|g" -e "s|@PATH@|$(xesc "$(dirname "$BUN"):$LP")|g"');
  expect(script).not.toContain('$(dirname "$BUN"):$PATH');
  const result = await runDarwin(host, script);
  expect(result).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  expect(JSON.parse(readFileSync(join(host.home, ".toodo/runner/runner-config.json"), "utf8")).allowedRoots).toEqual([host.home, "/private/tmp"]);
  const bun = join(host.bin, "bun");
  const plist = readFileSync(plistPath(host.home), "utf8");
  expect(plist).not.toMatch(/@[A-Z]+@/);
  expect(programArguments(plist)).toEqual([bun, join(host.home, ".toodo/runner/bin/dori.js"), ...ARGS]);
  expect(plist).toContain(`<key>PATH</key>\n    <string>${host.bin}:/opt/login&amp;tools|x/bin:${host.bin}</string>`);
  expect(plist).toContain(`<string>${join(host.home, ".toodo/runner/runner.log")}</string>`);
  expect(statSync(plistPath(host.home)).mode & 0o777).toBe(0o644);
  const domain = join(host.home, ".toodo/runner/launchd-domain");
  expect(readFileSync(domain, "utf8")).toBe("gui/501\n");
  expect(statSync(domain).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(host.home, ".toodo/runner/bin/dori"), "utf8")).toBe(`#!/bin/sh\nexec "${bun}" "${join(host.home, ".toodo/runner/bin/dori.js")}" "$@"\n`);
  const argvLog = readFileSync(host.log, "utf8");
  expect(argvLog).toContain(`launchctl bootstrap gui/501 ${plistPath(host.home)}`);
  expect(argvLog).toContain("launchctl enable gui/501/com.dori.runner");
  expect(argvLog).toContain("launchctl kickstart -k gui/501/com.dori.runner");
  expect(argvLog).not.toContain("systemctl");
  expect(argvLog).not.toContain("loginctl");
  expect(argvLog).not.toContain(CODE);
  expect(argvLog).not.toContain(FINGERPRINT);
  expect(argvLog).toContain("runner serve --enroll-only --label worker-a");
  expect(readFileSync(join(host.home, "enroll-stdin"), "utf8")).toBe(`code=${CODE}\nfingerprint=${FINGERPRINT}\n`);
  expect(existsSync(join(host.home, ".config"))).toBe(false);
  expect(existsSync(join(host.home, ".toodo/runner/com.dori.runner.plist.tmp"))).toBe(false);
});

test("on Darwin a reinstall keeps the variables an operator added to the agent's EnvironmentVariables and renews the template's", async () => {
  const host = darwinHost();
  mkdirSync(join(host.home, "Library/LaunchAgents"), { recursive: true });
  // As `plutil -insert` leaves it: tab indents, an old PATH, the operator's own entries after the template's.
  writeFileSync(plistPath(host.home), [
    '<?xml version="1.0" encoding="UTF-8"?>', "<plist version=\"1.0\">", "<dict>",
    "\t<key>EnvironmentVariables</key>", "\t<dict>",
    "\t\t<key>PATH</key>", "\t\t<string>/old/bin</string>",
    "\t\t<key>LANG</key>", "\t\t<string>C</string>",
    "\t\t<key>DORI_CLEANUP_TARGETS</key>", "\t\t<string>closedNodeModules=on</string>",
    "\t\t<key>DORI_EXTRA</key>", "\t\t<string>a&amp;b c</string>",
    "\t</dict>", "\t<key>KeepAlive</key>", "\t<true/>", "</dict>", "</plist>", "",
  ].join("\n"));
  const result = await runDarwin(host, darwinScript());
  expect(result).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  const plist = readFileSync(plistPath(host.home), "utf8");
  const env = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1] ?? "";
  const pairs = [...env.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => [m[1], m[2]]);
  expect(pairs).toEqual([
    ["PATH", `${host.bin}:/opt/login&amp;tools|x/bin:${host.bin}`],
    ["LANG", "en_US.UTF-8"],
    ["DORI_CLEANUP_TARGETS", "closedNodeModules=on"],
    ["DORI_EXTRA", "a&amp;b c"],
  ]);
  expect(programArguments(plist)).toEqual([join(host.bin, "bun"), join(host.home, ".toodo/runner/bin/dori.js"), ...ARGS]);
  expect(statSync(plistPath(host.home)).mode & 0o777).toBe(0o644);
  const left = new Bun.Glob("com.dori.runner.plist.*").scanSync({ cwd: join(host.home, ".toodo/runner") });
  expect([...left]).toEqual([]);
  // A second run keeps them once, not twice.
  expect((await runDarwin(host, darwinScript())).code).toBe(0);
  expect(readFileSync(plistPath(host.home), "utf8")).toBe(plist);
});

const CANDIDATES = ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"];
test.skipIf(!Bun.which("zip") || CANDIDATES.some((p) => existsSync(p)))("on Darwin with no bun anywhere, the script downloads the release zip into ~/.toodo/runner/bun", async () => {
  const host = darwinHost();
  const stage = join(host.home, "stage");
  mkdirSync(join(stage, "bun-darwin-aarch64"), { recursive: true });
  copyFileSync(join(host.bin, "bun"), join(stage, "bun-darwin-aarch64/bun"));
  rmSync(join(host.bin, "bun"));
  const zip = Bun.spawn(["zip", "-qr", join(host.home, "fixture.zip"), "bun-darwin-aarch64"], { cwd: stage });
  expect(await zip.exited).toBe(0);
  host.tool("curl", `while [ $# -gt 0 ]; do [ "$1" = -o ] && O=$2; shift; done; cp '${join(host.home, "fixture.zip")}' "$O"`);
  const result = await runDarwin(host, darwinScript());
  expect(result).toMatchObject({ code: 0, err: "" });
  const bun = join(host.home, ".toodo/runner/bun/bun");
  expect(statSync(bun).mode & 0o777).toBe(0o700);
  expect(readFileSync(host.log, "utf8")).toContain("curl -fsSL -o");
  expect(readFileSync(host.log, "utf8")).toContain("https://github.com/oven-sh/bun/releases/latest/download/bun-darwin-aarch64.zip");
  const plist = readFileSync(plistPath(host.home), "utf8");
  expect(programArguments(plist)[0]).toBe(bun);
  expect(plist).toContain(`<string>${join(host.home, ".toodo/runner/bun")}:/opt/login&amp;tools|x/bin:${host.bin}</string>`);
  expect(readFileSync(join(host.home, ".toodo/runner/bin/dori"), "utf8")).toContain(`exec "${bun}"`);
  const left = new Bun.Glob("bun-download.*").scanSync({ cwd: join(host.home, ".toodo/runner"), onlyFiles: false });
  expect([...left]).toEqual([]);
  checkRunnerDir(join(host.home, ".toodo/runner"));
});

test("on Darwin a failing download exits with the no-bun code", async () => {
  const host = darwinHost();
  rmSync(join(host.bin, "bun"));
  host.tool("curl", "exit 22");
  const result = await runDarwin(host, darwinScript());
  expect(result.code).toBe(INSTALL_EXIT.noBun);
  expect(existsSync(plistPath(host.home))).toBe(false);
});

test("on Darwin without a gui domain, the script falls back to the user domain", async () => {
  const host = darwinHost(`[ "$1" = print ] && exit 113; exit 0`);
  const result = await runDarwin(host, darwinScript());
  expect(result).toMatchObject({ code: 0, err: "" });
  expect(readFileSync(join(host.home, ".toodo/runner/launchd-domain"), "utf8")).toBe("user/501\n");
  const argvLog = readFileSync(host.log, "utf8");
  expect(argvLog).toContain(`launchctl bootstrap user/501 ${plistPath(host.home)}`);
  expect(argvLog).toContain("launchctl kickstart -k user/501/com.dori.runner");
});

test("on Darwin the agent is enabled before bootstrap, and a gui domain that refuses bootstrap falls back to the user domain", async () => {
  const host = darwinHost(`${RUNNER_GONE} [ "$1" = bootstrap ] && [ "\${2%%/*}" = gui ] && { echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; }; exit 0`);
  rmSync(join(host.bin, "sleep"));
  host.tool("sleep", "exit 0");
  const result = await runDarwin(host, darwinScript());
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(result.out).toContain(`RUNNER_LAUNCHD_BOOTSTRAP_FAILED gui/501 ${plistPath(host.home)}: Bootstrap failed: 5: Input/output error \n`);
  expect(existsSync(join(host.home, ".toodo/runner/launchd.err"))).toBe(false);
  expect(readFileSync(join(host.home, ".toodo/runner/launchd-domain"), "utf8")).toBe("user/501\n");
  const lines = readFileSync(host.log, "utf8").split("\n").filter((l) => l.startsWith("launchctl "));
  expect(lines.filter((l) => l.startsWith("launchctl bootstrap gui/501 "))).toHaveLength(5);
  const enable = lines.indexOf("launchctl enable user/501/com.dori.runner");
  const bootstrap = lines.indexOf(`launchctl bootstrap user/501 ${plistPath(host.home)}`);
  expect(enable).toBeGreaterThanOrEqual(0);
  expect(bootstrap).toBeGreaterThan(enable);
  expect(lines.at(-1)).toBe("launchctl kickstart -k user/501/com.dori.runner");
});

test("on Darwin an earlier runner agent still loaded after bootout is waited out of the domain before the bootstrap", async () => {
  // Loaded for two more checks after bootout, as a runner that takes a moment to stop.
  const host = darwinHost(`[ "$1" = print ] && case "$2" in */com.dori.runner) N=$(cat "$HOME/prints" 2>/dev/null || echo 0); echo $((N + 1)) > "$HOME/prints"; [ "$N" -lt 2 ] && exit 0; exit 113 ;; esac; exit 0`);
  rmSync(join(host.bin, "sleep"));
  host.tool("sleep", "exit 0");
  const result = await runDarwin(host, darwinScript());
  expect(result).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  const lines = logLines(host.log).filter((l) => l.startsWith("launchctl ") && l.includes("com.dori.runner"));
  expect(lines.slice(0, 6)).toEqual([
    "launchctl bootout gui/501/com.dori.runner",
    "launchctl print gui/501/com.dori.runner",
    "launchctl print gui/501/com.dori.runner",
    "launchctl print gui/501/com.dori.runner",
    "launchctl enable gui/501/com.dori.runner",
    `launchctl bootstrap gui/501 ${plistPath(host.home)}`,
  ]);
  expect(lines.filter((l) => l.startsWith("launchctl bootstrap "))).toHaveLength(1);
  expect(readFileSync(join(host.home, ".toodo/runner/launchd-domain"), "utf8")).toBe("gui/501\n");
});

test("on Darwin the script installs the seatbelt lane-sandbox and a starter policy that runs sandboxed lanes behind it", async () => {
  const host = darwinHost();
  const result = await runDarwin(host, darwinScript());
  expect(result.code).toBe(0);
  const policyFile = join(host.home, ".toodo/runner/runner-config.json");
  const wrapperPath = join(host.home, ".toodo/runner/bin/lane-sandbox");
  expect(JSON.parse(readFileSync(policyFile, "utf8"))).toEqual({
    agents: { default: AGENT, sandboxed: [wrapperPath, ...AGENT] }, allowedRoots: [host.home, "/private/tmp"], sandbox: "required", sandboxCheck: [wrapperPath, "--check"],
  });
  expect(loadPolicy(join(host.home, ".toodo/runner"))).toMatchObject({ sandbox: "required", sandboxCheck: [wrapperPath, "--check"] });
  expect(readFileSync(wrapperPath, "utf8")).toBe(readFileSync(LANE_SANDBOX_MACOS_TEMPLATE, "utf8"));
  // The lane's input directory needs no rule of its own: the runner dir is readable but for its credentials.
  expect(readFileSync(wrapperPath, "utf8")).not.toContain('"$R/briefs/$key.files"');
  expect(readFileSync(wrapperPath, "utf8")).toContain('w "$R/briefs/$key.out"');
  expect(readFileSync(wrapperPath, "utf8")).toContain('echo "DORI_LANE_FILES=1"');
  expect(statSync(wrapperPath).mode & 0o777).toBe(0o700);
  expect(result.out).not.toContain("RUNNER_CONFIG_SANDBOX_MISSING");
  // The installed bundle adds the omo profile those lanes run under; a Linux host has no nested sandbox to avoid.
  expect(readFileSync(host.log, "utf8")).toContain(`bun ${join(host.home, ".toodo/runner/bin/dori.js")} runner omo-profile\n`);
  // A reinstall over an operator's file names every key it lacks for sandboxed lanes, and leaves the file alone.
  writeFileSync(policyFile, '{"agents":{"default":["claude"]}}\n', { mode: 0o600 });
  const again = await runDarwin(host, darwinScript());
  expect(again.code).toBe(0);
  expect(again.out).toContain(`RUNNER_CONFIG_SANDBOX_MISSING sandbox:required agents.sandboxed sandboxCheck in ${policyFile}; add them to sandbox lanes on this runner\n`);
  expect(readFileSync(policyFile, "utf8")).toBe('{"agents":{"default":["claude"]}}\n');
});

test("a Linux reinstall over a complete sandbox policy prints no missing-key line; the generated script parses under sh -n", async () => {
  const host = fakeHost();
  expect((await runScript(host, linuxScript())).code).toBe(0);
  const wrapper = readFileSync(join(host.home, ".toodo/runner/bin/lane-sandbox"), "utf8");
  expect(wrapper).toContain('keep "$input_bind" "$R/briefs/$key.files"');
  expect(wrapper).toContain('keep "$output_bind" "$R/briefs/$key.out"');
  expect(wrapper).toContain('echo "DORI_LANE_FILES=1"');
  const again = await runScript(host, linuxScript());
  expect(again).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  expect(readFileSync(host.log, "utf8")).not.toContain("omo-profile");
  const p = Bun.spawn(["/bin/sh", "-n"], { stdin: new TextEncoder().encode(linuxScript()), stdout: "pipe", stderr: "pipe" });
  const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  expect({ code, err }).toEqual({ code: 0, err: "" });
});

test("the lane-sandbox payload is checked against the heredoc delimiter too", () => {
  expect(() => installScript(BUNDLE, UNIT, "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT }, "plist", [], { unit: "u", plist: "p" }, "a\nDORI_RUNNER_EOF\n")).toThrow("heredoc delimiter");
});

test("on any other OS the script exits with the unsupported code before touching anything", async () => {
  const host = fakeHost();
  host.tool("uname", "echo FreeBSD");
  const result = await runScript(host, darwinScript());
  expect(result.code).toBe(INSTALL_EXIT.notLinux);
  expect(existsSync(join(host.home, ".toodo"))).toBe(false);
});

test("the runner directory the script leaves passes the runner's own safety check, on Linux and on Darwin", async () => {
  const linux = fakeHost();
  const linuxScript = installScript(BUNDLE, remoteUnit(UNIT, "worker-a", "h:1"), "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT }, undefined, AGENT);
  expect((await runScript(linux, linuxScript)).code).toBe(0);
  checkRunnerDir(join(linux.home, ".toodo/runner"));
  const darwin = darwinHost();
  mkdirSync(join(darwin.home, ".toodo/runner"), { recursive: true, mode: 0o700 });
  writeFileSync(join(darwin.home, ".toodo/runner/runner.log"), "old\n", { mode: 0o644 });
  expect((await runDarwin(darwin, darwinScript())).code).toBe(0);
  expect(statSync(join(darwin.home, ".toodo/runner/runner.log")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(darwin.home, ".toodo/runner/runner.log"), "utf8")).toBe("old\n");
  checkRunnerDir(join(darwin.home, ".toodo/runner"));
});

test("the script creates ~/.toodo/runner/evidence at 0700 and tightens an existing 0755 one, on Linux and on Darwin", async () => {
  for (const [makeHost, runIt, script] of [[fakeHost, runScript, linuxScript], [darwinHost, runDarwin, darwinScript]] as const) {
    const fresh = makeHost();
    expect((await runIt(fresh, script())).code).toBe(0);
    expect(statSync(join(fresh.home, ".toodo/runner/evidence")).mode & 0o777).toBe(0o700);
    const loose = makeHost();
    mkdirSync(join(loose.home, ".toodo/runner/evidence"), { recursive: true, mode: 0o700 });
    chmodSync(join(loose.home, ".toodo/runner/evidence"), 0o755);
    expect((await runIt(loose, script())).code).toBe(0);
    expect(statSync(join(loose.home, ".toodo/runner/evidence")).mode & 0o777).toBe(0o700);
    checkRunnerDir(join(loose.home, ".toodo/runner"));
  }
}, 30_000);

test("an upgrade where ~/.dori only links to the resolved root has the new bundle normalize runner-config.json; a real ~/.dori stays the root", async () => {
  const host = fakeHost();
  mkdirSync(join(host.home, ".toodo/runner"), { recursive: true, mode: 0o700 });
  writeFileSync(join(host.home, ".toodo/.layout"), "");
  symlinkSync(".toodo", join(host.home, ".dori"));
  writeFileSync(join(host.home, ".toodo/runner/runner-config.json"), "{}\n", { mode: 0o600 });
  expect((await runScript(host, linuxScript())).code).toBe(0);
  expect(readFileSync(join(host.home, "normalized"), "utf8")).toBe("normalize-config\n");
  const legacy = fakeHost();
  mkdirSync(join(legacy.home, ".dori/runner"), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacy.home, ".dori/runner/runner-config.json"), "{}\n", { mode: 0o600 });
  expect((await runScript(legacy, linuxScript())).code).toBe(0);
  expect(existsSync(join(legacy.home, "normalized"))).toBe(false);
  expect(readFileSync(join(legacy.home, ".dori/runner/bin/dori.js"), "utf8")).toBe(BUNDLE);
  expect(readFileSync(join(legacy.home, ".config/systemd/user/dori-runner.service"), "utf8")).toContain(join(legacy.home, ".dori/runner/bin/dori.js"));
});

test("the launchd plist is checked against the heredoc delimiter too", () => {
  expect(() => installScript(BUNDLE, UNIT, "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT }, "a\nDORI_RUNNER_EOF\n")).toThrow("heredoc delimiter");
});

test("a bundle run outside any git checkout reports the git SHA it was built from", async () => {
  const sha = await gitVersion(realRun, import.meta.dir);
  expect(sha).toMatch(/^[0-9a-f]{7,}$/);
  const dir = mkdtempSync(join(tmpdir(), "dori-runner-version-"));
  dirs.push(dir);
  expect(await gitVersion(realRun, dir)).toBeUndefined();
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, `import { run } from ${JSON.stringify(join(import.meta.dir, "../src/run.ts"))};
import { runnerVersion } from ${JSON.stringify(join(import.meta.dir, "../src/runner/version.ts"))};
console.log((await runnerVersion(run, import.meta.dir)) ?? "-");\n`);
  const out = join(dir, "dori.js");
  writeFileSync(out, await buildBundle(realRun, entry)());
  const ran = await realRun(["bun", out], { timeoutMs: 30_000, cwd: dir });
  expect(ran.out.trim()).toBe(sha as string);
}, 60_000);

test("the runner entry bundles to a single file that holds no supervisor or store-conversion module", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-runner-graph-"));
  dirs.push(dir);
  const meta = join(dir, "meta.json");
  const ran = await realRun(["bun", "build", "src/runner/bin.ts", "--target=bun", `--outfile=${join(dir, "dori.js")}`, `--metafile=${meta}`], { timeoutMs: 60_000, cwd: join(import.meta.dir, "..") });
  expect(ran.err).not.toContain("cannot write multiple output files");
  expect(ran.code).toBe(0);
  const inputs = Object.keys(JSON.parse(readFileSync(meta, "utf8")).inputs);
  expect(inputs.filter((file) => /src\/(store-import|supervise[^/]*|claude-quota)\.ts$/.test(file))).toEqual([]);
}, 90_000);

test("the runner import graph, dynamic imports included, reaches the runner and no supervisor or store-conversion module", () => {
  const srcRoot = join(import.meta.dir, "../src");
  const reached = [...walk(join(srcRoot, "runner/bin.ts"), srcRoot).keys()];
  expect(reached).toContain(join(srcRoot, "runner/main.ts"));
  expect(reached.filter((file) => FORBIDDEN.test(file))).toEqual([]);
});

const linuxScript = () => installScript(BUNDLE, remoteUnit(UNIT, "worker-a", "h:1"), "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT }, undefined, AGENT);
const logLines = (log: string) => readFileSync(log, "utf8").split("\n");
const plistKey = (plist: string, key: string): string => plist.match(new RegExp(`<key>${key}</key>\\s*(<[^>]+>(?:[^<]*</[a-z]+>)?)`))?.[1] ?? "";
const hcUnitPath = (home: string) => join(home, ".config/systemd/user/hc-core.service");
const hcPlistPath = (home: string) => join(home, "Library/LaunchAgents/com.dori.hc.plist");

test("the runner unit only Wants= and is After= the hc core unit", () => {
  const runnerUnit = readFileSync(join(import.meta.dir, "..", "templates", "dori-runner-remote.service"), "utf8");
  expect(runnerUnit).toContain("\nWants=hc-core.service\n");
  expect(runnerUnit).toContain("\nAfter=hc-core.service\n");
  expect(runnerUnit).not.toMatch(/^(Requires|BindsTo|PartOf|Requisite)=/m);
  expect(runnerUnit).not.toContain("herdr");
});

test("the hc core templates: a oneshot `hc server start` user unit and a one-shot `hc server start` launchd agent", () => {
  const unit = readFileSync(join(import.meta.dir, "..", "templates", "hc-core.service"), "utf8");
  expect(unit).toContain("Type=oneshot\n");
  expect(unit).toContain("RemainAfterExit=yes\n");
  expect(unit).toContain("ExecStart=@HC_BIN@ server start\n");
  expect(unit).toContain("Environment=PATH=@PATH@\n");
  expect(unit).toContain("WantedBy=default.target\n");
  const plist = readFileSync(join(import.meta.dir, "..", "templates", "dori-hc-launchd.plist"), "utf8");
  expect(programArguments(plist)).toEqual(["@HC_BIN@", "server", "start"]);
  expect(plistKey(plist, "Label")).toBe("<string>com.dori.hc</string>");
  expect(plistKey(plist, "RunAtLoad")).toBe("<true/>");
  expect(plistKey(plist, "AbandonProcessGroup")).toBe("<true/>");
  expect(plist).not.toContain("<key>KeepAlive</key>");
});

test("on Linux the script writes the hc core unit from the login shell, enables it with the runner and starts it before the runner restarts", async () => {
  const host = fakeHost();
  const script = linuxScript();
  expect(script).toContain(`[ -n "$HC" ] || exit ${INSTALL_EXIT.noHc}`);
  // The lane-sandbox payload names hc's own herdr-core directories and a missing hc comes from its installer; nothing
  // else mentions herdr.
  expect(script.replaceAll("herdr-core", "").replaceAll("https://releases.herdr.dev/core/install.sh", "")).not.toContain("herdr");
  const result = await runScript(host, script);
  expect(result).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  const unit = readFileSync(hcUnitPath(host.home), "utf8");
  expect(unit).toContain(`ExecStart=${join(host.bin, "hc")} server start\n`);
  expect(unit).toContain(`Environment=PATH=${LOGIN_DIR}:${host.bin}:/usr/bin:/bin\n`);
  expect(unit).not.toMatch(/@[A-Z_]+@/);
  expect(statSync(hcUnitPath(host.home)).mode & 0o777).toBe(0o644);
  expect(existsSync(join(host.home, ".toodo/runner/hc-core.service.tmp"))).toBe(false);
  const lines = logLines(host.log);
  const start = lines.indexOf("systemctl --user start hc-core.service");
  expect(lines).toContain("systemctl --user enable hc-core.service dori-runner.service");
  expect(start).toBeGreaterThan(lines.indexOf("systemctl --user daemon-reload"));
  expect(lines.indexOf("systemctl --user restart dori-runner.service")).toBeGreaterThan(start);
  expect(readFileSync(host.log, "utf8")).not.toContain("herdr");
  checkRunnerDir(join(host.home, ".toodo/runner"));
});

/**
 * A curl that answers hc's and omo's installer URLs with a script that installs a stub into ~/.local/bin the way the real
 * installers do (hc as herdr-core with an hc link beside it), or fails for the tools named in `failing`.
 */
const installerCurl = (host: ReturnType<typeof fakeHost>, failing: readonly string[] = []) => host.tool("curl", `case "$*" in
*herdr.dev*) ${failing.includes("hc") ? "exit 22" : `cat <<'EOF'
D=\${HC_INSTALL_DIR:-$HOME/.local/bin}; mkdir -p "$D" && printf '#!/bin/sh\\nexit 0\\n' > "$D/herdr-core" && chmod 755 "$D/herdr-core" && ln -s herdr-core "$D/hc"
EOF
`} ;;
*omo.dev*) ${failing.includes("omo") ? "exit 22" : `cat <<'EOF'
mkdir -p "$HOME/.local/bin" && printf '#!/bin/sh\\nexit 0\\n' > "$HOME/.local/bin/omo" && chmod 755 "$HOME/.local/bin/omo"
EOF
`} ;;
*) exit 22 ;;
esac`);

test("without hc on the login PATH the script installs it into ~/.local/bin and runs hc's core and the runner with that directory on PATH", async () => {
  const host = fakeHost();
  rmSync(join(host.bin, "hc"));
  installerCurl(host);
  const lb = join(host.home, ".local/bin");
  const result = await runScript(host, linuxScript());
  expect(result.code).toBe(0);
  expect(result.out).toBe("DORI_HC enabled\n");
  expect(logLines(host.log)).toContain("curl -fsSL https://releases.herdr.dev/core/install.sh");
  const unit = readFileSync(hcUnitPath(host.home), "utf8");
  expect(unit).toContain(`ExecStart=${join(lb, "hc")} server start\n`);
  expect(unit).toContain(`Environment=PATH=${lb}:${LOGIN_DIR}:`);
  expect(readFileSync(join(host.home, ".config/systemd/user/dori-runner.service"), "utf8")).toContain(`Environment=PATH=${lb}:`);
});

test("hc and omo already in ~/.local/bin but not on the login PATH are used from there, not installed again", async () => {
  const host = fakeHost();
  installerCurl(host);
  const lb = join(host.home, ".local/bin");
  mkdirSync(lb, { recursive: true });
  for (const name of ["hc", "omo"]) {
    copyFileSync(join(host.bin, name), join(lb, name));
    chmodSync(join(lb, name), 0o755);
    rmSync(join(host.bin, name));
  }
  const result = await runScript(host, linuxScript());
  expect(result).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  expect(readFileSync(host.log, "utf8")).not.toContain("curl ");
  const unit = readFileSync(hcUnitPath(host.home), "utf8");
  expect(unit).toContain(`ExecStart=${join(lb, "hc")} server start\n`);
  expect(unit).toContain(`Environment=PATH=${lb}:${LOGIN_DIR}:`);
});

test("without omo on the login PATH the script installs it into ~/.local/bin and puts that directory on hc's core PATH", async () => {
  const missing = fakeHost();
  rmSync(join(missing.bin, "omo"));
  installerCurl(missing);
  const installed = await runScript(missing, linuxScript());
  expect(installed.code).toBe(0);
  expect(logLines(missing.log)).toContain("curl -fsSL https://get.omo.dev/install.sh");
  expect(existsSync(join(missing.home, ".local/bin/omo"))).toBe(true);
  expect(readFileSync(hcUnitPath(missing.home), "utf8")).toContain(`Environment=PATH=${join(missing.home, ".local/bin")}:${LOGIN_DIR}:`);
});

test("hc and omo on the login PATH are used as they are: no installer runs", async () => {
  const present = fakeHost();
  installerCurl(present);
  expect((await runScript(present, linuxScript())).code).toBe(0);
  expect(readFileSync(present.log, "utf8")).not.toContain("curl ");
  expect(readFileSync(hcUnitPath(present.home), "utf8")).not.toContain(".local/bin");
});

test("an omo that cannot be installed is printed and does not stop the install", async () => {
  const failing = fakeHost();
  rmSync(join(failing.bin, "omo"));
  installerCurl(failing, ["omo"]);
  const result = await runScript(failing, linuxScript());
  expect(result.code).toBe(0);
  expect(result.out).toContain("RUNNER_OMO_MISSING omo could not be installed");
  expect(result.out).toContain("DORI_HC enabled\n");
});

test("without hc on the login PATH and a failing hc installer the script enrolls, then exits with the no-hc code before writing any service", async () => {
  for (const [host, runIt] of [[fakeHost(), runScript], [darwinHost(), runDarwin]] as const) {
    rmSync(join(host.bin, "hc"));
    installerCurl(host, ["hc"]);
    expect((await runIt(host, runIt === runScript ? linuxScript() : darwinScript())).code).toBe(INSTALL_EXIT.noHc);
    expect(existsSync(join(host.home, ".toodo/runner/keys/supervisor.pub"))).toBe(true);
    expect(existsSync(join(host.home, ".config/systemd/user/dori-runner.service"))).toBe(false);
    expect(existsSync(join(host.home, "Library/LaunchAgents/com.dori.runner.plist"))).toBe(false);
  }
});

test("an unsafe runner directory at enrollment exits with its own code, not the refused-enrollment one, and installs nothing after", async () => {
  const host = fakeHost();
  host.tool("bun", `[ "$1" = --version ] && { echo 1.3.0; exit 0; }; echo "RUNNER_DIR_UNSAFE $HOME/.toodo/runner/bun/bun mode mode=0775" >&2; exit ${INSTALL_EXIT.runnerDir}`);
  rmSync(join(host.bin, "hc"));
  installerCurl(host, ["hc"]);
  const result = await runScript(host, linuxScript());
  expect(result.code).toBe(INSTALL_EXIT.runnerDir);
  expect(readFileSync(host.log, "utf8")).not.toContain("curl ");
  expect(existsSync(join(host.home, ".config/systemd/user/dori-runner.service"))).toBe(false);
});

test("hc found only on the login shell's PATH is accepted", async () => {
  const host = fakeHost();
  const loginBin = join(host.home, "login-bin");
  mkdirSync(loginBin);
  copyFileSync(join(host.bin, "hc"), join(loginBin, "hc"));
  chmodSync(join(loginBin, "hc"), 0o755);
  rmSync(join(host.bin, "hc"));
  host.tool("loginsh", `PATH="${loginBin}:$PATH" exec /bin/sh -c "$2"`);
  const result = await runScript(host, linuxScript());
  expect(result.code).toBe(0);
  expect(readFileSync(hcUnitPath(host.home), "utf8")).toContain(`ExecStart=${join(loginBin, "hc")} server start\n`);
});

test("on Darwin the hc agent is bootstrapped into the runner's domain only when not loaded, never booted out", async () => {
  const host = darwinHost(`[ "$1" = print ] && case "$2" in */com.dori.hc|*/com.dori.runner) exit 113 ;; esac; exit 0`);
  const result = await runDarwin(host, darwinScript());
  expect(result).toEqual({ code: 0, err: "", out: "DORI_HC enabled\n" });
  const plist = readFileSync(hcPlistPath(host.home), "utf8");
  expect(plist).not.toMatch(/@[A-Z_]+@/);
  expect(programArguments(plist)).toEqual([join(host.bin, "hc"), "server", "start"]);
  expect(plist).toContain(`<string>${join(host.home, ".toodo/runner/hc.log")}</string>`);
  expect(statSync(join(host.home, ".toodo/runner/hc.log")).mode & 0o777).toBe(0o600);
  const lines = logLines(host.log);
  expect(lines.indexOf(`launchctl bootstrap gui/501 ${hcPlistPath(host.home)}`)).toBeGreaterThan(lines.indexOf("launchctl enable gui/501/com.dori.hc"));
  expect(readFileSync(host.log, "utf8")).not.toMatch(/launchctl (bootout|kill|stop)[^\n]*com\.dori\.hc|herdr/);
  // Loaded already: the reinstall only rewrites the plist.
  writeFileSync(host.log, "");
  host.tool("launchctl", `${RUNNER_GONE} exit 0`);
  expect((await runDarwin(host, darwinScript())).code).toBe(0);
  expect(logLines(host.log).filter((l) => l.startsWith("launchctl ") && l.includes("com.dori.hc"))).toEqual(["launchctl print gui/501/com.dori.hc"]);
  checkRunnerDir(join(host.home, ".toodo/runner"));
});

test("the script's DORI_HC line is the install result's hc, named on the RUNNER_INSTALLED line", async () => {
  const { run } = fakeRun({ out: "enrolled\nDORI_HC enabled\n" });
  const result = await installRunner({ run, bundle: async () => BUNDLE, unitTemplate: UNIT, kind: posixKind }, request({ count: 0 }));
  expect(result).toEqual({ ok: true, version: bundleVersion(BUNDLE), hc: "enabled" });
  expect(hcInstallNote("enabled")).toBe("hc=enabled (its core starts at boot)");
  expect(hcInstallNote(undefined)).toBe("hc=unknown");
});

/** A supervisor host's hc: `answer` gets each hc argv (without `hc` and `--json`) and its stdin; the rest exit 0. */
const hcHost = (answer: (args: readonly string[], stdin?: string) => Partial<Ran> | undefined = () => undefined) => {
  const calls: Call[] = [];
  const run = async (argv: readonly string[], opts?: RunOptions): Promise<Ran> => {
    calls.push({ argv, ...(opts ? { opts } : {}) });
    expect(argv[0]).toBe("hc");
    const args = argv.slice(1).filter((a) => a !== "--json");
    const fixed = args[0] === "kill" || args[0] === "get" ? { code: 3, err: '{"error":{"kind":"not_found"}}' } : undefined;
    return { code: 0, out: "", err: "", ...(answer(args, opts?.stdin) ?? fixed ?? {}) } as Ran;
  };
  const args = (verb: string) => calls.map((c) => c.argv.slice(1).filter((a) => a !== "--json")).filter((a) => a[0] === verb);
  return { run, calls, args };
};
const HC_OK = { out: "DORI_INSTALL_START\nDORI_BUN /opt/bun/bun\nDORI_RUNNER /home/w/.toodo/runner\n" };
const hcRequest = () => ({ ...request({ count: 0 }), transport: "hc" as const });

test("over hc, the machine is added once, files go up with hc file write, the script runs on hc exec stdin, and the runner starts in the kept terminal", async () => {
  const host = hcHost((args) => (args[0] === "machine" && args[1] === "ls" ? { out: '{"machines":[]}' } : args[0] === "exec" ? HC_OK : undefined));
  const req = hcRequest();
  const result = await installRunner({ run: host.run, bundle: async () => BUNDLE, laneSandbox: "linux-wrapper\n", laneSandboxMacos: "macos-wrapper\n" }, req);
  expect(result).toEqual({ ok: true, version: bundleVersion(BUNDLE), hc: "terminal" });
  expect(host.args("machine")).toEqual([["machine", "ls"], ["machine", "add", "--install", "--name", "worker-a", "dori@worker-a"]]);
  const writes = host.calls.filter((c) => c.argv.includes("write"));
  expect(writes.map((c) => [c.argv.at(-1), c.opts?.stdin])).toEqual([
    [".toodo-runner-bundle.tmp", BUNDLE], [".toodo-runner-lane-sandbox.linux.tmp", "linux-wrapper\n"], [".toodo-runner-lane-sandbox.macos.tmp", "macos-wrapper\n"],
  ]);
  expect(host.args("exec")).toEqual([["exec", "-i", "--on", "worker-a", "sh", "-s"]]);
  const script = host.calls.find((c) => c.argv.includes("exec"))?.opts?.stdin ?? "";
  expect(script).toContain(CODE);
  expect(script).not.toContain(BUNDLE);
  expect(script).not.toContain("systemctl --user restart");
  for (const call of host.calls) expect(call.argv.join(" ")).not.toContain(CODE);
  // The old terminal is ended before the new one is started under the same name.
  const verbs = host.calls.map((c) => c.argv.slice(1).filter((a) => a !== "--json")[0]);
  expect(verbs.lastIndexOf("kill")).toBeLessThan(verbs.lastIndexOf("run"));
  expect(host.args("run")).toEqual([[
    "run", "--on", "worker-a", "--bg", "--keep", "--no-parent", "--no-notify", "--name", "dori-runner", "--label", "dori.runner=worker-a",
    "--", "sh", "-c", 'umask 077 && exec "$@"', "sh", "/opt/bun/bun", "/home/w/.toodo/runner/bin/dori.js", ...ARGS,
  ]]);
  expect(readRunnerEndpoints(req.stateDir)).toEqual({ "worker-a": [req.listenAddress] });
  expect(readHcMachines(req.stateDir)).toEqual({ "worker-a": "worker-a" });
  expect(installedTransport(req.stateDir, "worker-a", new Set())).toBe("hc");
  expect(hcInstallNote("terminal")).toBe("hc=terminal (the runner runs in the kept hc terminal dori-runner)");

  const known = hcHost((args) => (args[0] === "machine" ? { out: '{"machines":[{"name":"worker-a"}]}' } : args[0] === "exec" ? HC_OK : undefined));
  expect(await installRunner({ run: known.run, bundle: async () => BUNDLE }, hcRequest())).toMatchObject({ ok: true, hc: "terminal" });
  expect(known.args("machine")).toEqual([["machine", "ls"]]);
});

test("over hc, a first install enrolls in a second exec pass that uploads the files again", async () => {
  const req = hcRequest();
  const runnerDir = join(req.stateDir, "worker");
  mkdirSync(runnerDir, { mode: 0o700 });
  const auth = new SupervisorAuth(req.stateDir, { now: () => 1000 });
  const worker = new RunnerAuth(runnerDir);
  const code = auth.issueCode(req.label).code;
  const params = { auth: worker, code, label: req.label, hostId: "hc-host", expectedFingerprint: auth.fingerprint };
  const host = hcHost((args, stdin) => {
    if (args[0] === "machine") return { out: '{"machines":[{"name":"worker-a"}]}' };
    if (args[0] !== "exec") return undefined;
    const request = enrollOverStdio(params, /reply=([A-Za-z0-9+/=]+)/.exec(stdin ?? "")?.[1]);
    return request ? { code: INSTALL_EXIT.enrollPending, out: `DORI_INSTALL_START\nRUNNER_ENROLL_REQUEST ${request}\n` } : HC_OK;
  });
  try {
    const result = await installRunner({ run: host.run, bundle: async () => BUNDLE }, { ...req, issue: () => ({ code, fingerprint: auth.fingerprint }), enroll: (body) => auth.enroll(body) });
    expect(result).toMatchObject({ ok: true, hc: "terminal" });
    expect(host.args("exec")).toHaveLength(2);
    expect(host.calls.filter((c) => c.argv.includes("write"))).toHaveLength(6);
    expect(worker.supervisorKey()).toBe(auth.publicKey);
    expect(host.calls.flatMap((c) => c.argv).join(" ")).not.toContain(code);
  } finally { auth.close(); }
});

test("over hc, hc's own failures are unreachable, while the script's exit codes keep their meaning", async () => {
  const noMachine = '{"error":{"kind":"not_found","message":"no machine \\"worker-a\\""}}';
  const known = (args: readonly string[]) => (args[0] === "machine" ? { out: '{"machines":[{"name":"worker-a"}]}' } : undefined);
  const cases: [(args: readonly string[]) => Partial<Ran> | undefined, string, string?][] = [
    // hc exits 3 for an unknown machine, which is also the script's no-bun code: without the script's first line it is hc's.
    [(a) => known(a) ?? (a[0] === "exec" ? { code: INSTALL_EXIT.noBun, err: noMachine } : undefined), "RUNNER_INSTALL_UNREACHABLE", 'hc exec: no machine "worker-a"'],
    [(a) => known(a) ?? (a[0] === "exec" ? { code: INSTALL_EXIT.noBun, out: "DORI_INSTALL_START\n" } : undefined), "RUNNER_INSTALL_NO_BUN"],
    [(a) => known(a) ?? (a[0] === "exec" ? { code: INSTALL_EXIT.windowsShell, out: "DORI_INSTALL_START\n" } : undefined), "RUNNER_INSTALL_UNSUPPORTED"],
    [(a) => (a[0] === "machine" ? (a[1] === "ls" ? { out: '{"machines":[]}' } : { code: 5, err: '{"error":{"message":"ssh: connect refused"}}' }) : undefined), "RUNNER_INSTALL_UNREACHABLE", "hc machine add: ssh: connect refused"],
    [(a) => (a[0] === "machine" ? { code: 5, err: "core down" } : undefined), "RUNNER_INSTALL_UNREACHABLE"],
    [(a) => known(a) ?? (a[0] === "file" ? { code: 1, err: "disk full" } : undefined), "RUNNER_INSTALL_FAILED"],
    [(a) => known(a) ?? (a[0] === "exec" ? { out: "DORI_INSTALL_START\n" } : undefined), "RUNNER_INSTALL_FAILED", "the install pass did not report its bun"],
    [(a) => known(a) ?? (a[0] === "exec" ? { out: "DORI_INSTALL_START\nDORI_BUN /opt/bun/bun\n" } : undefined), "RUNNER_INSTALL_FAILED", "the install pass did not report its runner directory"],
    [(a) => known(a) ?? (a[0] === "exec" ? HC_OK : a[0] === "run" ? { code: 1, err: '{"error":{"message":"a live terminal is already named \\"dori-runner\\""}}' } : undefined), "RUNNER_INSTALL_FAILED", 'hc run: a live terminal is already named "dori-runner"'],
  ];
  for (const [answer, code, detail] of cases) {
    const host = hcHost(answer);
    const req = hcRequest();
    const result = await installRunner({ run: host.run, bundle: async () => BUNDLE }, req);
    expect(result.ok ? "ok" : result.code).toBe(code);
    if (detail !== undefined && !result.ok) expect(result.detail).toBe(detail);
    expect(readRunnerEndpoints(req.stateDir)).toEqual({});
    expect(readHcMachines(req.stateDir)).toEqual({});
    expect(host.calls.some((c) => c.argv[0] === "ssh")).toBe(false);
  }
});

test("run by sh in its hc mode, the script moves the uploaded files into place, removes an earlier runner unit, enrolls, and starts nothing", async () => {
  const host = fakeHost();
  const bin = join(host.home, ".toodo/runner/bin");
  writeFileSync(join(host.home, ".toodo-runner-bundle.tmp"), BUNDLE, { mode: 0o644 });
  writeFileSync(join(host.home, ".toodo-runner-lane-sandbox.linux.tmp"), "linux-wrapper\n", { mode: 0o644 });
  writeFileSync(join(host.home, ".toodo-runner-lane-sandbox.macos.tmp"), "macos-wrapper\n", { mode: 0o644 });
  const unitFile = join(host.home, ".config/systemd/user/dori-runner.service");
  mkdirSync(join(host.home, ".config/systemd/user"), { recursive: true });
  writeFileSync(unitFile, "old unit\n");
  const script = installScript("", "", "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT }, "", AGENT, { unit: "", plist: "" }, "", "", "hc");
  const r = await runScript(host, script);
  expect(r).toEqual({ code: 0, err: "", out: `DORI_INSTALL_START\nRUNNER_UNIT_REMOVED dori-runner.service\nDORI_BUN ${join(host.bin, "bun")}\nDORI_RUNNER ${join(host.home, ".toodo/runner")}\n` });
  expect(readFileSync(join(bin, "dori.js"), "utf8")).toBe(BUNDLE);
  expect(statSync(join(bin, "dori.js")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(bin, "lane-sandbox"), "utf8")).toBe("linux-wrapper\n");
  expect(statSync(join(bin, "lane-sandbox")).mode & 0o777).toBe(0o700);
  expect(existsSync(join(host.home, ".toodo-runner-lane-sandbox.macos.tmp"))).toBe(false);
  expect(existsSync(join(host.home, ".toodo-runner-bundle.tmp"))).toBe(false);
  expect(existsSync(unitFile)).toBe(false);
  expect(readFileSync(join(host.home, "enroll-stdin"), "utf8")).toBe(`code=${CODE}\nfingerprint=${FINGERPRINT}\n`);
  const log = readFileSync(host.log, "utf8");
  expect(log).toContain("systemctl --user disable --now dori-runner.service");
  expect(log).not.toMatch(/systemctl --user (enable|start|restart)|loginctl/);
  expect(log).not.toContain(CODE);
  checkRunnerDir(join(host.home, ".toodo/runner"));
  // The files a pass moves must be uploaded again before the next one.
  expect((await runScript(host, script)).code).toBe(1);
});

test("the hc templates are checked against the heredoc delimiter too", () => {
  expect(() => installScript(BUNDLE, UNIT, "worker-a", "h:1", { code: CODE, fingerprint: FINGERPRINT }, "plist", [], { unit: "a\nDORI_RUNNER_EOF\n", plist: "p" })).toThrow("heredoc delimiter");
});
