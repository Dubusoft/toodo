import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_AUTOPILOT, type ToodoTask } from "../src/autopilot.ts";
import { contractVersion, type Plan, planTask, snapshotGuidelines, taskContract, taskRepo, validBranch } from "../src/autopilot-plan.ts";
import type { RepoFacts } from "../src/repo-facts.ts";
import { doneSyntaxErrors, parseSignal } from "../src/signals.ts";
import { ToodoClient, type ToodoFetch, type ToodoGuideline, ToodoUnreadable } from "../src/toodo-client.ts";

const WS = 7;

const task = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: WS, title: `task ${id}`, description: `## Purpose\ndo ${id}\n\n## Background\nwhy ${id}`, status: "planned", resolution: null,
  dependsOn: [], refs: ["owner:discord:c/m", "repo:Dubusoft/dori-mode"], criteria: [{ text: "tests pass", kind: "manual" }],
  wait: null, autopilot: true, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});

const rule: ToodoGuideline = { id: 2, workspaceId: WS, kind: "rule", effect: "unrated", body: "Write reports in Korean.", updatedAt: 100 };
const memory: ToodoGuideline = { id: 1, workspaceId: WS, kind: "memory", effect: "unrated", body: "CI runs the typecheck only.", updatedAt: 90 };

type Over = { tasks?: ToodoTask[]; guidelines?: ToodoGuideline[]; mergeBase?: string; workspaceRepository?: string | null; reportFile?: string; repoFacts?: RepoFacts };
const plan = (t: ToodoTask, over: Over = {}): Plan => planTask({
  task: t, tasks: new Map((over.tasks ?? [t]).map((x) => [x.id, x])), guidelines: over.guidelines ?? [rule, memory],
  config: { mergeBase: over.mergeBase ?? DEFAULT_AUTOPILOT.mergeBase },
  workspaceRepository: over.workspaceRepository === undefined ? "dubusoft/dori-mode" : over.workspaceRepository,
  ...(over.reportFile === undefined ? {} : { reportFile: over.reportFile }),
  ...(over.repoFacts === undefined ? {} : { repoFacts: over.repoFacts }),
});
const REPORT = "/home/u/.dori/research/ap-1-1/report.md";

const ready = (p: Plan) => {
  if (p.kind !== "ready") throw new Error(`expected ready, got review ${p.reasons.join(", ")}`);
  return p;
};
const reasons = (p: Plan) => (p.kind === "review" ? p.reasons : []);

// Contract

test("a task naming only its repo gets the defaults: base mergeBase, branch autopilot/<id>, mode ulw, Done pr <repo> <branch>", () => {
  const { contract } = ready(plan(task(958)));
  expect(contract).toMatchObject({
    taskId: 958, repo: "dubusoft/dori-mode", base: "dev", branch: "autopilot/958", done: "pr dubusoft/dori-mode autopilot/958", mode: "ulw", approvedVersion: null,
  });
  expect(contract.model).toBeUndefined();
  expect(parseSignal(contract.done)).toEqual({ kind: "pr", repo: "dubusoft/dori-mode", branch: "autopilot/958" });
});

test("base, branch, mode and model refs set the contract", () => {
  const t = task(958, { refs: ["repo:dubusoft/dori-mode", "base:main", "branch:feat/autopilot-contract-958", "mode:mass-ulw", "model:anthropic/claude-x"] });
  const { contract } = ready(plan(t, { mergeBase: "main" }));
  expect(contract).toMatchObject({ base: "main", branch: "feat/autopilot-contract-958", done: "pr dubusoft/dori-mode feat/autopilot-contract-958", mode: "mass-ulw", model: "anthropic/claude-x" });
});

test("without a mode: ref the mode is judged from the content: investigation or wide work runs mass-ulw, contained work ulw", () => {
  const mode = (over: Partial<ToodoTask>) => ready(plan(task(958, over))).contract;
  // A contained fix with no investigation, wide-scope or staged signal stays ulw.
  expect(mode({ title: "Chat: the mute toggle shows late", description: "Show the toggle state as soon as it changes." }))
    .toMatchObject({ mode: "ulw", modeReason: "judged from the task: no investigation, wide-scope or staged signal" });
  // 2FA is not a staged ask.
  expect(mode({ title: "로그인 2단계 인증 문구 수정" })).toMatchObject({ mode: "ulw" });
  // A staged ask (investigate, then fix) reaches mass-ulw on its own, the usual investigate-first line included.
  expect(mode({ title: "Chat: the mute toggle shows late", description: "Investigate first; fix only if needed, otherwise conclude as not_adopted." }))
    .toMatchObject({ mode: "mass-ulw", modeReason: "judged from the task: staged work (\"Investigate first\")" });
  expect(mode({ title: "채팅 음소거 지연", description: "먼저 조사하고 원인에 맞게 수정" }))
    .toMatchObject({ mode: "mass-ulw", modeReason: "judged from the task: staged work (\"먼저 조사\")" });
  expect(mode({ title: "Chat mute lag", description: "Investigate, then fix the toggle." })).toMatchObject({ mode: "mass-ulw" });
  expect(mode({ title: "Relay usage 점검: requests vs limits" }))
    .toMatchObject({ mode: "mass-ulw", modeReason: "judged from the task: title names an investigation (\"점검\")" });
  // The in_review status is not a review to do.
  expect(mode({ title: "읽기 전용 RPC가 검토 대기 알림을 삼킴" })).toMatchObject({ mode: "ulw" });
  // One weak signal is not enough; two are.
  expect(mode({ description: "Measure first." })).toMatchObject({ mode: "ulw" });
  const five = Array.from({ length: 5 }, (_, i) => ({ text: `criterion ${i}`, kind: "manual" as const }));
  expect(mode({ description: "Split it across repos.", criteria: five }))
    .toMatchObject({ mode: "mass-ulw", modeReason: "judged from the task: wide scope (\"across repos\"), 5 criteria" });
});

test("a mode: ref wins over the judged mode either way", () => {
  const investigation = { title: "Relay usage 점검", description: "Rank them and recommend one." };
  expect(ready(plan(task(958, { ...investigation, refs: [...task(958).refs, "mode:ulw"] }))).contract)
    .toMatchObject({ mode: "ulw", modeReason: "mode:ulw ref" });
  expect(ready(plan(task(958, { refs: [...task(958).refs, "mode:mass-ulw"] }))).contract)
    .toMatchObject({ mode: "mass-ulw", modeReason: "mode:mass-ulw ref" });
});

test("a machine: ref pins the contract and the brief to that machine; without one the contract names none", () => {
  const pinned = ready(plan(task(1951, { refs: ["owner:discord:c/m", "machine:home-server"] }), { workspaceRepository: null, reportFile: REPORT }));
  expect(pinned.contract).toMatchObject({ repo: null, machine: "home-server" });
  expect(pinned.brief).toContain("- 실행 머신 home-server");
  expect(pinned.brief).not.toContain("- machine:home-server");
  expect(ready(plan(task(1))).contract.machine).toBeUndefined();
  expect(contractVersion(task(1, { refs: [...task(1).refs, "machine:home-server"] }))).not.toBe(contractVersion(task(1)));
});

test("the guideline snapshot keeps the task workspace's guidelines by id and its hash follows their content", () => {
  const other: ToodoGuideline = { ...rule, id: 3, workspaceId: 9 };
  const { contract } = ready(plan(task(1), { guidelines: [rule, other, memory] }));
  expect(contract.guidelines.guidelines.map((g) => g.id)).toEqual([1, 2]);
  expect(contract.guidelines.hash).toBe(snapshotGuidelines(WS, [memory, rule]).hash);
  expect(snapshotGuidelines(WS, [memory, { ...rule, body: "changed", updatedAt: 101 }]).hash).not.toBe(contract.guidelines.hash);
});

// Repo from the workspace, or none

test("a task without a repo ref takes the workspace's GitHub repository, as owner/name or a github.com URL", () => {
  for (const ws of ["Dubusoft/Toodo", "https://github.com/dubusoft/toodo.git", "git@github.com:Dubusoft/toodo"]) {
    expect(ready(plan(task(1, { refs: ["owner:discord:c/m"] }), { workspaceRepository: ws, reportFile: REPORT })).contract)
      .toMatchObject({ repo: "dubusoft/toodo", branch: "autopilot/1", done: "pr dubusoft/toodo autopilot/1" });
  }
  expect(reasons(plan(task(1), { workspaceRepository: "dubusoft/toodo" }))).toEqual(["repo-mismatch"]);
});

test("a task with no repo anywhere runs repo-less: no branch, its report file as Done, the report deliverable in its brief", () => {
  for (const ws of [null, "", "discord:tasks", "/data/repos/x"]) {
    const { contract, brief } = ready(plan(task(1, { refs: ["owner:discord:c/m"] }), { workspaceRepository: ws, reportFile: REPORT }));
    expect(contract).toMatchObject({ repo: null, branch: null, base: "dev", done: `file "${REPORT}"` });
    expect(parseSignal(contract.done)).toEqual({ kind: "file", path: REPORT });
    expect(brief).toContain("DORI_LANE_OUT/report.md");
    expect(brief).not.toContain("PR을 연다");
  }
  expect(reasons(plan(task(1, { refs: ["owner:discord:c/m"] }), { workspaceRepository: "discord:tasks" }))).toEqual(["repo-missing"]);
});

test("the workspace repository moves the version of a task without a repo ref only", () => {
  const withRef = task(1);
  expect(contractVersion(withRef, "a/b")).toBe(contractVersion(withRef));
  const without = task(1, { refs: ["owner:discord:c/m"] });
  expect(contractVersion(without, "a/b")).not.toBe(contractVersion(without));
  expect(contractVersion(without, "discord:x")).toBe(contractVersion(without, null));
});

// Review

test("a repo: ref matching the workspace's repository in any case changes nothing", () => {
  const { contract } = ready(plan(task(1, { refs: ["owner:discord:c/m", "repo:A/b", "repo:a/B"] }), { workspaceRepository: "https://github.com/a/B" }));
  expect(contract).toMatchObject({ repo: "a/b", done: "pr a/b autopilot/1" });
});

test("a repo: ref naming another repo, or any repo: ref without a workspace repository, goes to review repo-mismatch", () => {
  expect(reasons(plan(task(1, { refs: ["repo:a/c"] }), { workspaceRepository: "a/b" }))).toEqual(["repo-mismatch"]);
  expect(reasons(plan(task(1, { refs: ["repo:a/b", "repo:a/c"] }), { workspaceRepository: "a/b" }))).toEqual(["repo-mismatch"]);
  for (const ws of [null, "discord:tasks"]) {
    expect(reasons(plan(task(1, { refs: ["repo:a/b"] }), { workspaceRepository: ws, reportFile: REPORT }))).toEqual(["repo-mismatch"]);
    expect(reasons(plan(task(1, { refs: ["repo:a/b"] }), { workspaceRepository: ws }))).toEqual(["repo-mismatch"]);
  }
  expect(reasons(plan(task(1, { refs: ["repo:a/c", "repo:not a repo"] }), { workspaceRepository: "a/b" }))).toEqual(["repo-mismatch", "ref-invalid"]);
});

test("no repo, a malformed repo, branch or mode, or two different branches go to review", () => {
  expect(reasons(plan(task(1, { refs: ["owner:discord:c/m"] }), { workspaceRepository: null }))).toEqual(["repo-missing"]);
  expect(reasons(plan(task(1, { refs: ["repo:not a repo"] })))).toEqual(["ref-invalid"]);
  expect(reasons(plan(task(1, { refs: ["branch:bad..name"] })))).toEqual(["ref-invalid"]);
  expect(reasons(plan(task(1, { refs: ["branch:dev"] })))).toEqual(["ref-invalid"]);
  expect(reasons(plan(task(1, { refs: ["mode:fast"] })))).toEqual(["ref-invalid"]);
  expect(reasons(plan(task(1, { refs: ["branch:x", "branch:y"] })))).toEqual(["ref-conflict"]);
  expect(reasons(plan(task(1, { refs: ["machine:not a label"] })))).toEqual(["ref-invalid"]);
  expect(reasons(plan(task(1, { refs: ["machine:mac-mini", "machine:home-server"] })))).toEqual(["ref-conflict"]);
  expect(reasons(plan(task(1, { refs: ["oracle:bogus"] })))).toEqual(["ref-invalid"]);
  expect(reasons(plan(task(1, { refs: ["oracle:required", "oracle:none"] })))).toEqual(["ref-conflict"]);
});

test("a deployment branch as base goes to review base-not-allowed", () => {
  expect(reasons(plan(task(1, { refs: ["base:main"] })))).toEqual(["base-not-allowed"]);
});

const facts = (over: Partial<RepoFacts> = {}): RepoFacts =>
  ({ repo: "dubusoft/dori-mode", defaultBranch: "main", mergeBase: "dev", hasMergeBase: true, hasCi: true, ...over });

test("a feature base is allowed: the lane starts from it, opens its PR into it, and the owner merges it", () => {
  const { contract, brief } = ready(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "base:feature/x"] }), { repoFacts: facts() }));
  expect(contract).toMatchObject({ base: "feature/x", branch: "autopilot/1" });
  expect(brief).toContain("- 저장소 dubusoft/dori-mode. 수정할 것이 있으면 origin/feature/x에서 브랜치 autopilot/1를 만들어 feature/x 브랜치로 PR을 연다. PR 전에 origin/feature/x 위로 리베이스한다. 수정할 것이 없으면 아래 not-adopted 또는 보고서 경로로 끝낸다.");
  expect(brief).toContain("- 이 태스크의 대상 브랜치는 feature/x다(base:feature/x). 푸터 규칙이 dev 브랜치를 말하면 이 레인에서는 feature/x 브랜치를 뜻한다. 슈퍼바이저는 dev 브랜치로 가는 PR만 머지하므로 이 PR은 오너가 머지한다: PR을 열고 done을 보고한다.");
  expect(brief).not.toContain("브랜치가 없어");
});

test("deployment branches are refused as base, including a default branch whose name is one", () => {
  for (const base of ["main", "master", "release/1.2", "production", "Prod", "release-2", "releases/3", "stable"]) {
    expect(reasons(plan(task(1, { refs: ["repo:dubusoft/dori-mode", `base:${base}`] }), { repoFacts: facts() }))).toEqual(["base-not-allowed"]);
  }
  expect(reasons(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "base:main"] }), { repoFacts: facts({ defaultBranch: "main", hasMergeBase: true }) }))).toEqual(["base-not-allowed"]);
});

test("an integration branch named develop is a feature base whether or not it is the default branch", () => {
  const noMergeBase = ready(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "base:develop"] }), { repoFacts: facts({ defaultBranch: "main", hasMergeBase: false }) }));
  expect(noMergeBase.contract.base).toBe("develop");
  expect(noMergeBase.brief).toContain("- 이 태스크의 대상 브랜치는 develop다(base:develop).");
  const asDefault = ready(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "base:develop"] }), { repoFacts: facts({ defaultBranch: "develop", hasMergeBase: true }) }));
  expect(asDefault.contract.base).toBe("develop");
});

test("a branch equal to the chosen feature base is ref-invalid", () => {
  expect(reasons(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "base:feature/x", "branch:feature/x"] }), { repoFacts: facts() }))).toEqual(["ref-invalid"]);
});

test("without repo facts a feature base is allowed and main is refused", () => {
  expect(ready(plan(task(1, { refs: ["base:feature/x"] }))).contract.base).toBe("feature/x");
  expect(reasons(plan(task(1, { refs: ["base:main"] })))).toEqual(["base-not-allowed"]);
});

test("a repo without the merge base runs on its default branch and the brief says so; base: must then name that branch", () => {
  const { contract, brief } = ready(plan(task(1), { repoFacts: facts({ hasMergeBase: false }) }));
  expect(contract).toMatchObject({ base: "main", ci: true });
  expect(brief).toContain("- 저장소 dubusoft/dori-mode. 수정할 것이 있으면 origin/main에서 브랜치 autopilot/1를 만들어 main 브랜치로 PR을 연다. PR 전에 origin/main 위로 리베이스한다. 수정할 것이 없으면 아래 not-adopted 또는 보고서 경로로 끝낸다.");
  expect(brief).toContain("- 이 저장소에는 dev 브랜치가 없어 기본 브랜치(main)를 쓴다.");
  expect(brief).not.toContain("CI 워크플로");
  expect(reasons(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "base:dev"] }), { repoFacts: facts({ hasMergeBase: false }) }))).toEqual(["base-not-allowed"]);
  expect(reasons(plan(task(1, { refs: ["repo:dubusoft/dori-mode", "branch:main"] }), { repoFacts: facts({ hasMergeBase: false }) }))).toEqual(["ref-invalid"]);
});

test("a repo without CI records ci false and its brief tells the lane an open PR is enough and not to add CI", () => {
  const { contract, brief } = ready(plan(task(1), { repoFacts: facts({ hasCi: false }) }));
  expect(contract).toMatchObject({ base: "dev", ci: false });
  expect(brief).toContain("- 이 저장소에는 CI 워크플로가 없어 PR에 체크가 붙지 않는다.");
  expect(brief).not.toContain("브랜치가 없어");
});

test("without repo facts the contract keeps the configured base and names no CI state", () => {
  const { contract, brief } = ready(plan(task(1)));
  expect(contract.base).toBe("dev");
  expect("ci" in contract).toBe(false);
  expect(brief).not.toContain("CI 워크플로");
  expect(brief).not.toContain("브랜치가 없어");
});

test("taskRepo is the workspace's GitHub repository, else undefined", () => {
  expect(taskRepo("https://github.com/A/B.git")).toBe("a/b");
  expect(taskRepo("discord:tasks")).toBeUndefined();
  expect(taskRepo(null)).toBeUndefined();
});

test("an approval binds to its version: it holds while the content does and is stale once the scope changes", () => {
  const t = task(1);
  const version = contractVersion(t);
  const approved = { ...t, refs: [...t.refs, `approved:${version}`] };
  expect(ready(plan(approved)).contract.approvedVersion).toBe(version);
  expect(contractVersion({ ...approved, refs: [...approved.refs, "lane:ap-1-1"], status: "in_progress" })).toBe(version);
  const rescoped = { ...approved, criteria: [...t.criteria, { text: "docs updated", kind: "manual" }] };
  expect(contractVersion(rescoped)).not.toBe(version);
  expect(plan(rescoped)).toEqual({ kind: "review", taskId: 1, version: contractVersion(rescoped), reasons: ["approval-stale"] });
});

test("validBranch follows git's branch name rules", () => {
  for (const ok of ["feat/x", "autopilot/958", "a.b-c_d"]) expect(validBranch(ok)).toBe(true);
  for (const bad of ["", "-x", "a..b", "a b", "a~1", "x.lock", "x/", "/x", "a//b", "a/.b", "a@{1", "a:b", "x."]) expect(validBranch(bad)).toBe(false);
});

test("the snapshot and the brief leave out memories rated no_effect or harmful and keep helped ones", () => {
  const helped: ToodoGuideline = { ...memory, id: 4, effect: "helped", body: "Helped memory." };
  const noEffect: ToodoGuideline = { ...memory, id: 5, effect: "no_effect", body: "No-effect memory." };
  const harmful: ToodoGuideline = { ...memory, id: 6, effect: "harmful", body: "Harmful memory." };
  const { contract, brief } = ready(plan(task(1), { guidelines: [rule, memory, helped, noEffect, harmful] }));
  expect(contract.guidelines.guidelines.map((g) => g.id)).toEqual([1, 2, 4]);
  expect(brief).toContain("- Helped memory.");
  expect(brief).not.toContain("No-effect memory.");
  expect(brief).not.toContain("Harmful memory.");
  expect(snapshotGuidelines(WS, [memory]).hash).not.toBe(snapshotGuidelines(WS, [{ ...memory, effect: "helped" }]).hash);
});

// Template brief

test("the brief carries the title, description, criteria, dependencies, refs, guidelines and contract, without the lane footer", () => {
  const dep = task(5, { title: "prerequisite", status: "done", resolution: "merged" });
  const t = task(958, {
    title: "Execution contract", dependsOn: [5], refs: ["owner:discord:c/m", "repo:dubusoft/dori-mode", "branch:feat/x", "see:#12"],
    criteria: [{ text: "tests pass", kind: "manual" }, { text: "health", kind: "url", target: "https://x.test/health" }],
  });
  const { brief, contract } = ready(plan(t, { tasks: [dep, t] }));
  expect(brief).toBe([
    "# Execution contract (Toodo #958)",
    "",
    "## Purpose\ndo 958\n\n## Background\nwhy 958",
    "",
    "## 완료 기준",
    "- tests pass (manual)",
    "- health (url: https://x.test/health)",
    "",
    "## 의존성",
    "- #5 prerequisite (done, merged)",
    "",
    "## 참조",
    "- owner:discord:c/m",
    "- see:#12",
    "",
    "## 워크스페이스 가이드라인",
    "규칙은 모두 따른다.",
    "",
    "### 규칙",
    "- Write reports in Korean.",
    "",
    "### 메모",
    "- CI runs the typecheck only.",
    "",
    "## 실행 계약",
    "- 저장소 dubusoft/dori-mode. 수정할 것이 있으면 origin/dev에서 브랜치 feat/x를 만들어 dev 브랜치로 PR을 연다. PR 전에 origin/dev 위로 리베이스한다. 수정할 것이 없으면 아래 not-adopted 또는 보고서 경로로 끝낸다.",
    "- PR 없이 끝나는 일(보고서·조사 등)을 다 했으면 PR을 열지 않고 브랜치도 푸시하지 않는다. DORI_LANE_OUT/report.md에 완료 기준마다 기준 문구를 그대로 목록 항목이나 제목으로 쓰고 바로 뒤에 결과와 근거(링크, 파일, 확인한 내용)를 붙인 뒤 done을 보고한다. 그 파일이 있고 feat/x에서 연 PR이 없으면 레인은 Done의 PR 대신 그 보고서로 닫히고, 태스크는 근거가 있는 기준만 체크되어 모든 기준에 근거가 있을 때 완료(completed)된다. 근거가 없는 기준은 체크되지 않고 리드에게 남는다. 이때 not-adopted.md는 쓰지 않는다.",
    "- 조사 결과 수정할 것이 없거나 채택하지 않기로 했으면(not adopted) PR을 열지 않고 브랜치도 푸시하지 않는다. DORI_LANE_OUT/not-adopted.md에 결론과 근거(확인한 내용, 파일, 링크)를 쓰고 done을 보고한다. 그 파일이 있고 feat/x에서 연 PR이 없으면 레인은 Done의 PR 대신 그 결론으로 닫히고 태스크는 not_adopted로 마무리된다(report.md가 함께 있어도 not_adopted).",
    "- Done = pr dubusoft/dori-mode feat/x",
    "- 모드 ulw (judged from the task: no investigation, wide-scope or staged signal)",
    `- 계약 버전 ${contract.version}, 가이드라인 스냅샷 ${contract.guidelines.hash}`,
    "",
  ].join("\n"));
  expect(brief).not.toContain("Lane footer");
});

test("a task that needs its oracle gets the oracle bullet in its contract; a plain task does not", () => {
  const { brief, contract } = ready(plan(task(1, { description: "Regenerate the monthly report." })));
  expect(contract.oracle).toBe('judged from the task: "Regenerate"');
  const line = brief.split("\n").find((l) => l.startsWith("- 기준 구현이 명세다"));
  expect(line).toEndWith('(judged from the task: "Regenerate")');
  expect(brief.indexOf(line!)).toBeLessThan(brief.indexOf("- Done = "));
  const plain = ready(plan(task(1)));
  expect(plain.contract.oracle).toBeUndefined();
  expect(plain.brief).not.toContain("기준 구현이 명세다");
});

test("a blog-post task gets the narrative bullet in its contract; a plain task does not", () => {
  const { brief, contract } = ready(plan(task(1, { refs: [...task(1).refs, "blog:post"] })));
  expect(contract.blog).toBe("blog:post ref");
  const line = brief.split("\n").find((l) => l.startsWith("- 블로그 글은 오너가 실제로 겪은 일에서 쓴다"));
  expect(line).toContain("겪은 일 -> 문제 -> 해결 -> 배운 점");
  expect(line).toEndWith("(blog:post ref)");
  expect(brief.indexOf(line!)).toBeLessThan(brief.indexOf("- Done = "));
  const plain = ready(plan(task(1)));
  expect(plain.contract.blog).toBeUndefined();
  expect(plain.brief).not.toContain("겪은 일 -> 문제");
});

test("a brief without dependencies, other refs or guidelines leaves those sections out", () => {
  const { brief } = ready(plan(task(1, { refs: [] }), { guidelines: [] }));
  expect(brief).not.toContain("## 의존성");
  expect(brief).not.toContain("## 참조");
  expect(brief).not.toContain("## 워크스페이스 가이드라인");
});

// Toodo guidelines read

let dir: string;
let tokenFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dori-autopilot-plan-"));
  tokenFile = join(dir, "web-token");
  writeFileSync(tokenFile, "tok-1\n");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("guidelines posts list_guidelines with the workspace id and returns the guidelines", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const fetch: ToodoFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body as string) });
    return json(200, [{ ...rule, createdAt: 50 }]);
  };
  expect(await new ToodoClient({ url: "http://toodo.test/", tokenFile }, { fetch }).guidelines(WS)).toEqual([rule]);
  expect(calls).toEqual([{ url: "http://toodo.test/api/rpc/list_guidelines", body: { workspaceId: WS } }]);
});

test("workspaceRepository posts get_workspace with the id and returns its repository, null when absent or unknown", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const replies = [json(200, { id: WS, name: "w", repository: "Dubusoft/toodo" }), json(200, { id: WS, name: "w", repository: null }), json(404, { error: "x" })];
  const fetch: ToodoFetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body as string) }); return replies.shift()!; };
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch });
  expect([await client.workspaceRepository(WS), await client.workspaceRepository(WS), await client.workspaceRepository(WS)]).toEqual(["Dubusoft/toodo", null, null]);
  expect(calls[0]).toEqual({ url: "http://toodo.test/api/rpc/get_workspace", body: { id: WS } });
  const bad = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, { repository: 5 }) });
  expect(await bad.workspaceRepository(WS).catch((e: unknown) => e)).toBeInstanceOf(ToodoUnreadable);
});

test("a guideline without an effect reads as unrated", async () => {
  const { effect: _effect, ...old } = rule;
  const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, [old]) });
  expect(await client.guidelines(WS)).toEqual([rule]);
});

test("a guideline of an unknown kind or effect or a reply that is not a list is ToodoUnreadable", async () => {
  for (const reply of [[{ ...rule, kind: "note" }], [{ ...rule, effect: "great" }], { error: "x" }]) {
    const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch: async () => json(200, reply) });
    expect(await client.guidelines(WS).catch((e: unknown) => e)).toBeInstanceOf(ToodoUnreadable);
  }
});

// Task lanes (dori launch --task): the contract without the autopilot-only checks, and the policy from refs only
const lanePlan = (t: ToodoTask, over: Over = {}, options: Omit<Parameters<typeof taskContract>[1], "autopilot"> = {}): Plan => taskContract({
  task: t, tasks: new Map([[t.id, t]]), guidelines: [], config: { mergeBase: DEFAULT_AUTOPILOT.mergeBase },
  workspaceRepository: over.workspaceRepository === undefined ? "dubusoft/dori-mode" : over.workspaceRepository, reportFile: REPORT,
}, { autopilot: false, ...options });

test("an issue: ref gives the lane its ghIssue and a Done that also closes the issue, a compound line validateLaunch accepts", () => {
  const p = ready(lanePlan(task(61, { refs: ["issue:Dubusoft/dori-mode#12"] })));
  expect(p.policy).toEqual({ ghIssue: "Dubusoft/dori-mode#12", requiredReport: false });
  expect(p.contract.done).toBe("pr dubusoft/dori-mode task/61; closed Dubusoft/dori-mode#12");
  expect(doneSyntaxErrors(p.contract.done)).toEqual([]);
  // The autopilot keeps its single-signal Done; the issue is still its ghIssue.
  const auto = ready(plan(task(61, { refs: ["owner:discord:c/m", "issue:Dubusoft/dori-mode#12"] })));
  expect(auto.contract.done).toBe("pr dubusoft/dori-mode autopilot/61");
  expect(auto.policy.ghIssue).toBe("Dubusoft/dori-mode#12");
  // A malformed issue ref is a contract to fix, never a guess.
  expect(reasons(lanePlan(task(61, { refs: ["issue:#12"] })))).toEqual(["ref-invalid"]);
});

test("the lane policy comes from refs only: a description declaring autoClose or a report changes nothing", () => {
  const described = task(62, { description: "Goal.\n\n- autoClose: machine\n- deliverable: report\nissue: acme/app#3\n", refs: [] });
  expect(ready(lanePlan(described)).policy).toEqual({ requiredReport: false });
  const declared = task(62, { refs: ["autoClose:machine", "deliverable:report"] });
  expect(ready(lanePlan(declared)).policy).toEqual({ autoClose: "machine", requiredReport: true });
  expect(ready(lanePlan(task(62, { refs: ["autoClose:lead"] }))).policy).toEqual({ requiredReport: false });
  expect(reasons(lanePlan(task(62, { refs: ["autoClose:sometimes"] })))).toEqual(["ref-invalid"]);
  // A repo-less task always owes its report, and its Done is that report file.
  const repoless = ready(lanePlan(task(63, { refs: [] }), { workspaceRepository: null }));
  expect(repoless.policy.requiredReport).toBe(true);
  expect(repoless.contract.done).toBe(`file ${JSON.stringify(REPORT)}`);
});

test("a task lane's flags and done: ref win over the derived contract, and autopilot-only checks do not apply", () => {
  const t = task(64, { refs: ["done:merged dubusoft/dori-mode#9", "base:main", "approved:000000000000"] });
  const p = ready(lanePlan(t));
  expect(p.contract.done).toBe("merged dubusoft/dori-mode#9");
  expect(p.contract.base).toBe("main");
  expect(ready(lanePlan(t, {}, { done: "closed dubusoft/dori-mode#10", mode: "mass-ulw", model: "m/x", machine: "box" })).contract)
    .toMatchObject({ done: "closed dubusoft/dori-mode#10", mode: "mass-ulw", modeReason: "--mode flag", model: "m/x", machine: "box" });
  // The same task under autopilot: a deployment base and a stale approval go to review.
  expect(reasons(plan(t))).toEqual(["base-not-allowed", "approval-stale"]);
  expect(reasons(lanePlan(task(64, { refs: ["done:just do it"] })))).toEqual(["ref-invalid"]);
});

test("the brief carries the task's decision notes, and a new note leaves the contract version alone", () => {
  const base = task(66);
  const noted = task(66, { notes: [{ kind: "progress", body: "progress body" }, { kind: "decision", body: "Owner decision d1: pick A" }] });
  const brief = ready(plan(noted)).brief;
  expect(brief).toContain("## 결정\n- Owner decision d1: pick A");
  expect(brief).not.toContain("progress body");
  expect(ready(plan(base)).brief).not.toContain("## 결정");
  expect(contractVersion(noted)).toBe(contractVersion(base));
});

test("the new contract refs are part of the contract version", () => {
  const base = task(65, { refs: ["owner:discord:c/m"] });
  for (const ref of ["issue:acme/app#1", "done:closed acme/app#1", "autoClose:machine", "deliverable:report"]) {
    expect(contractVersion(task(65, { refs: [...base.refs, ref] }))).not.toBe(contractVersion(base));
  }
});
