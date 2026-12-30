import { afterEach, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeRunnerConfig } from "../src/runner/normalize-config.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const text = (path: string) => readFileSync(path, "utf8");
const put = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
};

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
