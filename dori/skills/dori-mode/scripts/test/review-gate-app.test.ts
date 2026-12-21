import { afterEach, expect, test } from "bun:test";

import type { FlowDeps } from "../src/done-flow.ts";
import type { GitHubApi, GitHubResult } from "../src/github-types.ts";
import { defaultReviewGateIo } from "../src/review-gate.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

// The review gate's GitHub reads go through FlowDeps.github (the App's REST API) and never through gh.

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const REPO = "acme/app";
const sha = (c: string): string => c.repeat(40);
const ok = <T>(value: T): GitHubResult<T> => ({ ok: true, value });
const refused = (error: string): GitHubResult<never> => ({ ok: false, error, code: 1 });

const ghCalls: string[][] = [];
const build = (api: Partial<GitHubApi>) => {
  const state = withState();
  cleanups.push(state.done);
  const base = depsFor(newWorld(), fakeClock(Date.parse("2026-11-14T12:00:00Z")), state.dir, {});
  const deps: FlowDeps = {
    ...base,
    run: async (argv) => {
      if (argv[0] === "gh") ghCalls.push([...argv]);
      return { code: 1, out: "", err: "gh must not run" };
    },
    github: api as GitHubApi,
  };
  ghCalls.length = 0;
  return defaultReviewGateIo(deps);
};

const pull = {
  number: 7, url: "u", state: "OPEN" as const, isDraft: false, title: "Add thing", body: "body", createdAt: "", headRefName: "feat", headRefOid: sha("a"),
  baseRefName: "dev", isCrossRepository: false, mergeable: "MERGEABLE" as const, mergeStateStatus: "CLEAN", mergeCommit: null,
};
const check = (conclusion: string) =>
  ({ __typename: "CheckRun", name: "ci", workflowName: "ci", status: "COMPLETED", conclusion, startedAt: "", completedAt: "" }) as const;

test("prInfo maps the pull and its check rollup", async () => {
  const asked: unknown[] = [];
  const io = build({
    pull: async (repo, n, opts) => { asked.push([repo, n, opts]); return ok({ ...pull, statusCheckRollup: [check("FAILURE")] }); },
  });
  expect(await io.prInfo(REPO, 7)).toEqual({ state: "OPEN", baseRef: "dev", headSha: sha("a"), title: "Add thing", body: "body", checks: "red" });
  expect(asked).toEqual([[REPO, 7, { checks: true }]]);
  expect(ghCalls).toEqual([]);
});

test("prInfo reads a pull without a rollup as green", async () => {
  const io = build({ pull: async () => ok(pull) });
  expect((await io.prInfo(REPO, 7)).checks).toBe("green");
});

test("branchSha, mergeBase, diff, fileAt and mergeParent use the REST methods", async () => {
  const calls: unknown[][] = [];
  const io = build({
    branchSha: async (...a) => { calls.push(["branchSha", ...a]); return ok(`${sha("b")}\n`); },
    mergeBase: async (...a) => { calls.push(["mergeBase", ...a]); return ok(sha("c")); },
    compareDiff: async (...a) => { calls.push(["compareDiff", ...a]); return ok("diff text"); },
    fileAt: async (...a) => { calls.push(["fileAt", ...a]); return ok("file text"); },
    commitParent: async (...a) => { calls.push(["commitParent", ...a]); return ok(sha("d")); },
  });
  expect(await io.branchSha(REPO, "dev")).toBe(sha("b"));
  expect(await io.mergeBase(REPO, "dev", sha("a"))).toBe(sha("c"));
  expect(await io.diff(REPO, sha("c"), sha("a"))).toBe("diff text");
  expect(await io.fileAt(REPO, sha("a"), "src/a b.ts")).toBe("file text");
  expect(await io.mergeParent(REPO, sha("e"))).toBe(sha("d"));
  expect(calls).toEqual([
    ["branchSha", REPO, "dev"], ["mergeBase", REPO, "dev", sha("a")], ["compareDiff", REPO, sha("c"), sha("a")],
    ["fileAt", REPO, sha("a"), "src/a b.ts"], ["commitParent", REPO, sha("e")],
  ]);
  expect(ghCalls).toEqual([]);
});

test("a refused read throws a github error and never falls back to gh", async () => {
  const io = build({
    pull: async () => refused("not found"), branchSha: async () => refused("no branch"), mergeBase: async () => refused("no base"),
    compareDiff: async () => refused("too big"), fileAt: async () => refused("no file"), commitParent: async () => refused("no commit"),
  });
  await expect(io.prInfo(REPO, 7)).rejects.toThrow("github pr view 7: not found");
  await expect(io.branchSha(REPO, "dev")).rejects.toThrow("github branch dev: no branch");
  await expect(io.mergeBase(REPO, "dev", "feat")).rejects.toThrow("github merge base dev...feat: no base");
  await expect(io.diff(REPO, sha("c"), sha("a"))).rejects.toThrow("too big");
  await expect(io.fileAt(REPO, sha("a"), "x.ts")).rejects.toThrow("github file x.ts: no file");
  await expect(io.mergeParent(REPO, sha("e"))).rejects.toThrow("no commit");
  expect(ghCalls).toEqual([]);
});
