import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readPasswordHash, verifyPassword, WEB_PASSWORD_FILE } from "../../server/src/http/password.ts";
import { passwordCommand } from "./password-cli.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PASSWORD = "correct horse battery staple";

/** A data directory and a person who answers each prompt with the next of `answers`. */
const setup = (answers: readonly string[], terminal = true) => {
  const dataDir = mkdtempSync(join(tmpdir(), "toodo-password-"));
  dirs.push(dataDir);
  const prompts: string[] = [];
  const lines: string[] = [];
  const deps = {
    log: (line: string) => { lines.push(line); },
    ask: async (prompt: string) => {
      prompts.push(prompt);
      return answers[prompts.length - 1] ?? "";
    },
    terminal,
  };
  return { deps, dataDir, file: join(dataDir, WEB_PASSWORD_FILE), prompts, out: () => lines.join("\n") };
};

describe("toodo password", () => {
  test("set keeps only a hash of the password, readable by the owner alone", async () => {
    const t = setup([PASSWORD, PASSWORD]);
    expect(await passwordCommand(t.deps, t.dataDir, [])).toBe(0);
    const hash = readPasswordHash(t.file)!;
    expect(hash).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword("another password", hash)).toBe(false);
    expect(statSync(t.file).mode & 0o777).toBe(0o600);
    expect(t.prompts).toHaveLength(2);
  });

  test("set changes nothing when the password is short or typed differently", async () => {
    const short = setup(["too short"]);
    expect(await passwordCommand(short.deps, short.dataDir, ["set"])).toBe(1);
    expect(short.out()).toContain("at least 12 characters");
    expect(existsSync(short.file)).toBe(false);

    const differ = setup([PASSWORD, `${PASSWORD}!`]);
    expect(await passwordCommand(differ.deps, differ.dataDir, ["set"])).toBe(1);
    expect(differ.out()).toContain("the passwords differ");
    expect(existsSync(differ.file)).toBe(false);
  });

  test("set reads the password once without a terminal", async () => {
    const t = setup([PASSWORD], false);
    expect(await passwordCommand(t.deps, t.dataDir, ["set"])).toBe(0);
    expect(t.prompts).toHaveLength(1);
    expect(await verifyPassword(PASSWORD, readPasswordHash(t.file)!)).toBe(true);
  });

  test("status says whether a password is set, and off removes it", async () => {
    const t = setup([PASSWORD, PASSWORD]);
    expect(await passwordCommand(t.deps, t.dataDir, ["status"])).toBe(3);
    await passwordCommand(t.deps, t.dataDir, ["set"]);
    expect(await passwordCommand(t.deps, t.dataDir, ["status"])).toBe(0);
    expect(await passwordCommand(t.deps, t.dataDir, ["off"])).toBe(0);
    expect(existsSync(t.file)).toBe(false);
    expect(await passwordCommand(t.deps, t.dataDir, ["status"])).toBe(3);
    expect(await passwordCommand(t.deps, t.dataDir, ["unknown"])).toBe(2);
  });
});
