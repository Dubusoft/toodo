import { expect, test } from "bun:test";
import { checkLaneResult, type ResultBrief } from "../src/lane-result.ts";

const brief: ResultBrief = { version: 1, criteria: [
  { id: 17, text: "Retries stop", kind: "manual", target: null },
  { id: 18, text: "Retries resume", kind: "manual", target: null },
  { id: 19, text: "Service available", kind: "url", target: "https://example.org" },
] };
const base = { conclusion: "Retries no longer stall.", why: "The cap was missing.", limits: "None." };
const check = (fields: object) => checkLaneResult(JSON.stringify({ ...base, ...fields }), brief);

test("all missing or blank fields and uncovered manual IDs are reported together", () => {
  const { problems } = check({ conclusion: " ", why: undefined, limits: "\n", criteria: [{ id: 17, evidence: "" }] });
  expect(problems).toHaveLength(5);
  for (const field of ["conclusion", "why", "limits", "#17", "#18"]) expect(problems.join(" ")).toContain(field);
});

test("normalized duplicate evidence names both criteria, unknown and repeated IDs are actionable", () => {
  const { problems } = check({ criteria: [
    { id: 17, evidence: "Café passed" }, { id: 18, evidence: " cafe\u0301 \n PASSED " },
    { id: 99, unverified: "Offline" }, { id: 17, evidence: "OK", unverified: "Offline" },
  ] });
  expect(problems).toHaveLength(4);
  expect(problems.join(" ")).toContain("#18: evidence repeats criterion #17");
  expect(problems.join(" ")).toContain("#99: unknown id");
});

test("distinct observations from one run, links, code and decisions survive parsing", () => {
  const decisions = [{ what: "Use retry.ts", why: "See https://example.org/test", decidedBy: "owner" as const }];
  const criteria = [{ id: 17, evidence: "retry.ts @ abcdef1: `stop()` paused" },
    { id: 18, evidence: "retry.ts @ abcdef1: `start()` resumed" }];
  expect(check({ criteria, decisions })).toEqual({ problems: [], result: { ...base, decisions, criteria } });
  expect(check({ criteria: [criteria[0], { id: 18, unverified: "No device" }] }).problems).toEqual([]);
});

test("not adopted needs just a conclusion; malformed input never echoes submitted text", () => {
  expect(checkLaneResult('{"conclusion":"Already shipped."}', brief, true).problems).toEqual([]);
  for (const raw of [undefined, "{private", "[]", "{}"]) {
    const { problems } = checkLaneResult(raw, brief, true);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).not.toContain("private");
  }
});

test("secret checks cover every free text field without copying values into problems", () => {
  const secret = "Bearer sample0000";
  const { problems } = check({ conclusion: secret, why: secret, limits: secret,
    decisions: [{ what: secret, why: secret, decidedBy: "agent" }],
    criteria: [{ id: 17, evidence: secret }, { id: 18, unverified: secret }],
  });
  expect(problems).toHaveLength(7);
  for (const problem of problems) {
    expect(problem).toContain("secret");
    expect(problem).not.toContain(secret);
  }
});
