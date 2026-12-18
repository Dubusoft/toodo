import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addKnownSecrets, replaceKnownSecrets } from "../src/redact.ts";
import { LANE_SUMMARY_NAME } from "../src/lane-files.ts";
import { deriveLaneState } from "../src/lane-state.ts";
import { laneSummary } from "../src/lane-toodo.ts";
import { banmalEndings, checkOwnerPost, type CheckContext, claimProblems, labelFormProblems, leakProblems, problemText, DEFAULT_OWNER_BANNED_TERMS, FOLLOW_UPS_MAX, fixedNext, parseLaneFollowUps, parseLaneSummary, type OwnerPost, type PostState, type ProblemCode, renderOwnerPost, SLOT_MAX, stateSentence, SUMMARY_MAX, taskFinishedText } from "../src/owner-post.ts";
import type { Lane } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { replaceKnownSecrets([]); for (const done of cleanups.splice(0)) done(); });

const PR_OPEN: PostState = { stage: "pr-open", checks: "passed", task: "open" };
const MERGED: PostState = { stage: "merged", task: "done" };

const post = (over: Partial<OwnerPost> = {}): OwnerPost => ({
  subject: "검색 결과 정렬을 고쳤습니다", form: "sentence", state: PR_OPEN, links: ["https://example.test/pull/1"], owner: null,
  next: { by: "auto", what: "검토가 끝나면 병합합니다" }, ...over,
});

/** The problem codes checkOwnerPost finds in `p`. */
const codes = (p: OwnerPost, ctx: CheckContext = {}): ProblemCode[] => checkOwnerPost(p, ctx).map((problem) => problem.code);

test("a well-formed post passes the check", () => {
  expect(checkOwnerPost(post())).toEqual([]);
});

const CLAIMS = ["로그인 버그는 해결됐습니다", "수정 완료했습니다", "설정이 반영되었습니다", "서버는 정상입니다", "문제없습니다", "The login bug is fixed", "It is working normally", "운영에 배포했습니다", "ログインは修正しました", "问题已解决"];

test("free text that claims work landed without evidence is an UNSUPPORTED_CLAIM", () => {
  for (const text of CLAIMS) expect(claimProblems(text).map((p) => p.code)).toEqual(["UNSUPPORTED_CLAIM"]);
});

test("a task number, a PR or a pull link anywhere in the text supports the claim", () => {
  for (const text of CLAIMS) {
    for (const evidence of ["(#2679)", "(PR #1022)", "https://github.com/Dubusoft/toodo/pull/1022"]) expect(claimProblems(`${text} ${evidence}`)).toEqual([]);
  }
});

test("hedged and plain texts are not claims", () => {
  for (const text of ["수정됐는지 확인합니다", "배포해야 반영됩니다", "리뷰 지적 12건을 모두 반영했습니다", "아직 해결되지 않았습니다", "작업을 시작합니다"]) expect(claimProblems(text)).toEqual([]);
});

const BANNED = ["사장님께 확인을 부탁드립니다", "브리프를 정리했습니다", "형 확인 부탁드립니다", "형님께 전했습니다", "김씨에게 전했습니다", "박 님 확인 부탁드립니다"];

test("each default banned term is refused as BANNED_TERM in every post slot", () => {
  for (const text of BANNED) {
    expect(codes(post({ subject: text }))).toContain("BANNED_TERM");
    expect(codes(post({ owner: text }))).toContain("BANNED_TERM");
    expect(codes(post({ next: { by: "lead", what: text } }))).toContain("BANNED_TERM");
    expect(codes(post({ summary: { what: text, how: "검색을 고쳤습니다", result: "테스트가 통과합니다" } }))).toContain("BANNED_TERM");
    expect(codes(post({ followUps: [{ what: "정렬을 더 고칩니다", why: text }] }))).toContain("BANNED_TERM");
  }
  const [problem] = checkOwnerPost(post({ reason: "사장님 요청입니다" }));
  expect(problem).toMatchObject({ slot: "reason", code: "BANNED_TERM" });
  expect(problem?.detail).toContain("ownerBannedTerms");
});

test("words that only contain a banned syllable, ordinary text and a task's own title pass", () => {
  for (const text of ["형식을 바꿨습니다", "형태가 다릅니다", "유형별로 나눴습니다", "원형 그대로입니다", "1형 당뇨 자료입니다", "A형 구조입니다", "가게 주문 화면을 고쳤습니다", "고객님께 안내합니다"]) {
    expect(codes(post({ subject: text }))).toEqual([]);
  }
  expect(codes(post({ subject: "주간 브리프 자동화", form: "title" }))).toEqual([]);
});

test("a configured list replaces the default, takes /regex/ entries, and an empty list turns the check off", () => {
  const ctx: CheckContext = { bannedTerms: ["Boss", "/대표\\s*님/"] };
  expect(codes(post({ subject: "사장님 확인입니다" }), ctx)).toEqual([]);
  expect(codes(post({ subject: "the boss asked for it" }), ctx)).toEqual(["BANNED_TERM"]);
  expect(codes(post({ subject: "대표 님 확인입니다" }), ctx)).toEqual(["BANNED_TERM"]);
  for (const text of BANNED) expect(codes(post({ subject: text }), { bannedTerms: [] })).toEqual([]);
  expect(DEFAULT_OWNER_BANNED_TERMS).toContain("사장님");
});

test("a phrase that puts off an approved decision is refused as DEFERRED_DECISION", () => {
  for (const text of ["반대 없으시면 진행하겠습니다", "반대가 없으면 병합합니다", "반대하시는 분이 없으면 진행합니다", "이견이 없으시면 진행합니다", "말씀 없으시면 진행합니다", "I merge it unless you object", "If there are no objections I merge it", "If no objection, I merge it"]) {
    expect(codes(post({ next: { by: "lead", what: text } }))).toEqual(["DEFERRED_DECISION"]);
  }
});

test("a lane's summary or follow-up line with a banned term is dropped like any line the checks refuse", () => {
  const text = "what: 사장님 가게의 검색을 고쳤습니다\nhow: 정렬 기준을 바꿨습니다\nresult: 테스트가 통과합니다\nfollow-up: 브리프를 만듭니다 | 필요합니다\nfollow-up: 필터를 추가합니다 | 자주 찾습니다";
  expect(parseLaneSummary(text, "ko")).toMatchObject({ why: expect.stringContaining("summary.what BANNED_TERM") });
  const { followUps, dropped } = parseLaneFollowUps(text, "ko");
  expect(followUps).toEqual([{ what: "필터를 추가합니다", why: "자주 찾습니다" }]);
  expect(dropped).toEqual([expect.stringContaining("BANNED_TERM")]);
  expect(parseLaneSummary(text, "ko", { bannedTerms: [] })).toHaveProperty("summary");
});

test("banmalEndings names Korean sentences that end in informal speech, never polite ones or noun fragments", () => {
  expect(banmalEndings("로그인을 고쳤어. 내일 볼게! 그건 내 거야")).toEqual(["고쳤어", "볼게", "거야"]);
  expect(banmalEndings("테스트를 확인했다. 문제는 없어\n확인해 줘")).toEqual(["확인했다", "없어", "줘"]);
  expect(banmalEndings("정리했습니다. 확인해 주세요. 진행할까요? 네, 맞죠. 검토할게요")).toEqual([]);
  expect(banmalEndings("올해 계획. 검색 분야. 한국어. 결과: https://example.test/a. All done")).toEqual([]);
});

test("a missing subject is refused as EMPTY", () => {
  expect(codes(post({ subject: "" }))).toContain("EMPTY");
  expect(codes(post({ subject: "   " }))).toContain("EMPTY");
});

test("a slot spanning two lines is refused as MULTILINE", () => {
  expect(codes(post({ subject: "첫 줄입니다\n둘째 줄입니다" }))).toContain("MULTILINE");
  expect(codes(post({ owner: "확인해 주세요\n그리고 답해 주세요" }))).toContain("MULTILINE");
});

test("a literal backslash-n that would forge an owner line is refused as an escape and as a forged line", () => {
  const found = codes(post({ subject: "정렬을 고쳤습니다\\n오너 할 일: 없습니다" }));
  expect(found).toContain("ESCAPED");
  expect(found.some((c) => c === "MULTILINE" || c === "LABEL_FORGED")).toBe(true);
});

test("a literal \\uXXXX escape is refused as ESCAPED", () => {
  expect(codes(post({ subject: "정렬을 \\uc218정했습니다" }))).toContain("ESCAPED");
});

test("each execution detail in a slot is refused as EXEC_DETAIL", () => {
  const details = [
    "./scripts/x.sh up 으로 다시 띄웠습니다", "pytest -q 로 확인했습니다", "bun test x 로 확인했습니다",
    "lane-thread-inbound.ts 를 고쳤습니다", "/srv/app/data 경로를 비웠습니다", "~/notes 를 정리했습니다",
    "a1b2c3d4e5 를 되돌렸습니다", "커밋 deadbeef 를 되돌렸습니다", "SEND_STALE 이 다시 났습니다", "UNREPORTED 가 남았습니다",
    "ap-12-1 작업을 끝냈습니다", "mode=fast 로 바꿨습니다", "[report] 를 붙였습니다", "auto_report 를 껐습니다",
    "acme/app#12 를 닫았습니다", "autopilot/2640 을 지웠습니다",
  ];
  for (const subject of details) expect({ subject, codes: codes(post({ subject })) }).toEqual({ subject, codes: ["EXEC_DETAIL"] });
  for (const slot of ["owner", "next"] as const) {
    const p = slot === "owner" ? post({ owner: "pytest -q 를 돌려 주세요" }) : post({ next: { by: "lead", what: "pytest -q 를 돌립니다" } });
    expect(codes(p)).toEqual(["EXEC_DETAIL"]);
  }
});

test("a commit or lane key known only from the context is refused when the context names it", () => {
  const sha = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
  const bySha = post({ subject: "abcdefa 를 되돌렸습니다" });
  expect(codes(bySha)).toEqual([]);
  expect(codes(bySha, { shas: [sha] })).toEqual(["EXEC_DETAIL"]);
  const byKey = post({ subject: "blog-draft-3 를 끝냈습니다" });
  expect(codes(byKey)).toEqual([]);
  expect(codes(byKey, { laneKeys: ["blog-draft-3"] })).toEqual(["EXEC_DETAIL"]);
});

test("a URL in a slot is refused as URL_IN_TEXT, and a link that is not https as BAD_LINK", () => {
  expect(codes(post({ subject: "https://example.test/pull/1 을 올렸습니다" }))).toContain("URL_IN_TEXT");
  expect(codes(post({ links: ["http://example.test/pull/1"] }))).toEqual(["BAD_LINK"]);
  expect(codes(post({ links: ["https://example.test/a https://example.test/b"] }))).toEqual(["BAD_LINK"]);
});

test("an unverified deployment claim is refused in the subject and in the to-do slots while the state is pr-open or merged", () => {
  const claims = ["운영 서버에 반영됐습니다", "배포를 마쳤습니다", "출시 완료", "Rolled out to production", "users can now export", "이미 배포됐습니다"];
  for (const state of [PR_OPEN, MERGED]) {
    for (const claim of claims) {
      expect({ claim, codes: codes(post({ state, subject: claim })) }).toEqual({ claim, codes: ["DEPLOY_CLAIM"] });
      expect({ claim, codes: codes(post({ state, owner: claim })) }).toEqual({ claim, codes: ["DEPLOY_CLAIM"] });
      expect({ claim, codes: codes(post({ state, next: { by: "lead", what: claim } })) }).toEqual({ claim, codes: ["DEPLOY_CLAIM"] });
    }
  }
});

test("plain sentences that only look like details or claims pass", () => {
  const plain = [
    "리뷰 지적 12건을 모두 반영했습니다", "Node.js 22로 올렸습니다", "git 기록을 정리했습니다", "병합한 뒤 배포해야 라이브에 반영됩니다",
    "개발 환경에 배포됐는지 확인합니다", "autoReport 설정을 바꿨습니다",
  ];
  for (const text of plain) {
    expect({ text, codes: codes(post({ subject: text })) }).toEqual({ text, codes: [] });
    expect({ text, codes: codes(post({ state: MERGED, owner: text, next: { by: "lead", what: text } })) }).toEqual({ text, codes: [] });
  }
});

test("an unknown state is refused as STATE_UNKNOWN", () => {
  expect(codes(post({ state: { stage: "unknown", task: "unknown" } }))).toEqual(["STATE_UNKNOWN"]);
});

test("the rendered post opens with its conclusion, then the owner and next steps that have a value, then the links (Korean)", () => {
  const title = renderOwnerPost(post({ subject: "로그인 버그", form: "title", next: { by: "auto", what: fixedNext("autoMerge", "Korean") } }), "Korean");
  expect(title.split("\n")).toEqual([
    "로그인 버그: 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.",
    "리뷰와 병합 조건이 맞으면 수퍼바이저가 병합합니다.",
    "https://example.test/pull/1",
  ]);
  const sentence = renderOwnerPost(post({ owner: "화면을 한 번 봐 주세요", next: null, reason: "검색 순서가 뒤집혀 있었습니다", links: [] }), "Korean");
  expect(sentence.split("\n")).toEqual([
    "검색 결과 정렬을 고쳤습니다. 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.",
    "검색 순서가 뒤집혀 있었습니다",
    "부탁드릴 일이 있습니다. 화면을 한 번 봐 주세요.",
  ]);
  expect(renderOwnerPost(post({ owner: null, next: null }), "Korean").split("\n")).toEqual([
    "검색 결과 정렬을 고쳤습니다. 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.",
    "https://example.test/pull/1",
  ]);
  const many = renderOwnerPost(post({ links: ["https://e.test/1", "https://e.test/2", "https://e.test/3", "https://e.test/4"] }), "Korean");
  expect(many.split("\n").at(-1)).toBe("https://e.test/1 https://e.test/2 https://e.test/3 외 1건");
});

test("the rendered post in English reads as sentences and leaves empty parts out", () => {
  const text = renderOwnerPost(post({ subject: "Search order", form: "title", next: null }), "English");
  expect(text.split("\n")).toEqual([
    "Search order: The fix passed its checks. Not merged yet.",
    "https://example.test/pull/1",
  ]);
  expect(renderOwnerPost(post({ owner: "Look at the screen.", next: null }), "English").split("\n")).toContain("There is one thing for you to do. Look at the screen.");
  expect(renderOwnerPost(post({ subject: "Fixed the search order.", next: { by: "lead", what: "Check the task." } }), "English").split("\n").slice(0, 2)).toEqual([
    "Fixed the search order. The fix passed its checks. Not merged yet.",
    "The lead takes it from here. Check the task.",
  ]);
});

test("a merged post says only that it merged, plus the exception when its task could not be read back", () => {
  for (const task of ["done", "open"] as const) {
    const state: PostState = { stage: "merged", task };
    expect(stateSentence(state, "Korean")).toBe("병합했습니다.");
    expect(stateSentence(state, "Japanese")).toBe("マージしました。");
    expect(stateSentence(state, "Chinese")).toBe("已合并。");
    expect(stateSentence(state, "English")).toBe("Merged.");
  }
  expect(stateSentence(MERGED, "Korean")).toBe("병합했습니다.");
  expect(stateSentence({ stage: "merged", task: "unknown" }, "English")).toBe("Merged. The task's completion could not be read back.");
});

test("an open lane's state is read from its own records: working, paused, or claimed without a PR", async () => {
  const state = withState();
  cleanups.push(state.done);
  const deps = depsFor(newWorld(), fakeClock(0), state.dir);
  const lane: Lane = { key: "ap-12-1", title: "t", thread: "toodo:task/12", brief: "/b.md", done: "x", openedAt: "2026-01-01T00:00:00.000Z" };
  expect((await deriveLaneState(deps, lane)).state.stage).toBe("working");
  expect((await deriveLaneState(deps, { ...lane, status: "paused" })).state.stage).toBe("paused");
  expect((await deriveLaneState(deps, { ...lane, status: "done-claimed", claim: { at: "2026-01-01T01:00:00.000Z", evidence: "e" } })).state.stage).toBe("claimed");
});


const SUMMARY = { what: "검색 결과 정렬 순서를 고쳤습니다", how: "정렬 기준을 최신순으로 바꾸고 화면에서 확인했습니다", result: "목록이 최신순으로 나오는 것을 확인했습니다" };

test("a summary renders as one line of sentences (result, what, how) right after the first line, and a post without one renders as before", () => {
  const without = renderOwnerPost(post(), "Korean").split("\n");
  const withSummary = renderOwnerPost(post({ summary: SUMMARY }), "Korean").split("\n");
  expect(withSummary).toEqual([
    String(without[0]),
    "목록이 최신순으로 나오는 것을 확인했습니다. 검색 결과 정렬 순서를 고쳤습니다. 정렬 기준을 최신순으로 바꾸고 화면에서 확인했습니다.",
    ...without.slice(1),
  ]);
  expect(without).toEqual(["검색 결과 정렬을 고쳤습니다. 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.", "검토가 끝나면 병합합니다.", "https://example.test/pull/1"]);
  expect(checkOwnerPost(post({ summary: SUMMARY }))).toEqual([]);
});

test("a summary line is checked like a slot: an execution detail, a forged label or a line past SUMMARY_MAX is refused", () => {
  expect(checkOwnerPost(post({ summary: { ...SUMMARY, how: "pytest -q 로 확인했습니다" } })).map((p) => [p.slot, p.code])).toEqual([["summary.how", "EXEC_DETAIL"]]);
  expect(codes(post({ summary: { ...SUMMARY, result: "x".repeat(SUMMARY_MAX + 1) } }))).toEqual(["TOO_LONG"]);
  expect(codes(post({ subject: "정렬을 고쳤습니다 결론: 끝났습니다" }))).toContain("LABEL_FORGED");
});

test("labelFormProblems refuses a line that starts with a slot label, bulleted or not, and passes a mid-line colon", () => {
  expect(labelFormProblems("#12 결과입니다.\n무엇을: 정렬\n어떻게: 수정\n결론: 끝").map((p) => p.code)).toEqual(["LABEL_FORGED"]);
  expect(labelFormProblems("- 결론: 끝났습니다").map((p) => p.code)).toEqual(["LABEL_FORGED"]);
  expect(labelFormProblems("정렬을 고쳤습니다.\n무엇을: 정렬").map((p) => p.code)).toEqual(["LABEL_FORGED"]);
  expect(labelFormProblems("정렬을 고쳤습니다.\n무엇: 정렬").map((p) => p.code)).toEqual(["LABEL_FORGED"]);
  expect(labelFormProblems("1. 원인\uff1a캐시").map((p) => p.code)).toEqual(["LABEL_FORGED"]);
  expect(labelFormProblems("Result: done", "reply").map((p) => [p.slot, p.code])).toEqual([["reply", "LABEL_FORGED"]]);
  expect(labelFormProblems("정렬을 고쳐서 결론: 끝났습니다라고 적었습니다")).toEqual([]);
  expect(labelFormProblems("정렬을 고쳤습니다. 원인은 캐시였습니다.")).toEqual([]);
});

test("laneSummary reads a lane's summary.md only when all three lines pass and read in the owner's language", () => {
  const root = mkdtempSync(join(tmpdir(), "lane-summary-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const out = join(root, "research", "ap-12-1");
  mkdirSync(stateDir);
  mkdirSync(out, { recursive: true });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => errors.mockRestore());
  const skipped = (): string[] => errors.mock.calls.map(([line]) => String(line));

  // A missing file gives none, silently.
  expect(laneSummary(stateDir, "ap-12-1", "Korean")).toBeUndefined();
  expect(skipped()).toEqual([]);

  const write = (text: string) => writeFileSync(join(out, LANE_SUMMARY_NAME), text);
  write(["# Summary", `What: ${SUMMARY.what}`, `- how: ${SUMMARY.how}`, "other line", `RESULT: ${SUMMARY.result}`].join("\n"));
  expect(laneSummary(stateDir, "ap-12-1", "Korean")).toEqual(SUMMARY);

  write([`what: ${SUMMARY.what}`, `how: ${SUMMARY.how}`, "result:"].join("\n"));
  expect(laneSummary(stateDir, "ap-12-1", "Korean")).toBeUndefined();
  expect(skipped().at(-1)).toBe("LANE_SUMMARY_SKIPPED ap-12-1: missing or empty result:");

  write(["what: Fixed the sort order", "how: Sorted by newest first", "result: The list shows newest first"].join("\n"));
  expect(laneSummary(stateDir, "ap-12-1", "English")).toEqual({ what: "Fixed the sort order", how: "Sorted by newest first", result: "The list shows newest first" });
  expect(laneSummary(stateDir, "ap-12-1", "Korean")).toBeUndefined();
  expect(skipped().at(-1)).toBe("LANE_SUMMARY_SKIPPED ap-12-1: what, how, result not written in the owner's language (ko)");

  write([`what: ${SUMMARY.what}`, "how: 커밋 deadbeef 를 되돌렸습니다", `result: ${SUMMARY.result}`].join("\n"));
  expect(laneSummary(stateDir, "ap-12-1", "Korean", { shas: ["deadbeef00"] })).toBeUndefined();
  expect(skipped().at(-1)).toMatch(/^LANE_SUMMARY_SKIPPED ap-12-1: summary\.how EXEC_DETAIL: /);
});

const FOLLOW_UPS = [
  { what: "검색 결과에 페이지 나누기를 추가합니다", why: "결과가 많으면 목록이 너무 길어집니다" },
  { what: "정렬 기준을 사용자가 고르게 합니다", why: "오래된 순으로 보고 싶다는 요청이 있었습니다" },
];

test("follow-up lines parse as work and reason, keep the first three, and drop malformed, leaking or foreign lines with why", () => {
  const lines = (extra: string[]) => [`what: ${SUMMARY.what}`, `how: ${SUMMARY.how}`, `result: ${SUMMARY.result}`, ...extra].join("\n");
  const valid = FOLLOW_UPS.map((f, i) => `${i ? "- Follow-up" : "follow-up"}: ${f.what} | ${f.why}`);
  expect(parseLaneFollowUps(lines(valid), "Korean")).toEqual({ followUps: FOLLOW_UPS, dropped: [] });

  const four = [...valid, ...valid].map((l) => l.replace(/^- /, ""));
  const kept = parseLaneFollowUps(lines(four), "Korean");
  expect(kept.followUps).toHaveLength(FOLLOW_UPS_MAX);
  expect(kept.dropped).toEqual([expect.stringMatching(/is past the first 3$/)]);

  const bad = parseLaneFollowUps(lines([
    "follow-up: 이유 없이 할 일만 적었습니다",
    "follow-up: 커밋 deadbeef 를 되돌립니다 | 회귀가 있었습니다",
    "follow-up: Add paging to the results | The list gets long",
  ]), "Korean", { shas: ["deadbeef00"] });
  expect(bad.followUps).toEqual([]);
  expect(bad.dropped).toEqual([
    "\"이유 없이 할 일만 적었습니다\" is not <work> | <why>",
    expect.stringMatching(/^follow-up\.what EXEC_DETAIL: /),
    "\"Add paging to the results | The list gets long\" not written in the owner's language (ko)",
  ]);
  // The summary and the follow-ups are read independently: a bad follow-up never drops the summary, nor the reverse.
  expect(parseLaneSummary(lines(["follow-up: 형식이 틀렸습니다"]), "Korean")).toEqual({ summary: SUMMARY });
  expect(parseLaneFollowUps(valid.join("\n"), "Korean").followUps).toEqual(FOLLOW_UPS);
});

test("a post's follow-ups are checked like slots: more than three is TOO_MANY, and the heading in a slot is a forged label", () => {
  expect(checkOwnerPost(post({ followUps: FOLLOW_UPS }))).toEqual([]);
  expect(codes(post({ followUps: [...FOLLOW_UPS, ...FOLLOW_UPS] }))).toEqual(["TOO_MANY"]);
  expect(checkOwnerPost(post({ followUps: [{ ...FOLLOW_UPS[0]!, why: "후속 작업 제안: 하나 더" }] })).map((p) => [p.slot, p.code])).toEqual([["followUp.1.why", "LABEL_FORGED"]]);
  expect(codes(post({ owner: "Suggested follow-up work: more" }))).toContain("LABEL_FORGED");
});

test("follow-ups render under their intro line after the owner and next steps and before the links, in the owner's language", () => {
  const without = renderOwnerPost(post(), "Korean").split("\n");
  expect(renderOwnerPost(post({ followUps: FOLLOW_UPS }), "Korean").split("\n")).toEqual([
    ...without.slice(0, -1),
    "이어서 하면 좋을 일을 제안합니다.",
    "1. 검색 결과에 페이지 나누기를 추가합니다. 결과가 많으면 목록이 너무 길어집니다.",
    "2. 정렬 기준을 사용자가 고르게 합니다. 오래된 순으로 보고 싶다는 요청이 있었습니다.",
    String(without.at(-1)),
  ]);
  expect(renderOwnerPost(post({ followUps: [{ what: "Add paging", why: "The list gets long" }], links: [] }), "English").split("\n").slice(-2))
    .toEqual(["Here is follow-up work worth doing next.", "1. Add paging. The list gets long."]);
});

/** The slot labels the post once drew, in every language: none may show in a rendered post. */
const OLD_LABELS = [
  "무엇을", "어떻게", "결론", "오너 할 일", "리드 할 일", "작업 담당 할 일", "자동 처리 할 일", "후속 작업 제안", "결과 보기", "이유",
  "やったこと", "やり方", "結論", "オーナーのやること", "リードのやること", "後続作業の提案", "結果を見る", "理由",
  "做了什么", "怎么做", "结论", "所有者待办", "负责人待办", "后续工作建议", "查看结果", "原因",
  "What", "How", "Result", "Owner to do", "Lead to do", "Lane to do", "Automatic", "Suggested follow-up work", "See the result", "why",
];

test("a full Korean post reads as sentences, line by line, with no slot label", () => {
  const lines = renderOwnerPost(post({
    summary: SUMMARY, reason: "검색 순서가 뒤집혀 있었습니다", owner: "화면을 한 번 봐 주세요", next: { by: "lead", what: "작업 완료 기록을 확인해 주세요" },
    followUps: FOLLOW_UPS, links: ["https://example.test/pull/1", "https://example.test/pull/2"],
  }), "Korean").split("\n");
  expect(lines).toEqual([
    "검색 결과 정렬을 고쳤습니다. 수정안이 자동 검사를 통과했습니다. 아직 병합 전입니다.",
    "목록이 최신순으로 나오는 것을 확인했습니다. 검색 결과 정렬 순서를 고쳤습니다. 정렬 기준을 최신순으로 바꾸고 화면에서 확인했습니다.",
    "검색 순서가 뒤집혀 있었습니다",
    "부탁드릴 일이 있습니다. 화면을 한 번 봐 주세요.",
    "이어서 리드가 맡습니다. 작업 완료 기록을 확인해 주세요.",
    "이어서 하면 좋을 일을 제안합니다.",
    "1. 검색 결과에 페이지 나누기를 추가합니다. 결과가 많으면 목록이 너무 길어집니다.",
    "2. 정렬 기준을 사용자가 고르게 합니다. 오래된 순으로 보고 싶다는 요청이 있었습니다.",
    "https://example.test/pull/1 https://example.test/pull/2",
  ]);
  for (const line of lines) for (const label of OLD_LABELS) expect({ line, label, found: line.includes(`${label}:`) || line.includes(`(${label}:`) }).toEqual({ line, label, found: false });
});

test("a full English post reads as sentences, line by line, with no slot label", () => {
  const lines = renderOwnerPost(post({
    subject: "Fixed the search order.",
    summary: { what: "Fixed the sort order", how: "Sorted by newest first and checked the screen", result: "The list shows newest first" },
    reason: "The order was reversed", owner: "Look at the screen", next: { by: "lead", what: "Check the task" },
    followUps: [{ what: "Add paging", why: "The list gets long" }], links: ["https://example.test/pull/1", "https://example.test/pull/2"],
  }), "English").split("\n");
  expect(lines).toEqual([
    "Fixed the search order. The fix passed its checks. Not merged yet.",
    "The list shows newest first. Fixed the sort order. Sorted by newest first and checked the screen.",
    "The order was reversed",
    "There is one thing for you to do. Look at the screen.",
    "The lead takes it from here. Check the task.",
    "Here is follow-up work worth doing next.",
    "1. Add paging. The list gets long.",
    "https://example.test/pull/1 https://example.test/pull/2",
  ]);
  for (const line of lines) for (const label of OLD_LABELS) expect({ line, label, found: line.includes(`${label}:`) || line.includes(`(${label}:`) }).toEqual({ line, label, found: false });
});

test("the finished-task line names the task as #N in Korean or English, with its title on one line when it has one", () => {
  expect(taskFinishedText(951, "Ship the\n  chat notice", "done", "ko")).toBe("#951 작업이 끝났습니다: Ship the chat notice");
  expect(taskFinishedText(951, "Ship the chat notice", "done", "en")).toBe("#951 has been finished: Ship the chat notice");
  expect(taskFinishedText(951, "Drop it", "not-adopted", "Korean")).toBe("#951 작업은 채택되지 않고 마무리되었습니다: Drop it");
  expect(taskFinishedText(951, "Drop it", "not-adopted", "English")).toBe("#951 was closed without being adopted: Drop it");
  // No title (or a blank one) leaves the number alone; a language Dori has no line for reads English.
  expect(taskFinishedText(951, undefined, "done", "ko")).toBe("#951 작업이 끝났습니다");
  expect(taskFinishedText(951, "  ", "done", "ja")).toBe("#951 has been finished");
  expect(taskFinishedText(951, "x".repeat(SLOT_MAX + 50), "done", "en")).toBe(`#951 has been finished: ${"x".repeat(SLOT_MAX)}`);
});

test("leakProblems refuses a stored secret value without printing it", () => {
  addKnownSecrets(["dori-test-throwaway-123"]);
  const problems = leakProblems("the value is dori-test-throwaway-123 ok");
  expect(problems.map((p) => p.code)).toContain("SECRET");
  expect(JSON.stringify(problems)).not.toContain("dori-test-throwaway-123");
  expect(problemText(problems)).not.toContain("dori-test-throwaway-123");
});

test("checkOwnerPost refuses a credential in a summary line", () => {
  const token = "ghp_" + "a".repeat(30);
  const problems = checkOwnerPost(post({ summary: { what: "검색을 고쳤습니다", how: "정렬 기준을 바꿨습니다", result: `토큰은 ${token} 입니다` } }));
  expect(problems.some((p) => p.code === "SECRET" && p.slot === "summary.result")).toBe(true);
  expect(JSON.stringify(problems)).not.toContain(token);
});
