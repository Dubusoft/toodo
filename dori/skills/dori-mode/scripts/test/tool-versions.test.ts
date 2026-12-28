import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Ran, Runner } from "../src/run.ts";
import { gitTools } from "../src/tool-versions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ok = (out: string): Ran => ({ code: 0, out, err: "" });
const failed: Ran = { code: 1, out: "", err: "boom" };

const GH_USER = "gh api --hostname github.com user --jq .login";
const CREDENTIAL = "git credential fill";
const git = { "git --version": ok("git version 2.47.1\n"), [CREDENTIAL]: ok("username=ana\npassword=x\n") };
const gh = { "gh --version": ok("gh version 2.63.0 (2024-11-27)\nhttps://github.com/cli/cli/releases/tag/v2.63.0\n"), [GH_USER]: ok("ana\n") };

/**
 * gitTools over a runner answering each command by its argv joined with spaces (git's without its `-c` settings); a
 * command it has no answer for is not installed (throws). `ran` holds the commands in order.
 */
const read = async (answers: Readonly<Record<string, Ran>>, gitDir?: string) => {
  const root = mkdtempSync(join(tmpdir(), "tool-versions-"));
  dirs.push(root);
  const ran: string[] = [];
  const run: Runner = async (argv) => {
    const key = argv.includes("credential") ? CREDENTIAL : argv.join(" ");
    ran.push(key);
    const answer = answers[key];
    if (!answer) throw new Error(`spawn ${key} ENOENT`);
    return answer;
  };
  return { tools: await gitTools(run, gitDir ?? join(root, "git")), ran };
};

test("reads git's and gh's versions and both GitHub sign-ins", async () => {
  expect((await read({ ...git, ...gh })).tools).toEqual({ git: "2.47.1", gh: "2.63.0", ghAuth: true, pushAuth: true });
});

test("takes the version of Apple's git without its suffix", async () => {
  expect((await read({ ...git, "git --version": ok("git version 2.39.5 (Apple Git-154)\n") })).tools).toMatchObject({ git: "2.39.5" });
});

test("a missing or failing git is null, and its sign-in is not asked for", async () => {
  for (const answers of [gh, { ...gh, "git --version": failed }]) {
    const { tools, ran } = await read(answers);
    expect(tools).toEqual({ git: null, gh: "2.63.0", ghAuth: true, pushAuth: null });
    expect(ran).not.toContain(CREDENTIAL);
  }
});

test("a missing gh is null, and its sign-in is not asked for", async () => {
  const { tools, ran } = await read(git);
  expect(tools).toEqual({ git: "2.47.1", gh: null, ghAuth: null, pushAuth: true });
  expect(ran).not.toContain(GH_USER);
});

test("a refused sign-in is false, and one GitHub could not be asked about is null", async () => {
  const signedOut = await read({ ...git, ...gh, [GH_USER]: { code: 4, out: "", err: "run gh auth login" }, [CREDENTIAL]: failed });
  expect(signedOut.tools).toMatchObject({ ghAuth: false, pushAuth: false });
  const offline = await read({ ...git, ...gh, [GH_USER]: { code: 1, out: "", err: "error connecting to api.github.com" } });
  expect(offline.tools).toMatchObject({ gh: "2.63.0", ghAuth: null });
});

test("without a usable runner directory git's sign-in is unknown", async () => {
  expect((await read({ ...git, ...gh }, join(tmpdir(), "tool-versions-none", "missing", "git"))).tools).toMatchObject({ git: "2.47.1", pushAuth: null });
});
