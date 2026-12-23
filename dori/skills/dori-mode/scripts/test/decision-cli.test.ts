import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { type OwnerDecision, readDecisions, updateDecisions } from "../src/decision-store.ts";
import { isoInstant } from "../src/display-time.ts";

// Each case spawns `bun src/cli.ts`; process startup under a loaded full run outgrows bun's default 5 s.
setDefaultTimeout(30_000);

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "decision-cli-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cli = async (args: string[], env: Record<string, string> = {}, stdin = "") => {
  const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: process.env.TMPDIR ?? dir, DORI_CONFIG: join(dir, "no-config.json"), DORI_STATE_DIR: dir, ...env },
    stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

/** Stores `decisions` in the state dir the CLI reads. */
const seed = (nextSeq: number, decisions: OwnerDecision[]) => updateDecisions(dir, () => ({ file: { nextSeq, decisions }, result: undefined }));

const decision = (id: string, state: string, openedAt: number, extra: Record<string, unknown> = {}) => ({
  id, state, question: `question ${id}`, options: ["a", "b"], recommend: 1, reason: "r", waiting: "w", blocking: true,
  source: "lead", channel: "900", thread: `90${id.slice(1)}`, openedAt, ...extra,
}) as OwnerDecision;

test("decision list: DECISION_NONE with no decisions; open ones oldest first; --all adds recently closed; --json", async () => {
  const none = await cli(["decision", "list"]);
  expect(none).toMatchObject({ code: 0, out: "DECISION_NONE\n" });
  const now = Date.now();
  seed(4, [
    decision("d2", "answered", now - 60_000), decision("d1", "open", now - 120_000, { lane: "ap-7-1", task: 7 }),
    decision("d3", "closed", now - 180_000, { closedAt: now - 1_000 }),
  ]);
  const open = await cli(["decision", "list"]);
  expect(open.code).toBe(0);
  expect(open.out.trim().split("\n").map((line) => line.split(" ")[0])).toEqual(["d1", "d2"]);
  expect(open.out).toContain("d1 open blocking task=#7 lane=ap-7-1");
  const all = await cli(["decision", "list", "--all"]);
  expect(all.out.trim().split("\n").map((line) => line.split(" ")[0])).toEqual(["d3", "d1", "d2"]);
  const json = await cli(["decision", "list", "--json"]);
  expect((JSON.parse(json.out) as { id: string }[]).map((d) => d.id)).toEqual(["d1", "d2"]);
});

test("decision list shows a direct answer's newest revision and where its delivery stands", async () => {
  const now = Date.now();
  const target = { lane: "ap-7-1", runner: "local", generation: 0 };
  const revision = (rev: number, choice: number | undefined, state: string) => ({
    rev, channel: "901", message: "7", edit: rev - 1, hash: "h", ...(choice !== undefined ? { choice } : {}), target, at: now,
    delivery: { id: `decision-d1-r${rev}`, state, updatedAt: now },
  });
  seed(3, [
    decision("d1", "open", now - 60_000, { source: "lane", lane: "ap-7-1", target, revisions: [revision(1, 1, "superseded"), revision(2, 2, "queued")] }),
    decision("d2", "open", now - 30_000, { source: "lane", lane: "ap-7-1", target, revisions: [revision(1, undefined, "cancelled")] }),
  ]);
  const r = await cli(["decision", "list"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("d1 open blocking lane=ap-7-1 answer=r2:2 delivery=queued age=");
  expect(r.out).toContain("d2 open blocking lane=ap-7-1 answer=r1:withdrawn delivery=cancelled age=");
});

const OPEN_REFUSED = "DECISION_REFUSED the lead no longer opens owner questions or forms: ask the owner in a plain chat message with dori send";

test("decision open is refused in every form: choice, --nonblocking, --follow-up and --request (exit 2, nothing stored)", async () => {
  const choice = ["--question", "q", "--option", "a", "--option", "b", "--recommend", "1", "--reason", "r", "--waiting", "w", "--kind", "cost"];
  for (const args of [
    choice, [...choice, "--nonblocking"], [...choice, "--nonblocking", "--follow-up"],
    ["--request", "--question", "the login code", "--reason", "r", "--waiting", "w", "--kind", "2fa"], [],
  ]) {
    const r = await cli(["decision", "open", ...args]);
    expect(r.code).toBe(2);
    expect(r.err).toStartWith(OPEN_REFUSED);
    expect(r.err).toContain("record the open question");
  }
  expect(readDecisions(dir).decisions).toEqual([]);
});

test("decision interview without --answer is refused, and --answer still needs its document", async () => {
  const doc = join(dir, "plan.md");
  const opened = await cli(["decision", "interview", "--doc", doc, "--task", "7"]);
  expect(opened.code).toBe(2);
  expect(opened.err).toStartWith("INTERVIEW_REFUSED opening an interview was removed: the lead no longer opens owner questions or forms: ask the owner in a plain chat message with dori send");
  const answered = await cli(["decision", "interview", "--doc", doc, "--task", "7", "--answer", "d1=@x"]);
  expect(answered.code).toBe(2);
  expect(answered.err).toStartWith("INTERVIEW_REFUSED cannot read " + doc);
});

test("decision close: unknown, already closed and out-of-range choice exit 2 before posting anything", async () => {
  seed(3, [
    decision("d1", "open", Date.now()), decision("d2", "closed", Date.now(), { closedAt: Date.now() }),
  ]);
  expect(await cli(["decision", "close", "d9", "--text", "x"])).toMatchObject({ code: 2, err: "DECISION_UNKNOWN d9\n" });
  expect(await cli(["decision", "close", "d2", "--text", "x"])).toMatchObject({ code: 2, err: "DECISION_ALREADY_CLOSED d2\n" });
  expect((await cli(["decision", "close", "d1", "--text", "x", "--choice", "3"])).err).toStartWith("DECISION_BAD_CHOICE d1");
  expect((await cli(["decision", "close", "d1"])).code).toBe(2);
});

test("decision close --text - reads the close text from stdin verbatim: backticks, quotes, $ and line breaks", async () => {
  seed(2, [decision("d1", "open", Date.now())]);
  const text = "use `ls` and 'single' \"double\" $HOME $(id)\nsecond line";
  expect(await cli(["decision", "close", "d1", "--text", "-"], {}, `${text}\n`)).toMatchObject({ code: 0, out: "DECISION_CLOSED d1\n" });
  expect(readDecisions(dir).decisions[0]?.closeText).toBe(text);
});

test("decision close refuses --text - with --owner-text - (one stdin) and an empty stdin text, exit 2", async () => {
  seed(2, [decision("d1", "open", Date.now())]);
  const both = await cli(["decision", "close", "d1", "--text", "-", "--owner-text", "-"], {}, "x");
  expect(both.code).toBe(2);
  expect(both.err).toStartWith("--text - and --owner-text - cannot both read stdin; pass one of them inline");
  const empty = await cli(["decision", "close", "d1", "--text", "-"], {}, "  \n");
  expect(empty.code).toBe(2);
  expect(empty.err).toContain("usage: dori decision close");
  expect(readDecisions(dir).decisions[0]?.state).toBe("open");
});

test("a lane (DORI_LANE_KEY) is refused decision with DORI_CLI_LANE_ONLY (exit 2)", async () => {
  const r = await cli(["decision", "list"], { DORI_LANE_KEY: "ap-7-1" });
  expect(r.code).toBe(2);
  expect(r.err).toStartWith("DORI_CLI_LANE_ONLY decision:");
});

test("--remind-at reads an ISO-8601 day or time in displayTimeZone, or one with its own offset", () => {
  expect(isoInstant("2026-12-20", "Asia/Seoul")).toBe(Date.UTC(2026, 11, 19, 15));
  expect(isoInstant("2026-12-20T10:00", "Asia/Seoul")).toBe(Date.UTC(2026, 11, 20, 1));
  expect(isoInstant("2026-12-20T10:00:30", undefined)).toBe(Date.UTC(2026, 11, 20, 10, 0, 30));
  expect(isoInstant("2026-12-20T10:00+09:00", "UTC")).toBe(Date.UTC(2026, 11, 20, 1));
  expect(isoInstant("2026-12-20T10:00Z", "Asia/Seoul")).toBe(Date.UTC(2026, 11, 20, 10));
  for (const bad of ["tomorrow", "2026-02-30", "2026-12-20 10:00", "2026-12-20+09:00", "20261220"]) expect(isoInstant(bad, "UTC")).toBeUndefined();
});

test("decision list shows a card's remind-at and its last owner reminder", async () => {
  const now = Date.now();
  seed(2, [decision("d1", "open", now - 3 * 3_600_000, { remindAt: Date.UTC(2026, 11, 20, 1), remindedAt: now - 2 * 3_600_000, reminders: 2 })]);
  const r = await cli(["decision", "list"]);
  expect(r.out).toContain("age=3h remind-at=2026-12-20T01:00:00.000Z reminded=2x last=2h thread=");
});
