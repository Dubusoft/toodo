import { expect, test } from "bun:test";

import type { Ran, Runner } from "../src/run.ts";
import { gitTools } from "../src/tool-versions.ts";

const ok = (out: string): Ran => ({ code: 0, out, err: "" });
const failed: Ran = { code: 1, out: "", err: "boom" };

/** A runner answering each command by its argv joined with spaces; a command it has no answer for is not installed (throws). */
const fake = (answers: Readonly<Record<string, Ran>>): { readonly run: Runner; readonly ran: string[] } => {
  const ran: string[] = [];
  const run: Runner = async (argv) => {
    const key = argv.join(" ");
    ran.push(key);
    const answer = answers[key];
    if (!answer) throw new Error(`${key}: not found`);
    return answer;
  };
  return { run, ran };
};

test("reads git's and gh's versions and a signed-in gh", async () => {
  const { run } = fake({ "git --version": ok("git version 2.47.1\n"), "gh --version": ok("gh version 2.63.0 (2024-11-27)\nhttps://github.com/cli/cli/releases/tag/v2.63.0\n"), "gh auth status": ok("") });
  expect(await gitTools(run)).toEqual({ git: "2.47.1", gh: "2.63.0", ghAuth: true });
});

test("takes the version of Apple's git without its suffix", async () => {
  const { run } = fake({ "git --version": ok("git version 2.39.5 (Apple Git-154)\n") });
  expect(await gitTools(run)).toMatchObject({ git: "2.39.5" });
});

test("a missing gh is null with no sign-in state, and its auth is not asked", async () => {
  const { run, ran } = fake({ "git --version": ok("git version 2.47.1") });
  expect(await gitTools(run)).toEqual({ git: "2.47.1", gh: null, ghAuth: null });
  expect(ran).not.toContain("gh auth status");
});

test("an installed gh that is not signed in has ghAuth false", async () => {
  const { run } = fake({ "git --version": ok("git version 2.47.1"), "gh --version": ok("gh version 2.63.0 (2024-11-27)"), "gh auth status": failed });
  expect(await gitTools(run)).toEqual({ git: "2.47.1", gh: "2.63.0", ghAuth: false });
});

test("a version command that exits nonzero is null", async () => {
  const { run } = fake({ "git --version": failed, "gh --version": failed });
  expect(await gitTools(run)).toEqual({ git: null, gh: null, ghAuth: null });
});
