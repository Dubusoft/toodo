import { expect, test } from "bun:test";

import { oracleCheck } from "../src/autopilot-oracle.ts";

const check = (description: string, refs: string[] = [], title = "Update the report") =>
  oracleCheck({ title, description, refs, criteria: [{ id: 11, text: "tests pass", kind: "manual" }] });

const slot = (implementation: string, inputs: string, comparison: string) =>
  `Regenerate the report.\n\n## 기준 구현\n- 구현: ${implementation}\n- 입력: ${inputs}\n- 대조: ${comparison}\n\n## Background\nwhy`;

test("a complete slot applies with nothing missing", () => {
  expect(check(slot("src/report/build.ts#buildReport", "data/input.csv", "diff the generated CSV against the old one")))
    .toEqual({ applies: true, reason: "description has an oracle section", missing: [] });
});

test("an empty or placeholder value leaves that field missing; a value may continue on indented lines", () => {
  expect(check(slot("<path#function>", "data/input.csv", "TBD")).missing).toEqual(["implementation", "comparison"]);
  expect(check(slot("src/report/build.ts#buildReport", "-", "row counts match\n  and every value matches")).missing).toEqual(["inputs"]);
});

test("regenerate or production-data wording without a slot applies with all three fields missing", () => {
  expect(check("Regenerate the monthly report.")).toEqual({
    applies: true, reason: 'judged from the task: "Regenerate"', missing: ["implementation", "inputs", "comparison"],
  });
  expect(check("운영 데이터로 지표를 다시 계산한다.").missing).toHaveLength(3);
});

test("a bare 재현 (bug reproduction steps) does not apply", () => {
  expect(check("재현 절차: 설정 화면을 열고 저장을 누른다.", [], "저장 버튼 오류 수정"))
    .toEqual({ applies: false, reason: "no regenerate/production-data signal", missing: [] });
});

test("an oracle:none ref turns it off and oracle:required turns it on, whatever the wording", () => {
  expect(check("Regenerate the monthly report.", ["oracle:none"])).toEqual({ applies: false, reason: "oracle:none ref", missing: [] });
  expect(check("Fix a typo.", ["oracle:required"]))
    .toEqual({ applies: true, reason: "oracle:required ref", missing: ["implementation", "inputs", "comparison"] });
});

test("an English heading and labels are accepted, at any level from ## to ####, ending at the next heading of its level", () => {
  const description = "### Oracle\n- Implementation: src/report/build.ts#buildReport\n- Inputs： data/input.csv\n#### Notes\n- compare: byte-for-byte diff\n### Next\n- compare: ignored";
  expect(check(description)).toEqual({ applies: true, reason: "description has an oracle section", missing: [] });
  expect(check("### Oracle\n- implementation: a\n- input: b\n### Next\n- comparison: c").missing).toEqual(["comparison"]);
});
