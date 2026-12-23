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

test("decision open refuses bad input with DECISION_REFUSED and a usage line (exit 2)", async () => {
  const base = ["decision", "open", "--question", "q", "--recommend", "1", "--reason", "r", "--waiting", "w", "--kind", "cost", "--nonblocking"];
  const laneRemoved = "DECISION_REFUSED --lane and --relay-to were removed: a running lane asks the owner itself with omo's question tool ask_user_question";
  for (const [extra, reason] of [
    [["--option", "a"], "DECISION_REFUSED needs 2-9 --option values, got 1"],
    [["--option", "a", "--option", "b", "--task", "x"], "DECISION_REFUSED --task must be a positive integer"],
    [["--option", "a", "--option", "b", "--lane", "nope"], laneRemoved],
    [["--option", "a", "--option", "b", "--relay-to", "nope"], laneRemoved],
    [["--option", "a", "--option", "b", "--lane", "ap-7-1", "--relay-to", "ap-8-1"], laneRemoved],
    [["--option", "a", "--option", "b", "--secret", "NPM_TOKEN"], "DECISION_REFUSED --secret was removed: no form or request asks the owner for a secret"],
    [["--option", "a", "--option", "b", "--doc", " "], "DECISION_REFUSED needs --doc (the document and item, such as plan.md §9 D3)"],
    [["--option", "a", "--option", "b", "--doc", "x".repeat(201)], "DECISION_REFUSED --doc (the document and item, such as plan.md §9 D3) is longer than 200 characters"],
  ] as const) {
    const r = await cli([...base, ...extra]);
    expect(r.code).toBe(2);
    expect(r.err).toStartWith(reason);
    expect(r.err).toContain("usage: dori decision open");
  }
  // A valid decision, with or without --doc, gets past every check and stops only at the missing Toodo token.
  for (const doc of [[], ["--doc", "plan.md §9 D3"]]) {
    const noToken = await cli([...base, "--option", "a", "--option", "b", ...doc]);
    expect(noToken.code).toBe(1);
    expect(noToken.err).toContain("cannot read the token file");
  }
});

test("decision open refuses a blocking choice question: it goes through omo's question tool (exit 2)", async () => {
  const r = await cli(["decision", "open", "--question", "Which plan should we buy?", "--option", "a", "--option", "b", "--recommend", "1", "--reason", "r", "--waiting", "w", "--kind", "cost", "--no-origin"]);
  expect(r.code).toBe(2);
  expect(r.err).toStartWith("DECISION_REFUSED a blocking question was removed from dori decision open: ask the owner with omo's question tool ask_user_question (waitForAnswer true, 2-9 options, one decision per question)");
  expect(r.err).toContain("usage: dori decision open");
});

test("decision open takes only an owner-only --kind and refuses a question asking the owner to log in, retry or run QA (exit 2)", async () => {
  const base = ["decision", "open", "--option", "a", "--option", "b", "--recommend", "1", "--reason", "r", "--waiting", "w", "--no-origin", "--nonblocking"];
  for (const [extra, reason] of [
    [["--question", "Which plan should we buy?"], "DECISION_REFUSED needs --kind 2fa|cost|product|irreversible"],
    [["--question", "Which plan should we buy?", "--kind", "tech"], "DECISION_REFUSED unknown kind \"tech\": needs --kind"],
    [["--question", "Which plan should we buy?", "--kind", "secret"], "DECISION_REFUSED unknown kind \"secret\": needs --kind"],
    [["--question", "Should I retry the deploy?", "--kind", "irreversible"], "DECISION_REFUSED the question asks the owner to retry"],
    [["--question", "Will you log in to the console?", "--kind", "cost"], "DECISION_REFUSED the question asks the owner to log in"],
  ] as const) {
    const r = await cli([...base, ...extra]);
    expect(r.code).toBe(2);
    expect(r.err).toStartWith(reason);
  }
  // Every allowed kind gets past every check and stops only at the missing Toodo token, as before.
  for (const kind of ["2fa", "cost", "product", "irreversible"]) {
    const noToken = await cli([...base, "--question", "Which plan should we buy?", "--kind", kind]);
    expect(noToken.code).toBe(1);
    expect(noToken.err).toContain("cannot read the token file");
  }
  const twoFactor = await cli(["decision", "open", "--request", "--question", "the code for the console login", "--reason", "r", "--waiting", "w", "--kind", "2fa", "--no-origin"]);
  expect(twoFactor.code).toBe(1);
  expect(twoFactor.err).toContain("cannot read the token file");
});

test("decision open rejects conflicting or invalid Toodo origins", async () => {
  const base = ["decision", "open", "--question", "q", "--option", "a", "--option", "b", "--recommend", "1", "--reason", "r", "--waiting", "w", "--kind", "cost", "--nonblocking"];
  expect((await cli([...base, "--no-origin", "--thread", "toodo:thread/2"])).err).toStartWith("DECISION_REFUSED --no-origin cannot go with --thread");
  expect((await cli([...base, "--thread", "toodo:channel/1"])).err).toStartWith("DECISION_REFUSED --thread toodo:channel/1 is not a thread ref");
});

test("decision open --request refuses options, --secret, and any request naming a long-lived secret (exit 2)", async () => {
  const base = ["decision", "open", "--request", "--reason", "r", "--waiting", "w"];
  const secretRefused = "DECISION_REFUSED a long-lived secret";
  const secretRemoved = "DECISION_REFUSED --secret was removed: no form or request asks the owner for a secret";
  for (const [extra, reason] of [
    [["--question", "login code", "--option", "a"], "DECISION_REFUSED a --request takes no --option or --recommend"],
    [["--question", "the npm API token"], secretRefused],
    [["--question", "the npm API token", "--file", "~/.config/npm-token"], secretRefused],
    [["--question", "the npm API token", "--secret", "npm_token"], secretRemoved],
    [["--question", "the npm API token", "--secret", "NPM_TOKEN", "--file", "~/.config/npm-token"], secretRemoved],
    [["--question", "the signed APK", "--file", "apks/app.apk"], "DECISION_REFUSED --file must be an absolute"],
  ] as const) {
    const r = await cli([...base, ...extra]);
    expect(r.code).toBe(2);
    expect(r.err).toStartWith(reason);
    expect(r.err).not.toContain("chmod");
  }
  const notRequest = await cli(["decision", "open", "--question", "q", "--option", "a", "--option", "b", "--recommend", "1", "--reason", "r", "--waiting", "w", "--secret", "NPM_TOKEN"]);
  expect(notRequest.code).toBe(2);
  expect(notRequest.err).toStartWith(secretRemoved);
  const docRequest = await cli([...base, "--question", "login code", "--doc", "plan.md"]);
  expect(docRequest.code).toBe(2);
  expect(docRequest.err).toStartWith("DECISION_REFUSED --doc goes only with a decision (--option), not with --request");
  // An accepted request gets past every check and stops only at the missing Toodo token.
  const noToken = await cli([...base, "--question", "the signed APK", "--file", "/tmp/app.apk", "--thread", "toodo:thread/2", "--kind", "product"]);
  expect(noToken.code).toBe(1);
  expect(noToken.err).toContain("cannot read the token file");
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

test("decision open refuses a --remind-at that is not an ISO-8601 date and passes one that is", async () => {
  const base = ["decision", "open", "--question", "q", "--option", "a", "--option", "b", "--recommend", "1", "--reason", "r", "--waiting", "w", "--nonblocking", "--kind", "product"];
  const bad = await cli([...base, "--remind-at", "next week"]);
  expect(bad.code).toBe(2);
  expect(bad.err).toStartWith('DECISION_REFUSED --remind-at "next week" is not an ISO-8601 date or date and time: pass a day such as 2026-12-20');
  const good = await cli([...base, "--remind-at", "2026-12-20T10:00"]);
  expect(good.code).toBe(1);
  expect(good.err).toContain("cannot read the token file");
});

test("decision open refuses --follow-up with --request or without --nonblocking", async () => {
  const base = ["decision", "open", "--question", "q", "--reason", "r", "--waiting", "w", "--kind", "product", "--follow-up"];
  const request = await cli([...base, "--request", "--nonblocking"]);
  expect(request.code).toBe(2);
  expect(request.err).toStartWith("DECISION_REFUSED --follow-up goes only with a decision (--option), not with --request");
  const blocking = await cli([...base, "--option", "a", "--option", "b", "--recommend", "1"]);
  expect(blocking.code).toBe(2);
  expect(blocking.err).toStartWith("DECISION_REFUSED a --follow-up form is nonblocking: add --nonblocking");
});

test("decision list shows a card's remind-at and its last owner reminder", async () => {
  const now = Date.now();
  seed(2, [decision("d1", "open", now - 3 * 3_600_000, { remindAt: Date.UTC(2026, 11, 20, 1), remindedAt: now - 2 * 3_600_000, reminders: 2 })]);
  const r = await cli(["decision", "list"]);
  expect(r.out).toContain("age=3h remind-at=2026-12-20T01:00:00.000Z reminded=2x last=2h thread=");
});
