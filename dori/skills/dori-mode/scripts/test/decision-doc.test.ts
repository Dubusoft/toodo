import { expect, test } from "bun:test";
import { applyInterviewAnswer, interviewForm, parseDecisionDoc } from "../src/runner/decision-doc.ts";
import { parseInterviewText, serializeInterviewText } from "../src/runner/decision-text.ts";

const plan = ["## Decisions", ...["D3", "D1", "D2"].flatMap((id) => [
  `### ${id}. Question ${id}?`, "1. Keep", "2. Replace", "Recommend: 1", "Reason: Less work",
  ...(id === "D3" ? ["Impact: Changes the output", "Depends: D1, D2"] : []),
])].join("\n");

test("INTERVIEW v1 round-trips the original path and structured items in dependency order", () => {
  const form = interviewForm(parseDecisionDoc(plan), "notes/owner's  plan.md");
  if (!form || "problem" in form) throw new Error("expected an interview form");
  expect(form.form.items.map((i) => i.id)).toEqual(["D1", "D2", "D3"]);
  expect(form.form.items[2]?.details).toEqual([
    { label: "근거", text: "Less work" }, { label: "영향", text: "Changes the output" }, { label: "의존", text: "D1, D2" },
  ]);
  const transport = serializeInterviewText(form);
  expect(transport).toStartWith("INTERVIEW v1\n");
  expect(parseInterviewText(transport)).toEqual(form);
  expect(parseInterviewText(transport.replace(/^ITEMS: .+$/m, "ITEMS: e30"))).toBeUndefined();
});

test("a free-text decision is parsed as one line without losing its internal spacing", () => {
  const applied = applyInterviewAnswer(plan, { decision: "d12", date: "2026-12-15", form: [
    { item: "D1", choice: 1 }, { item: "D2", choice: 2 }, { item: "D3", text: "Keep  this\r\nfor now." },
  ] });
  if ("problem" in applied) throw new Error(applied.problem);
  expect(applied.text).toContain("결정: 직접 입력 (d12, 2026-12-15): Keep  this for now.");
  expect(parseDecisionDoc(applied.text)).toMatchObject({ problems: [], items: [
    { id: "D3", decided: { by: "d12", date: "2026-12-15", text: "Keep  this for now." } },
    { id: "D1", decided: { by: "d12", choice: 1 } }, { id: "D2", decided: { by: "d12", choice: 2 } },
  ] });
});
