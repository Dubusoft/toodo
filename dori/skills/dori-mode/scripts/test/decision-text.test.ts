import { describe, expect, test } from "bun:test";
import {
  asksOwnerToApprove, DECISION_OPTION_DESCRIPTION_MAX, LANE_QUESTION_TOOL_DOC, OWNER_DECISION_KINDS,
  ownerDecisionKindProblem, parseDecisionText, parseInterviewText, parseQuestionsText, parseRequestText, questionFormItem,
  serializeDecisionText, serializeQuestionsText, serializeRequestText, toolQuestionChoices, toolQuestionItems,
} from "../src/runner/decision-text.ts";
import { encodeFormValue } from "../src/runner/interview-form.ts";

const NEUTRAL = "Which pricing tier should the launch use?";

describe("ownerDecisionKindProblem", () => {
  test("refuses a missing or empty kind and names --kind", () => {
    expect(ownerDecisionKindProblem({ question: NEUTRAL })).toContain("--kind");
    expect(ownerDecisionKindProblem({ kind: "", question: NEUTRAL })).toContain("--kind");
  });

  test("refuses an unknown kind and names it", () => {
    const problem = ownerDecisionKindProblem({ kind: "tech", question: NEUTRAL });
    expect(problem).toContain("--kind");
    expect(problem).toContain("tech");
  });

  test("accepts every allowed kind with a neutral question", () => {
    for (const kind of OWNER_DECISION_KINDS) expect(ownerDecisionKindProblem({ kind, question: NEUTRAL })).toBeUndefined();
  });

  test("refuses retry wording in English and Korean for every kind", () => {
    for (const kind of OWNER_DECISION_KINDS) {
      expect(typeof ownerDecisionKindProblem({ kind, question: "Please try again after the build fails" })).toBe("string");
      expect(typeof ownerDecisionKindProblem({ kind, question: "빌드가 실패했으니 재시도 해주세요" })).toBe("string");
    }
  });

  test("refuses QA wording", () => {
    expect(typeof ownerDecisionKindProblem({ kind: "product", question: "Can you run QA on the new page?" })).toBe("string");
    expect(typeof ownerDecisionKindProblem({ kind: "product", question: "Please test it on your phone" })).toBe("string");
    expect(typeof ownerDecisionKindProblem({ kind: "product", question: "화면 검수 부탁드립니다" })).toBe("string");
  });

  test("refuses login wording except for a 2fa request", () => {
    expect(typeof ownerDecisionKindProblem({ kind: "cost", question: "Please log in to the dashboard" })).toBe("string");
    expect(typeof ownerDecisionKindProblem({ kind: "cost", question: "대시보드에 로그인 해주세요" })).toBe("string");
    expect(ownerDecisionKindProblem({ kind: "2fa", question: "Send the code for the login on the vendor dashboard" })).toBeUndefined();
  });

  test("refuses account and console setting changes for every kind", () => {
    const asks = [
      "GitHub App 설정에서 권한을 Pull requests·Contents 쓰기로 올리고, 조직 설치 화면에서 새 권한을 승인해 주세요.",
      "Please raise the GitHub App permissions to write and approve them on the org installation",
      "Change the webhook setting in the dashboard",
    ];
    for (const kind of OWNER_DECISION_KINDS) {
      for (const question of asks) expect(ownerDecisionKindProblem({ kind, question })).toContain("change an account or console setting");
    }
  });

  test("still accepts a cost and 2fa question about accounts, and refuses the removed secret kind", () => {
    expect(ownerDecisionKindProblem({ kind: "cost", question: "Is the subscription upgrade to the Team plan worth the monthly cost?" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "2fa", question: "Send the 2FA code that reaches your phone" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "secret", question: "Provide the NPM API token for publishing" })).toStartWith("unknown kind \"secret\": needs --kind 2fa|cost|product|irreversible");
  });

  test("still accepts a product question about permissions or settings", () => {
    expect(ownerDecisionKindProblem({ kind: "product", question: "Should we change the permission model for shared workspaces?" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "product", question: "앱 설정 화면에 권한 관리 기능을 추가할까요?" })).toBeUndefined();
    expect(ownerDecisionKindProblem({ kind: "product", question: "새 사용자의 기본 설정을 어둡게 바꿀까요?" })).toBeUndefined();
  });
});

describe("asksOwnerToApprove", () => {
  test.each([
    "화면을 보고 공개를 승인해 주세요", "승인 부탁드립니다", "승인 여부를 알려 주세요", "승인 또는 거절",
    "please approve the release", "approve or reject",
  ])("is an approval: %s", (text) => {
    expect(asksOwnerToApprove(text)).toBe(true);
  });

  test.each([
    "폰에 뜬 새 기기 로그인을 승인해 주세요", "approve the sign-in prompt on your phone", "send the 2FA code",
    "기기 승인 코드를 보내 주세요",
  ])("is a step or a code only the owner has: %s", (text) => {
    expect(asksOwnerToApprove(text)).toBe(false);
  });

  test("an approval request an older runner already sent still parses", () => {
    const request = { need: "please approve the release", reason: "r", waiting: "w", blocking: true };
    expect(parseRequestText(serializeRequestText(request))).toEqual(request);
  });
});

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

  test("a document interview still refuses an item without options", () => {
    const items = [{ ...toolQuestionItems([where, which])![0]!, options: [] }];
    const text = ["INTERVIEW v1", "Q: Decide", 'DOC: "plan.md"', `ITEMS: ${encodeFormValue(items)}`, "WAIT: The plan", "MODE: blocking"].join("\n");
    expect(parseInterviewText(text)).toBeUndefined();
    expect(parseInterviewText(text.replace(encodeFormValue(items), encodeFormValue([{ ...items[0]!, options: ["Keep"] }])))).toBeDefined();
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
