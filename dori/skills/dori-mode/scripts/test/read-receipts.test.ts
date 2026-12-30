import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EVENT_LOG, take, takeOutput, takesDir, writeCursorFile } from "../src/inbox.ts";
import { confirm, ConfirmError, requireSkillRead, SKILL_READ_FILE, skillGate, skillToken } from "../src/read-receipts.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const NOW = 1_800_000_000_000;
const fixture = (skillText: string): { state: string; skill: string } => {
  const dir = mkdtempSync(join(tmpdir(), "dori-read-receipts-"));
  dirs.push(dir);
  const skill = join(dir, "SKILL.md");
  writeFileSync(skill, skillText);
  return { state: dir, skill };
};
const skillEnding = (token: string): string => `# Dori\n\nbody, with \`dori confirm skill-00000000\` quoted mid-file\n\nLast: run \`dori confirm ${token}\` now.\n\n`;
const refused = (run: () => unknown): string => {
  try { run(); } catch (e) { if (e instanceof ConfirmError) return e.message; throw e; }
  throw new Error("not refused");
};

test("the skill token is read from the last non-empty line only", () => {
  expect(skillToken(fixture(skillEnding("skill-1a2b3c4d")).skill)).toBe("skill-1a2b3c4d");
  expect(skillToken(fixture("run `dori confirm skill-1a2b3c4d`\nthen the end\n").skill)).toBeUndefined();
  expect(skillToken(join(tmpdir(), "no-such-skill.md"))).toBeUndefined();
});

test("send and launch are refused (exit 3) until the session confirms the skill's token, then pass", () => {
  const f = fixture(skillEnding("skill-1a2b3c4d"));
  const before = process.env.PI_SESSION_ID;
  process.env.PI_SESSION_ID = "sess-1";
  const exits: [string, number | undefined][] = [];
  const die = (message: string, code?: number): never => { exits.push([message, code]); throw new Error("died"); };
  try {
    expect(() => { requireSkillRead(f.state, die, f.skill); }).toThrow("died");
    expect(exits[0]?.[1]).toBe(3);
    expect(exits[0]?.[0]).toStartWith("SKILL_UNREAD ");
    expect(exits[0]?.[0]).toContain(`read ${f.skill} in full with the Read tool`);
    expect(exits[0]?.[0]).toContain("read on with offset until you reach it");
    expect(confirm(f.state, "skill-1a2b3c4d", { session: "sess-1", now: NOW, skill: f.skill })).toBe("CONFIRMED skill skill-1a2b3c4d");
    requireSkillRead(f.state, die, f.skill);
    expect(exits).toHaveLength(1);
    // Another session has not read it.
    expect(skillGate(f.state, "sess-2", f.skill).refusal).toStartWith("SKILL_UNREAD ");
    expect(readdirSync(f.state)).toContain(SKILL_READ_FILE);
  } finally {
    if (before === undefined) delete process.env.PI_SESSION_ID; else process.env.PI_SESSION_ID = before;
  }
});

test("a wrong skill token, or one quoted mid-file, is refused with the next step and records nothing", () => {
  const f = fixture(skillEnding("skill-1a2b3c4d"));
  for (const token of ["skill-deadbeef", "skill-00000000"]) {
    const message = refused(() => confirm(f.state, token, { session: "sess-1", now: NOW, skill: f.skill }));
    expect(message).toStartWith(`CONFIRM_SKILL_WRONG ${token} `);
    expect(message).toContain(`read ${f.skill} in full with the Read tool`);
  }
  expect(refused(() => confirm(f.state, "bogus", { now: NOW, skill: f.skill }))).toStartWith("CONFIRM_UNKNOWN ");
  expect(skillGate(f.state, "sess-1", f.skill).refusal).toStartWith("SKILL_UNREAD ");
});

test("a changed token in the skill closes the gate again until the new one is confirmed", () => {
  const f = fixture(skillEnding("skill-1a2b3c4d"));
  confirm(f.state, "skill-1a2b3c4d", { session: "sess-1", now: NOW, skill: f.skill });
  expect(skillGate(f.state, "sess-1", f.skill)).toEqual({});
  writeFileSync(f.skill, skillEnding("skill-99887766"));
  expect(skillGate(f.state, "sess-1", f.skill).refusal).toStartWith("SKILL_UNREAD ");
  confirm(f.state, "skill-99887766", { session: "sess-1", now: NOW + 1, skill: f.skill });
  expect(skillGate(f.state, "sess-1", f.skill)).toEqual({});
});

test("no session means no gate, and a skill without a token line leaves the gate open with a warning", () => {
  const f = fixture(skillEnding("skill-1a2b3c4d"));
  expect(skillGate(f.state, undefined, f.skill)).toEqual({});
  const bare = fixture("# Dori\n\nno token here\n");
  const gate = skillGate(bare.state, "sess-1", bare.skill);
  expect(gate.refusal).toBeUndefined();
  expect(gate.warning).toStartWith(`SKILL_TOKEN_MISSING ${bare.skill}`);
});

test("a take not confirmed is printed again; confirming publishes its receipt and the next take moves on", () => {
  const f = fixture(skillEnding("skill-1a2b3c4d"));
  writeCursorFile(f.state, 0);
  appendFileSync(join(f.state, EVENT_LOG), `${JSON.stringify({ id: "a", line: "WAIT_DONE one" })}\n`);
  const first = take(f.state, { maxBytes: 16_384, now: NOW, session: "sess-1" });
  const lines = takeOutput(first);
  expect(lines).toEqual(["a\tWAIT_DONE one", `INBOX_END ${first.token}`]);
  expect(first.token).toMatch(/^take-[0-9a-f]{8}$/);
  expect(existsSync(takesDir(f.state))).toBe(false);
  // Cut off before it was confirmed: the same event again, under a new token.
  const again = take(f.state, { maxBytes: 16_384, now: NOW, session: "sess-1" });
  expect(takeOutput(again).slice(0, -1)).toEqual(["a\tWAIT_DONE one"]);
  expect(again.token).not.toBe(first.token);
  expect(confirm(f.state, again.token ?? "", { now: NOW })).toBe(`CONFIRMED take ${again.token}`);
  expect(readdirSync(takesDir(f.state))).toHaveLength(1);
  expect(takeOutput(take(f.state, { maxBytes: 16_384, now: NOW }))).toEqual(["INBOX_EMPTY"]);
  const used = refused(() => confirm(f.state, again.token ?? "", { now: NOW }));
  expect(used).toStartWith(`CONFIRM_TAKE_UNKNOWN ${again.token}: `);
  expect(used).toContain("run dori inbox take again");
});

test("a take that leaves lines carries its token on INBOX_MORE, and a peek carries none", () => {
  const f = fixture(skillEnding("skill-1a2b3c4d"));
  writeCursorFile(f.state, 0);
  const line = (id: string): string => `${JSON.stringify({ id, line: "x".repeat(40) })}\n`;
  appendFileSync(join(f.state, EVENT_LOG), line("a") + line("b"));
  const size = Buffer.byteLength(line("a"));
  expect(takeOutput(take(f.state, { maxBytes: 5, now: NOW, peek: true }))).toEqual([`a\t${"x".repeat(40)}`, `INBOX_MORE 1 ${size}`]);
  const first = take(f.state, { maxBytes: 5, now: NOW });
  expect(takeOutput(first).at(-1)).toBe(`INBOX_MORE 1 ${size} ${first.token}`);
});
