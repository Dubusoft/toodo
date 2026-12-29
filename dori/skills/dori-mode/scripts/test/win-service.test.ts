import { afterEach, expect, test } from "bun:test";
import { clearShellModes, machineKind } from "../src/remote-guard.ts";
import { livenessIo } from "../src/runner/liveness.ts";
import { RUNNER_DIR_PS1, RUNNER_DIR_SH } from "../../../../../server/src/home/root.ts";
import { WIN_RUNNER_FUNCTIONS, remoteRunnerCli, remoteRunnerService } from "../src/runner/service.ts";
import { RUNNER_PATHS } from "../src/runner/fs-safety.ts";
import { windowsInstallScript, windowsTemplates } from "../src/runner/install.ts";
import { windowsRemoveScript } from "../src/runner/remove.ts";
import type { Ran, Runner } from "../src/run.ts";

afterEach(() => { clearShellModes(); });

const decodePs = (command: string): string => {
  const m = /^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand (\S+)$/.exec(command);
  if (!m?.[1]) throw new Error(`not an encoded command: ${command}`);
  return Buffer.from(m[1], "base64").toString("utf16le");
};

test("the POSIX forms are unchanged and stay the default", () => {
  expect(remoteRunnerCli("runner probe --json", "posix")).toBe(remoteRunnerCli("runner probe --json"));
  expect(remoteRunnerCli("runner probe --json")).toBe(
    `${RUNNER_DIR_SH}; if [ -x "$R/bin/dori" ]; then "$R/bin/dori" runner probe --json; else PATH="$HOME/.bun/bin:$PATH" bun "$R/bin/dori.js" runner probe --json; fi`,
  );
  for (const action of ["restart", "stop"] as const) expect(remoteRunnerService(action, "posix")).toBe(remoteRunnerService(action));
  expect(remoteRunnerService("restart")).toContain("systemctl --user restart dori-runner.service");
});

test("the Windows CLI runs the dori.ps1 shim and passes its exit status on", () => {
  expect(decodePs(remoteRunnerCli("runner export-outbox", "windows"))).toBe(`${RUNNER_DIR_PS1}; & (Join-Path $R 'bin\\dori.ps1') runner export-outbox; exit $LASTEXITCODE`);
});

test("Windows restart stops the runner, then starts its task", () => {
  const s = decodePs(remoteRunnerService("restart", "windows"));
  expect(s).toContain([RUNNER_DIR_PS1, WIN_RUNNER_FUNCTIONS, "try {", "Stop-DoriRunner", "Invoke-DoriTask '/Run'", "} catch {"].join("\n"));
  expect(s).toContain("$ErrorActionPreference = 'Stop'");
  expect(s).toContain("catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }");
  expect(s).not.toContain("/DISABLE");
});

test("Windows stop disables the task and stops the runner, without starting it", () => {
  const s = decodePs(remoteRunnerService("stop", "windows"));
  expect(s).toContain(["try {", "Invoke-DoriTask '/Change', '/DISABLE'", "Stop-DoriRunner", "} catch {"].join("\n"));
  expect(s).not.toContain("'/Run'");
});

test("no Windows script asks CIM, which refuses a standard user signed in over ssh", () => {
  const scripts = [decodePs(remoteRunnerService("restart", "windows")), decodePs(remoteRunnerService("stop", "windows")), windowsRemoveScript(), windowsTemplates().uninstall,
    windowsInstallScript("bundle", "win-a", "100.101.1.2:7411", { code: "c", fingerprint: "f" })];
  for (const s of scripts) {
    expect(s).toContain(WIN_RUNNER_FUNCTIONS);
    expect(s).not.toMatch(/ScheduledTask|CimInstance/);
  }
});

test("the runner stops by its records in order: the wrapper, its shell, then the runner its health file names", () => {
  const stops = [...WIN_RUNNER_FUNCTIONS.matchAll(/^ {2}Stop-DoriProcess '([^']+)' '([^']+)'$/gm)].map((m) => [m[1], m[2]]);
  expect(stops).toEqual([["runner-task-wrapper.pid", "powershell"], ["runner-task.pid", "cmd"], [RUNNER_PATHS.health, "bun"]]);
});

test("liveness probes and restarts a worker in the form of its kind", async () => {
  const argv: string[][] = [];
  const run: Runner = async (a) => { argv.push([...a]); return { code: 0, out: '{"verdict":"healthy"}', err: "" } as Ran; };
  const machines = async () => [{ label: "win-a", target: "u@win" }, { label: "lin-a", target: "u@lin" }];
  const kinds = new Map([["u@win", "windows"], ["u@lin", "posix"]] as const);
  const io = livenessIo(run, "local", machines, undefined, async (m) => ({ ok: true, kind: kinds.get(m.target as "u@win") ?? "posix" }));
  expect(await io.probe("win-a")).toEqual({ kind: "alive" });
  expect(await io.restart("win-a")).toEqual({ ok: true, detail: "service restart" });
  expect(await io.probe("lin-a")).toEqual({ kind: "alive" });
  expect(await io.restart("lin-a")).toEqual({ ok: true, detail: "service restart" });
  expect(argv.map((a) => a.at(-1))).toEqual([
    remoteRunnerCli("runner probe --json", "windows"), remoteRunnerService("restart", "windows"),
    remoteRunnerCli("runner probe --json"), remoteRunnerService("restart"),
  ]);
  // A kind that cannot be found is unreachable for the probe and a failed restart.
  const lost = livenessIo(run, "local", machines, undefined, async () => ({ ok: false, unsupported: false, detail: "unreachable: timeout" }));
  expect(await lost.probe("win-a")).toEqual({ kind: "unreachable", detail: "unreachable: timeout" });
  expect(await lost.restart("win-a")).toEqual({ ok: false, detail: "unreachable: timeout" });
  expect(argv).toHaveLength(4);
});

test("machineKind maps a POSIX shell with a Windows uname to windows and caches the answer", async () => {
  const commands: string[] = [];
  const answer = (c: string): Partial<Ran> => (c.includes("DORI_POSIX") ? { out: "DORI_POSIX_42\n" } : c === "uname -s" ? { out: "MSYS_NT-10.0-22631\n" } : {});
  const run: Runner = async (a) => { const c = a.at(-1) ?? ""; commands.push(c); return { code: 0, out: "", err: "", ...answer(c) } as Ran; };
  const m = { label: "w", target: "u@w" };
  expect(await machineKind(run, m)).toEqual({ ok: true, kind: "windows" });
  expect(await machineKind(run, m)).toEqual({ ok: true, kind: "windows" });
  expect(commands).toHaveLength(2);
});
