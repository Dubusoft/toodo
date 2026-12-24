import { expect, test } from "bun:test";
import { join } from "node:path";
import { doriCommandFlags, staleDoriFlags } from "../src/cli-flags.ts";
import { withState } from "./fakes.ts";

const cli = async (home: string, args: string[]) => {
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, DORI_CONFIG: join(home, "missing.json"), DORI_STATE_DIR: join(home, "state") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
};

const inState = async (fn: (dir: string) => Promise<void>) => {
  const state = withState();
  try { await fn(state.dir); } finally { state.done(); }
};

for (const loop of [["--loop", "abc"], ["--loop", "-1"], ["--loop"]]) {
  test(`dori freshness ${loop.join(" ")} is a usage error instead of a loop`, () => inState(async (dir) => {
    const r = await cli(dir, ["freshness", ...loop]);
    expect(r.code).toBe(2);
    expect(r.err).toStartWith("usage: dori freshness [--loop MIN]");
  }));
}

test("an unknown flag is refused before the command runs, a known one is not", () => inState(async (dir) => {
  const typo = await cli(dir, ["close", "nolane", "--forse"]);
  expect(typo.code).toBe(2);
  expect(typo.err).toContain("unknown option --forse");
  const known = await cli(dir, ["close", "nolane", "--cancelled", "--reason", "x", "--force"]);
  expect(known.code).toBe(1);
  expect(known.err).toContain('no registered lane "nolane"');
}));

test("staleDoriFlags finds removed flags in a dori mention and leaves prose, other tools and unchecked commands alone", () => {
  const known = doriCommandFlags();
  const text = [
    "- Post it with dori reported <key> --final --thread <id>(the close button). Then check the thread.",
    "run dori reported <key> --append TEXT --no-redirect",
    "- `dori reported` no longer has --final/--thread",
    "dori reported <key> --append TEXT --owner none --next none; gh pr create --fill",
    "post a result (or dori reported <key>), or answer with --handles <id>",
    "dori decision <id> --whatever && dori nosuch --x",
  ].join("\n");
  expect(staleDoriFlags(text, known)).toEqual([
    { line: 1, command: "reported", flags: ["final", "thread"] },
    { line: 2, command: "reported", flags: ["no-redirect"] },
  ]);
  expect(known.get("claim-done")?.has("evidence")).toBe(true);
  expect(known.get("close")?.has("help")).toBe(true);
});

test("every dori command hint in the source names only flags the CLI takes", async () => {
  const known = doriCommandFlags();
  const src = join(import.meta.dir, "../src");
  const found: string[] = [];
  for (const file of [...new Bun.Glob("**/*.ts").scanSync(src)].filter((f) => !f.endsWith(".test.ts")).sort()) {
    for (const s of staleDoriFlags(await Bun.file(join(src, file)).text(), known)) found.push(`src/${file}:${s.line} dori ${s.command} --${s.flags.join(" --")}`);
  }
  expect(found).toEqual([]);
});

test("a command with its own flag parser keeps its flags", () => inState(async (dir) => {
  const r = await cli(dir, ["handled", "toodo", "2", "--reply", "x"]);
  expect(r.err).not.toContain("unknown option");
  expect(r.err).toContain("usage: dori handled REF ID (--reply ID | --task ID)");
}));
