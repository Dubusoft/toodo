import { describe, expect, test } from "bun:test";
import {
  DECISION_OPTION_DESCRIPTION_MAX, LANE_QUESTION_TOOL_DOC, parseDecisionText, parseQuestionsText, questionFormItem,
  serializeDecisionText, serializeQuestionsText, toolQuestionChoices, toolQuestionItems,
} from "../src/runner/decision-text.ts";

describe("question tool calls", () => {
  const where = { question: "[Region] Where?", options: ["East", "West"], truncated: false };
  const which = { question: "Which?", options: ["A", "B", "C"], truncated: false };

  test("a call with several questions round-trips through QUESTIONS v1 as one item per question, as asked", () => {
    const items = toolQuestionItems([where, which]);
    if (!items) throw new Error("expected a form");
    expect(items.map((i) => [i.id, i.question, i.options, i.recommend, i.allowText])).toEqual([
      ["Q1", where.question, where.options, null, true], ["Q2", which.question, which.options, null, true],
    ]);
    const text = serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items });
    expect(text.split("\n").map((line) => line.split(" ")[0])).toEqual(["QUESTIONS", "DOC:", "ITEMS:", "MODE:"]);
    expect(parseQuestionsText(text)).toEqual({ doc: LANE_QUESTION_TOOL_DOC, items });
    expect(parseDecisionText(text)).toBeUndefined();
  });

  test("items are named by the numbers the questions start with when every question has a distinct one", () => {
    const asked = (question: string) => ({ question, options: ["A", "B"], truncated: false });
    const ids = (questions: string[]) => toolQuestionItems(questions.map(asked))?.map((i) => i.id);
    // The second call of seven decisions asked as 4 + 3.
    expect(ids(["Q5. Which port?", "Q6: Which host?", "Q7 - Which user?"])).toEqual(["Q5", "Q6", "Q7"]);
    // A header reaches the question as "[<header>] <question>", and markdown or brackets may wrap the number.
    expect(ids(["[Q3] Which port?", "**q04** Which host?", "(Q12) Which user?"])).toEqual(["Q3", "Q4", "Q12"]);
  });

  test("items are named by their place in the call when a question has no number or numbers repeat", () => {
    const asked = (question: string) => ({ question, options: ["A", "B"], truncated: false });
    const ids = (questions: string[]) => toolQuestionItems(questions.map(asked))?.map((i) => i.id);
    expect(ids(["Q5. Which port?", "Which host?"])).toEqual(["Q1", "Q2"]);
    expect(ids(["Q5. Which port?", "Q5. Which host?", "Q6. Which user?"])).toEqual(["Q1", "Q2", "Q3"]);
    expect(ids(["Q005. Which port?", "Q6. Which host?"])).toEqual(["Q1", "Q2"]);
    expect(ids(["Q1x Which port?", "Q2. Which host?"])).toEqual(["Q1", "Q2"]);
  });

  test("a call that cannot be one form has no items", () => {
    expect(toolQuestionItems([where])).toBeUndefined();
    expect(toolQuestionItems([])).toBeUndefined();
    expect(toolQuestionItems([where, { ...which, truncated: true }])).toBeUndefined();
    expect(toolQuestionItems(Array.from({ length: 31 }, () => where))).toBeUndefined();
  });

  test("a question with fewer than 2 options is a text-only item, alone or among other questions", () => {
    const free = { question: "What should the release be called?", options: [], truncated: false };
    const alone = toolQuestionItems([free]);
    expect(alone?.map((i) => [i.id, i.question, i.options, i.recommend, i.allowText])).toEqual([["Q1", free.question, [], null, true]]);
    expect("optionDescriptions" in alone![0]!).toBe(false);
    expect(toolQuestionItems([{ ...which, options: ["Only"] }])?.map((i) => i.options)).toEqual([["Only"]]);
    const mixed = toolQuestionItems([where, free, { ...which, options: ["Only"] }]);
    expect(mixed?.map((i) => [i.id, i.options, i.recommend, i.allowText])).toEqual([
      ["Q1", where.options, null, true], ["Q2", [], null, true], ["Q3", ["Only"], null, true],
    ]);
    for (const items of [alone!, mixed!]) {
      expect(parseQuestionsText(serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items }))).toEqual({ doc: LANE_QUESTION_TOOL_DOC, items });
    }
  });

  test("QUESTIONS v1 text that is malformed, lacks a doc or holds an unanswerable item is refused", () => {
    const items = toolQuestionItems([where, which])!;
    const text = serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items });
    expect(parseQuestionsText(text.replace("MODE: blocking", "MODE: nonblocking"))).toBeUndefined();
    expect(parseQuestionsText(text.replace(`DOC: ${LANE_QUESTION_TOOL_DOC}`, "DOC: "))).toBeUndefined();
    expect(parseQuestionsText(serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items: [] }))).toBeUndefined();
    // Fewer than 2 options are answerable only in the owner's own words, with nothing recommended.
    for (const bad of [{ options: [], allowText: false }, { options: ["Only"], allowText: false }, { options: ["Only"], recommend: 1 }]) {
      expect(parseQuestionsText(serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items: [items[0]!, { ...items[1]!, ...bad }] })))
        .toBeUndefined();
    }
    expect(parseQuestionsText(serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items: [{ ...items[1]!, options: [], recommend: 1 }] })))
      .toBeUndefined();
  });

  test("a 2500-character question and option descriptions round-trip through DECISION v2 text unchanged", () => {
    const long = { question: "q".repeat(2500), options: ["A", "B"], optionDescriptions: ["a".repeat(2500), "b".repeat(2500)], truncated: false };
    const parsed = parseDecisionText(serializeDecisionText(toolQuestionChoices(long)));
    expect(parsed?.question).toBe(long.question);
    expect(parsed?.optionDescriptions).toEqual(long.optionDescriptions);
  });

  test("option descriptions round-trip through DECISION text as NOTE lines into the form item", () => {
    const described = { ...which, optionDescriptions: ["First\nchoice.", null, "Third."] };
    const text = serializeDecisionText(toolQuestionChoices(described));
    expect(text.split("\n").slice(3, 8)).toEqual(["1) A", "2) B", "3) C", "NOTE 1: First choice.", "NOTE 3: Third."]);
    const parsed = parseDecisionText(text);
    expect(parsed?.optionDescriptions).toEqual(["First choice.", null, "Third."]);
    expect(questionFormItem(parsed!, "D1", null).optionDescriptions).toEqual(["First choice.", null, "Third."]);
    expect("optionDescriptions" in questionFormItem(toolQuestionChoices({ ...which, optionDescriptions: [null, null, null] }), "D1", null))
      .toBe(false);
  });

  test("NOTE lines out of order or past the options make the text free text", () => {
    const text = serializeDecisionText(toolQuestionChoices({ ...which, optionDescriptions: ["One.", null, "Three."] }));
    expect(parseDecisionText(text.replace("NOTE 1: One.\nNOTE 3: Three.", "NOTE 3: Three.\nNOTE 1: One."))).toBeUndefined();
    expect(parseDecisionText(text.replace("NOTE 3:", "NOTE 4:"))).toBeUndefined();
    expect(parseDecisionText(text.replace("NOTE 1: One.", `NOTE 1: ${"x".repeat(DECISION_OPTION_DESCRIPTION_MAX + 1)}`))).toBeUndefined();
  });

  test("option descriptions survive QUESTIONS v1 as form items", () => {
    const items = toolQuestionItems([where, { ...which, optionDescriptions: [null, "Bee.", null] }])!;
    expect(items.map((i) => i.optionDescriptions)).toEqual([undefined, [null, "Bee.", null]]);
    expect(parseQuestionsText(serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items }))).toEqual({ doc: LANE_QUESTION_TOOL_DOC, items });
    expect(parseQuestionsText(serializeQuestionsText({ doc: LANE_QUESTION_TOOL_DOC, items: [items[0]!, { ...items[1]!, optionDescriptions: ["Bee."] }] })))
      .toBeUndefined();
  });

  test("a single tool question keeps its DECISION v2 text", () => {
    expect(serializeDecisionText(toolQuestionChoices(where))).toBe([
      "DECISION v2", "Q: [Region] Where?", `DOC: ${LANE_QUESTION_TOOL_DOC}`, "1) East", "2) West",
      "REC 1: Asked in the lane's question tool; the lane gave no recommendation.",
      "WAIT: The lane's question tool waits for this answer.", "MODE: blocking",
    ].join("\n"));
  });
});
