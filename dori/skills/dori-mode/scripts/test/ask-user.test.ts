import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { answerSteps, askingLine, questionKey, reviewShown, sandboxOutsidePrompt, screenQuestion, type ScreenQuestion } from "../src/ask-user.ts";
import { DEFAULT_RESOLVE_KINDS, isDecision } from "../src/decision-obligations.ts";
import { eventClass } from "../src/event-policy.ts";

const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
// Real omo screens: a blocking question (waitForAnswer true) and the collapsed widget of an async one.
const DIALOG = fixture("omo-ask-user-dialog.txt");
const WIDGET = fixture("omo-ask-user-widget.txt");
// A real omo permission prompt: the selection list that every other prompt (select, confirm) also draws.
const PERMISSION = fixture("omo-permission-prompt.txt");
// The same prompt for a path outside the cwd, as omo 5.1.90 draws it for a file the lane sandbox hides.
const OUTSIDE_PERMISSION = PERMISSION.replace(" Permission required: eval\n\n Tool: eval\n\n Patterns:\n   - *",
  " Permission required: external_directory\n\n Directory: /home/u/.dori/runner/herdr-panes.json\n\n Patterns:\n   - /home/u/.dori/runner/herdr-panes.json");
const RULE = "─".repeat(40);
const IDLE = " Done, PR open.\n─────\n❯\n─────\n~/repo • $0.000\n(😺 OmO Native by Q Kim)";

test("the blocking question dialog is read with its header, question and options", () => {
  expect(screenQuestion(DIALOG)).toEqual({ header: "Deploy", question: "QA442 which target should I deploy to?", options: ["staging", "production"], pending: 1, ownAnswer: true });
});

test("a dialog on a terminal too narrow for its key hints is the same question", () => {
  const wrapped = DIALOG.replace(/  c comment\s+esc cancel/, "\n c comment\n esc cancel");
  expect(wrapped).not.toBe(DIALOG);
  expect(screenQuestion(wrapped)).toEqual(screenQuestion(DIALOG));
});

test("the async question widget is read with its option chips and pending count", () => {
  expect(screenQuestion(WIDGET)).toEqual({ header: "Region", question: "QA442B which region?", options: ["seoul", "tokyo"], pending: 2, ownAnswer: true, widget: true });
});

test("a wrapped widget question retains its chips", () => {
  expect(screenQuestion("? Question pending (1 unanswered) · 30m\n Deploy - which target should I use for\n this environment?\n [ staging ]  [ production ]"))
    .toEqual({ header: "Deploy", question: "which target should I use for this environment?", options: ["staging", "production"], pending: 1, widget: true });
});

// The dialog as omo 5.1.129 draws options with descriptions: each description line sits under its option's label.
const DESCRIBED = [
  " Ask user · 30m", " → Region    Submit", " Which region?", " → 1. seoul", "      d0", "   2. tokyo", "      d1", "   3. osaka", "      d2",
  "   Type your own answer...", " ↑↓ move  1-9 select  space select  enter next  tab next question  c comment  esc cancel",
].join("\n");
const REGION_WIDGET = "? Question pending (1 unanswered) · 30m\n  Region - Which region?\n[ seoul ]  [ tokyo ]  [ osaka ]  [ own answer… ]";

test("a dialog's option descriptions are skipped, not taken for the end of its options", () => {
  expect(screenQuestion(DESCRIBED)).toEqual({ header: "Region", question: "Which region?", options: ["seoul", "tokyo", "osaka"], pending: 1, ownAnswer: true });
});

test("questionKey names one question whichever shape shows it, and tells another question apart", () => {
  const dialog = screenQuestion(DESCRIBED);
  const widget = screenQuestion(REGION_WIDGET);
  expect(dialog && widget && questionKey(dialog)).toBe(widget && questionKey(widget));
  expect(questionKey({ question: "Which region?", options: ["seoul"], pending: 1 })).not.toBe(questionKey({ question: "Which region?", options: ["tokyo"], pending: 1 }));
  expect(questionKey({ question: "q", options: [], pending: 1 })).toBe(questionKey({ question: "q", options: [], pending: 3 }));
  expect(questionKey({ question: "q", options: [], pending: 1 })).toMatch(/^[0-9a-f]{16}$/);
});

test("answerSteps presses each prompt shape's measured keys", () => {
  const permission = screenQuestion(PERMISSION) as ScreenQuestion;
  expect(answerSteps(permission, { option: 2 })).toEqual([{ keys: ["down", "down", "enter"] }]);
  expect(answerSteps({ ...permission, selected: 2 }, { option: 0 })).toEqual([{ keys: ["up", "up", "enter"] }]);
  expect(answerSteps(permission, { option: 0 })).toEqual([{ keys: ["enter"] }]);
  const dialog = screenQuestion(DESCRIBED) as ScreenQuestion;
  expect(answerSteps(dialog, { option: 1 })).toEqual([{ keys: ["2"] }]);
  expect(answerSteps(dialog, { text: "busan" })).toEqual([{ keys: ["down", "down", "down", "enter"] }, { text: "busan" }]);
  const widget = screenQuestion(REGION_WIDGET) as ScreenQuestion;
  expect(answerSteps(widget, { option: 2 })).toEqual([{ keys: ["enter"] }, { keys: ["3"] }]);
  expect(answerSteps(widget, { text: "busan" })).toEqual([{ keys: ["enter"] }, { keys: ["down", "down", "down", "enter"] }, { text: "busan" }]);
});

test("answerSteps refuses an answer the prompt cannot take, with why", () => {
  const permission = screenQuestion(PERMISSION) as ScreenQuestion;
  expect(answerSteps(permission, { option: 4 })).toBe("option 5 is not one of the prompt's 4 options");
  expect(answerSteps(permission, { option: -1 })).toBeString();
  expect(answerSteps(permission, { text: "maybe" })).toBe("a selection list takes no answer of the user's own words; pick one of its options");
  const plain = screenQuestion("? Question pending (1 unanswered) · 30m\n Deploy - which?\n [ staging ]  [ production ]") as ScreenQuestion;
  expect(answerSteps(plain, { text: "qa" })).toBe("this question takes no answer of the user's own words; pick one of its options");
  const ten = { question: "q", options: Array.from({ length: 10 }, (_, i) => `o${i}`), pending: 1 };
  expect(answerSteps(ten, { option: 8 })).toEqual([{ keys: ["9"] }]);
  expect(answerSteps(ten, { option: 9 })).toBe("option 10 has no digit key; the prompt selects only options 1 to 9 by key");
});

test("the dialog's review page is recognised, though it is no prompt", () => {
  const review = " Ask user · 30m\n Region: hello\n Review your answers\n enter submit  esc cancel";
  expect(screenQuestion(review)).toBeNull();
  expect(reviewShown(review)).toBe(true);
  expect(reviewShown(DIALOG)).toBe(false);
  expect(reviewShown(IDLE)).toBe(false);
  expect(reviewShown(` enter submit\n${IDLE}`)).toBe(false);
});

test("a permission prompt is read with its whole title as the question and its choices as options", () => {
  expect(screenQuestion(PERMISSION)).toEqual({ question: "Permission required: eval Tool: eval Patterns: - *", options: ["Allow once", "Allow always", "Deny", "Deny with feedback"], pending: 1, selected: 0 });
});

test("only an external_directory prompt with Allow once selected is one the sandbox can answer", () => {
  const outside = screenQuestion(OUTSIDE_PERMISSION);
  expect(outside?.question).toBe("Permission required: external_directory Directory: /home/u/.dori/runner/herdr-panes.json Patterns: - /home/u/.dori/runner/herdr-panes.json");
  expect(outside && sandboxOutsidePrompt(outside)).toBe(true);
  expect(sandboxOutsidePrompt(screenQuestion(PERMISSION) ?? { question: "", options: [], pending: 0 })).toBe(false);
  const denySelected = screenQuestion(OUTSIDE_PERMISSION.replace(" → Allow once\n   Allow always\n   Deny\n", "   Allow once\n   Allow always\n → Deny\n"));
  expect(denySelected?.selected).toBe(2);
  expect(denySelected && sandboxOutsidePrompt(denySelected)).toBe(false);
});

test("a workflow node's external_directory prompt, relayed under its label, is one the sandbox can answer too", () => {
  const relayed = screenQuestion(OUTSIDE_PERMISSION.replace(" Permission required: external_directory", " omo-child: Permission required: external_directory"));
  expect(relayed?.question.startsWith("omo-child: Permission required: external_directory Directory:")).toBe(true);
  expect(relayed && sandboxOutsidePrompt(relayed)).toBe(true);
  const relayedEval = screenQuestion(PERMISSION.replace(" Permission required: eval", " omo-child: Permission required: eval"));
  expect(relayedEval && sandboxOutsidePrompt(relayedEval)).toBe(false);
});

test("a subagent's confirm is read as a Yes/No selection list, its scroll rows left out", () => {
  const confirm = `${RULE}\n\n edit src/lib/shortcuts.ts overlayOpen?\n\n   … 1 more above\n → Yes\n   No\n\n ↑↓ navigate  enter select  esc cancel\n\n${RULE}\n~/repo`;
  expect(screenQuestion(confirm)).toEqual({ question: "edit src/lib/shortcuts.ts overlayOpen?", options: ["Yes", "No"], pending: 1, selected: 0 });
  expect(screenQuestion(`${confirm}\n${Array.from({ length: 12 }, (_, i) => ` line ${i}`).join("\n")}`)).toBeNull();
});

test("a question left in scrollback, or only quoted by the transcript, is no prompt", () => {
  expect(screenQuestion(IDLE)).toBeNull();
  expect(screenQuestion(`${DIALOG}\n${Array.from({ length: 12 }, (_, i) => ` line ${i}`).join("\n")}`)).toBeNull();
  expect(screenQuestion(` grep found: ? Question pending (1 unanswered)\n ? Question pending (1 unanswered) · 30m\n   Deploy - which target?\n${IDLE}`)).toBeNull();
});

test("the LANE_ASKING line the supervisor raises for a runner's lane.asking is urgent and a decision, with text and options", () => {
  const line = askingLine("ask-lane", screenQuestion(DIALOG) ?? { question: "", options: [], pending: 0 });
  expect(line).toBe("LANE_ASKING ask-lane waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): [Deploy] QA442 which target should I deploy to? | options: staging / production");
  expect(eventClass(line)).toBe("lead-urgent");
  expect(isDecision(line, DEFAULT_RESOLVE_KINDS)).toBe(true);
  expect(askingLine("ask-lane", screenQuestion(WIDGET) ?? { question: "", options: [], pending: 0 })).toBe("LANE_ASKING ask-lane waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): [Region] QA442B which region? | options: seoul / tokyo | 2 questions pending");
  expect(askingLine("ask-lane", screenQuestion(PERMISSION) ?? { question: "", options: [], pending: 0 })).toBe("LANE_ASKING ask-lane waits on an on-screen question (the owner sees it in the lane panel; do not dismiss or re-ask it): Permission required: eval Tool: eval Patterns: - * | options: Allow once / Allow always / Deny / Deny with feedback");
});
