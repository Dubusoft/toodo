import { expect, test } from "bun:test";

import type { Ran, Runner } from "../src/run.ts";
import { GH_ENV, ghAuth, ghExecutable } from "../src/runtime/gh.ts";

const only = (...files: string[]) => (path: string) => files.includes(path);

test("a gh command runs the gh on the PATH before any install place, and never one from a relative PATH entry", () => {
  const env = { PATH: "::bin:/usr/bin:/opt/tools", HOME: "/home/ana" };
  expect(ghExecutable("linux", env, only("/opt/tools/gh", "/usr/local/bin/gh"))).toBe("/opt/tools/gh");
  expect(ghExecutable("linux", env, only("bin/gh", "gh"))).toBe("gh");
  expect(ghExecutable("win32", { PATH: "C:\\Windows;D:\\gh" }, only("D:\\gh\\gh.exe"))).toBe("D:\\gh\\gh.exe");
});

test("with no gh on the PATH the first usual install place that has it is used, else plain gh", () => {
  const env = { PATH: "/usr/bin:/bin", HOME: "/home/ana" };
  const places = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/home/linuxbrew/.linuxbrew/bin/gh", "/snap/bin/gh", "/home/ana/.local/bin/gh"];
  places.forEach((place, i) => expect(ghExecutable("darwin", env, only(...places.slice(i)))).toBe(place));
  expect(ghExecutable("linux", env, () => false)).toBe("gh");
  expect(ghExecutable("linux", {}, only(".local/bin/gh"))).toBe("gh");

  const windows = { PATH: "C:\\Windows", ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local", USERPROFILE: "C:\\Users\\ana" };
  const installs = [
    "C:\\Program Files\\GitHub CLI\\gh.exe", "C:\\Users\\ana\\AppData\\Local\\Microsoft\\WinGet\\Links\\gh.exe", "C:\\Users\\ana\\scoop\\shims\\gh.exe",
  ];
  installs.forEach((place, i) => expect(ghExecutable("win32", windows, only(...installs.slice(i)))).toBe(place));
  expect(ghExecutable("win32", windows, () => false)).toBe("gh");
});

const answering = (ran: Partial<Ran>): Runner => async () => ({ code: 0, out: "", err: "", ...ran });

test("ghAuth asks github.com for the login and says whether a token in the environment supplies it", async () => {
  const calls: Parameters<Runner>[] = [];
  const run: Runner = async (...call) => { calls.push(call); return { code: 0, out: "ana\n", err: "" }; };
  expect(await ghAuth(run, {})).toEqual({ ok: true, login: "ana", source: "stored" });
  expect(calls).toEqual([[["gh", "api", "--hostname", "github.com", "user", "--jq", ".login"], { timeoutMs: 15_000, env: GH_ENV }]]);
  expect(await ghAuth(run, { GH_TOKEN: "x" })).toMatchObject({ source: "env" });
  expect(await ghAuth(run, { GITHUB_TOKEN: "x" })).toMatchObject({ source: "env" });
  expect(await ghAuth(run, { GH_TOKEN: "" })).toMatchObject({ source: "stored" });
});

test("ghAuth reports a gh that is not installed, whether the runner answers 127 or throws", async () => {
  const missing = { ok: false, reason: "missing", fix: "install gh from https://cli.github.com, then run gh auth login" };
  expect(await ghAuth(answering({ code: 127, err: 'Executable not found in $PATH: "gh"' }), {})).toMatchObject(missing);
  expect(await ghAuth(async () => { throw new Error("spawn gh ENOENT"); }, {})).toMatchObject(missing);
});

test("ghAuth reports a refused sign-in with the fix for where the credentials come from", async () => {
  const refusals = [
    { code: 4, err: "" }, { code: 1, err: "gh: Bad credentials (HTTP 401)" }, { code: 1, err: "To get started, please run:  gh auth login" },
  ];
  for (const ran of refusals) {
    expect(await ghAuth(answering(ran), {})).toMatchObject({ ok: false, reason: "signed-out", fix: "run gh auth login --hostname github.com" });
    const env = await ghAuth(answering(ran), { GITHUB_TOKEN: "secret-value" });
    if (env.ok) throw new Error("signed in");
    expect(env.reason).toBe("signed-out");
    expect(env.fix).toContain("GH_TOKEN/GITHUB_TOKEN");
    expect(env.fix).toContain("gh auth login --hostname github.com");
    expect(JSON.stringify(env)).not.toContain("secret-value");
  }
});

test("ghAuth reports every other failure, an empty login included, as unreachable with gh's words on one line", async () => {
  expect(await ghAuth(answering({ code: 1, err: "error connecting to api.github.com\ncheck your internet connection" }), {}))
    .toMatchObject({ ok: false, reason: "unreachable", detail: "error connecting to api.github.com check your internet connection" });
  expect(await ghAuth(answering({ code: 124, err: "timed out after 15000 ms", timedOut: true }), {})).toMatchObject({ ok: false, reason: "unreachable" });
  expect(await ghAuth(answering({}), {})).toMatchObject({ ok: false, reason: "unreachable", detail: "gh exited 0" });
});
