import { expect, test } from "bun:test";

import { languageInstruction } from "../src/config.ts";
import { FILE_FOOTER_HEADING } from "../src/lane-files.ts";
import { INPUT_TEXT_RULE, LANE_SKILL_PATH, laneSkillText, remoteEffectRule, SUMMARY_RULE, TASK_NAME_RULE } from "../src/lane-skill.ts";
import { footer, laneCli, RUNNER_LANE_CLI, ULW_CONTEXT_RULE } from "../src/launch-footer.ts";
import type { Lane } from "../src/registry.ts";
import type { RepoFacts } from "../src/repo-facts.ts";
import { REPORT_KINDS } from "../src/runner/report-kinds.ts";
import { footer as legacyFooter } from "./fixtures/legacy-launch-footer.ts";

const lane = (patch: Partial<Lane> = {}): Lane => ({ key: "k-1", title: "t", thread: "th-9", brief: "/b.md", done: "closed acme/app#3", openedAt: "x", ...patch });
const facts: RepoFacts = { repo: "acme/app", defaultBranch: "main", mergeBase: "dev", hasMergeBase: false, hasCi: false };
const variants: [string, Lane][] = [
  ["local", lane()],
  ["remote", lane({ machine: "m1", runner: "m1" })],
  ["autoClose", lane({ reportVia: "cli", autoClose: "machine" })],
  ["webManual", lane({ webManual: true })],
  ["merged and pr signals", lane({ done: "merged acme/app#3; pr acme/app feat-x" })],
  ["sandboxed with grants and a report", lane({ sandbox: true, grants: ["data"], fileRun: { id: "00000000-0000-4000-8000-000000000001", requiredReport: true } })],
];
const skillLines = (cli: string): string[] => laneSkillText().split("\n").filter((l) => l.startsWith("- ")).map((l) => l.replaceAll("<dori>", cli));

test("the lane skill names no lane CLI path, lane key or footer section, and stands for the CLI with <dori>", () => {
  const text = laneSkillText();
  expect(text).not.toContain(RUNNER_LANE_CLI);
  expect(text).not.toContain("${");
  expect(text).not.toContain(FILE_FOOTER_HEADING.trim());
  expect(text).not.toContain("### This lane");
  expect(text).toContain("<dori> report <key> ");
  // Every command a lane runs is written with the placeholder, never a bare `dori` command.
  expect(text).not.toMatch(/`dori (report|secret|heavy|toodo|host)\b/);
});

test("the lane skill holds the private reporting contract and none of the public-posting text", () => {
  const text = laneSkillText();
  for (const kind of REPORT_KINDS.filter((k) => k !== "question")) expect(text).toMatch(new RegExp(`<dori> report <key> (<[a-z|]*\\b${kind}\\b[a-z|]*>|${kind} )`));
  expect(text).not.toMatch(/report (<key> )?question/);
  expect(text).toContain("ask_user_question");
  expect(text).toContain("<dori> report <key> reply --to <id> --token <token> --text");
  expect(text).toContain("<dori> report <key> blocked --to <id> --token <token> --text");
  expect(text).toContain("<dori> report <key> done --text");
  expect(text).toMatch(/progress, milestone and done reports are private/);
  expect(text).toMatch(/only update the thread's status line/);
  expect(text).toMatch(/The done claim is internal/);
  expect(text).toMatch(/Never post free text to the owner/);
  for (const old of ["may reach the owner as your report", "plain chat message", "rejects `reply`", "answer: <answer>", "reply --text"]) expect(text).not.toContain(old);
});

/** The footer's login, report-kind, git sign-in and Toodo read rules, turned back into the frozen footer's wording. */
const frozenGhWording = (text: string): string => text
  .replace(/^[^]*$/, (all) => all.replace("ask the owner with ask_user_question to check the Chrome sign-in", `send \`${/`(\S+) heavy <label>/.exec(all)?.[1]} report <key> question\` asking the owner to check the Chrome sign-in`))
  .replace("<milestone|progress|blocked>", "<milestone|progress|question|request|blocked>")
  .replace("; blocked wakes the lead. It is also how", "; question (with --option choices, see the owner-decision rule above), request (owner input, see the owner-input rule above) and blocked wake the lead. blocked is also how")
  .replace(/- Git and GitHub: [^\n]*? Use every secret only through/, "- Only GH_TOKEN and GITHUB_TOKEN are in the lane environment. Use every other secret only through")
  .replace("transcript. Production deploys", "transcript. GitHub access uses GH_TOKEN directly: gh and git push https://... read it. Production deploys")
  .replace(/, and `(\S+) toodo search <query>` that workspace's tasks\.[^\n]*? (?=Progress and results)/, ", `$1 toodo search <query>` that workspace's tasks and `$1 toodo guidelines` its rules and memories. ")
  .replace("toodo get|search|context|document, and only", "toodo get|search|guidelines, and only");

/**
 * The footer without the no-change lines of a `pr` lane, the remote-effect rule, the input-text rule, the task-name
 * rule, the ulw context rule and the summary rule, which the frozen legacy footer predates, without the done,
 * `merged`-signal, owner-decision, owner-input, permission, sandbox-table and login rules (reworded since, so both sides
 * drop them), and with its first-progress, git sign-in and Toodo read wording turned back into the frozen one.
 */
const REWORDED_RULE_START = /^- Done: once |^ {2}A `merged` signal |^- Owner decisions go (?:only )?through (?:the dori report question|omo's question tool)|^- Owner input \(|^- The lane's omo never stops |^- Sandbox permissions: (?!none)|^- Logins \(web consoles/;
const withoutNoChange = (text: string): string => text.split("\n").filter((l) => !l.includes("Open the PR only when there is a change to ship.") && !l.startsWith("- The PR rules above apply only when the work changes the repo") && !l.startsWith("- Remote effects outlive your session only as receipts") && l !== INPUT_TEXT_RULE && l !== TASK_NAME_RULE && l !== ULW_CONTEXT_RULE && l !== `  ${SUMMARY_RULE.slice(2)}` && !REWORDED_RULE_START.test(l)).join("\n").replace("as soon as you have read your task and set the goal", "as soon as the brief is read and the goal set").replace(/^[^]*$/, frozenGhWording);

test("a legacy lane's footer is byte for byte the footer before the lane skill, for every variant and option", () => {
  const options: [string?, string[]?, string?, RepoFacts[]?, { here?: boolean; machines: string[] }?][] = [
    [],
    ["Korean", ["Stop at an open PR with CI green; do not merge."], "/home/u/wt/", [facts], { here: false, machines: ["mini"] }],
    [undefined, [], undefined, [], { here: true, machines: [] }],
  ];
  for (const [name, l] of variants) {
    for (const o of options) {
      expect(withoutNoChange(footer(l, ...o)), name).toBe(withoutNoChange(legacyFooter(l, ...o)));
      // The flag means nothing to a legacy lane.
      expect(withoutNoChange(footer(l, o[0], o[1], o[2], o[3], o[4], true)), name).toBe(withoutNoChange(legacyFooter(l, ...o)));
    }
  }
});

test("a legacy footer holds the remote-effect rule once unless the lane is web manual, and the skill holds it with <dori>", () => {
  for (const [name, l] of variants) {
    const count = footer(l).split(remoteEffectRule(laneCli(l))).length - 1;
    expect(count, name).toBe(l.webManual ? 0 : 1);
  }
  expect(laneSkillText()).toContain(remoteEffectRule("<dori>"));
});

test("only a lane opened with ulw gets the context rule, once, in either footer kind", () => {
  for (const conversation of [undefined, "c" as const]) {
    for (const [name, l] of variants) {
      for (const mode of [undefined, "ulw" as const, "mass-ulw" as const]) {
        const count = footer({ ...l, conversation, mode }).split(ULW_CONTEXT_RULE).length - 1;
        expect(count, `${name} ${conversation} ${mode}`).toBe(l.webManual || mode === "mass-ulw" ? 0 : 1);
      }
    }
  }
  expect(laneSkillText()).not.toContain(ULW_CONTEXT_RULE);
});

test("the input-text rule is in the lane skill and in every footer", () => {
  expect(laneSkillText()).toContain(INPUT_TEXT_RULE);
  for (const [name, l] of variants) expect(footer(l), name).toContain(INPUT_TEXT_RULE);
});

test("a conversation lane's short footer opens with the skill line, then this lane's values and its owner's rules, and none of the skill", () => {
  for (const [name, l] of variants) {
    const c = { ...l, conversation: "c" as const };
    const cli = laneCli(c);
    const text = footer(c, "Korean", ["Stop at an open PR with CI green; do not merge."], "/home/u/wt", [facts], { here: true, machines: [] }, true);
    const lines = text.split("\n");
    expect(lines.slice(0, 3), name).toEqual(["", FILE_FOOTER_HEADING.trim(), `Read ${LANE_SKILL_PATH} to the end before anything else; it holds the rules every lane follows.`]);
    expect(text.indexOf(FILE_FOOTER_HEADING), name).toBe(0);
    for (const s of skillLines(cli)) expect(text, name).not.toContain(s);
    const at = text.indexOf("### This lane");
    for (const v of ["k-1", "th-9", ...(c.webManual ? [] : [c.done])]) expect(text.indexOf(v), `${name} ${v}`).toBeGreaterThan(at);
    expect(text, name).toContain(`- Key: k-1. Work thread: th-9. CLI: ${cli}`);
    expect(text, name).toContain(`${cli} report k-1 reply --to <id> --token <token> --text`);
    expect(text, name).toContain(`- ${languageInstruction("Korean")}`);
    expect(text, name).toContain("- Stop at an open PR with CI green; do not merge.");
    expect(text, name).toContain("- Repo facts for acme/app (read at launch)");
    expect(text, name).toContain("- Sandbox permissions: ");
    if (c.grants) expect(text, name).toContain("- Path grants: data ");
    if (c.webManual) expect(text, name).not.toContain("report k-1 done");
    else expect(text, name).toContain(`- When done: ${cli} report k-1 done --text`);
    if (c.done.startsWith("merged")) expect(text, name).toMatch(/\n- A `merged` signal is the supervisor's[^\n]*\n- A `pr <repo> <branch>` signal/);
    for (const old of ["may reach the owner as your report", "plain chat message", "updates the thread status"]) expect(text, name).not.toContain(old);
  }
});

test("a conversation lane on a runner that cannot write the skill gets the same skill inline, with its CLI", () => {
  for (const [name, l] of variants) {
    const c = { ...l, conversation: "c" as const };
    const cli = laneCli(c);
    const text = footer(c, "Korean");
    expect(text.split("\n")[2], name).toBe("Read the lane skill below to the end before anything else; it holds the rules every lane follows.");
    expect(text, name).not.toContain(LANE_SKILL_PATH);
    expect(text, name).not.toContain("<dori>");
    for (const s of skillLines(cli)) expect(text, name).toContain(s);
    expect(text, name).toContain("### Dori lane skill");
    expect(text, name).toContain("#### Owner messages in your task thread");
    expect(text.indexOf("### This lane"), name).toBeGreaterThan(text.indexOf("#### Reporting"));
    expect(text, name).toContain(`${cli} report <key> reply --to <id> --token <token> --text`);
  }
});
