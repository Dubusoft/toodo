import { createHash } from "node:crypto";

import type { AutopilotConfig, ToodoTask } from "./autopilot.ts";
import { blogCheck } from "./autopilot-blog.ts";
import { oracleCheck } from "./autopilot-oracle.ts";
import { githubRepoFromRemote } from "./git-remote.ts";
import { LANE_NOT_ADOPTED_NAME, LANE_REPORT_NAME } from "./lane-files.ts";
import { LANE_MODES, type LaneMode } from "./registry.ts";
import { type RepoFacts, repoBase } from "./repo-facts.ts";
import { LABEL_PATTERN } from "./runner/protocol.ts";
import { doneSyntaxErrors, parseSignal } from "./signals.ts";
import type { ToodoGuideline } from "./toodo-client.ts";

/**
 * Autopilot execution contract: what a marked toodo task must state before it can run as a lane without the lead
 * writing its brief, and the brief built from it. Pure: callers read the task, its dependencies and its workspace's
 * guidelines (ToodoClient) and pass them in; nothing here reads toodo, writes a file or launches.
 *
 * The contract is read from task refs, which toodo stores without interpreting them:
 * - The repository the lane works in is always the workspace's `repository`, when it names a GitHub repository
 *   (`owner/name` or a github.com URL); without one the task runs repo-less: in a plain work folder, no branch or PR,
 *   and its Done is the report file its claim installs on the lead host (`reportFile`). A `repo:<owner>/<name>` ref
 *   never chooses the repo: one naming the workspace's repo (any case) changes nothing, one naming another repo, or any
 *   `repo:` ref while the workspace has no GitHub repo, sends the task to review `repo-mismatch`.
 * - `base:<branch>` (optional, default the repo's base): the branch the lane starts from and opens its PR into. The
 *   repo's base (`autopilot.mergeBase`, or the repository's default branch when its RepoFacts show it has no branch of
 *   that name; without facts, `autopilot.mergeBase`) is always allowed. Any other valid branch is a feature or
 *   integration base and is allowed too, unless it is a deployment branch (deployBranch): those go to review. The
 *   supervisor merges lane PRs only into the CI merge base, so a PR into a feature base is merged by the owner.
 * - `branch:<name>` (optional, default `autopilot/<taskId>`): the lane's branch; Done is `pr <repo> <branch>`.
 * - `mode:<ulw|mass-ulw>` (optional; without it judgeMode picks the mode from the task's content) and `model:<id>`
 *   (optional; absent, the lane runs on laneModel's fallback, the config's defaultModel).
 * - `machine:<label>` (optional): the machine the lane must run on (`local`: this host), placed as `dori launch
 *   --machine` places it; without it the task is placed like any launch with no repo flag.
 * - `oracle:<required|none>` (optional): whether the task must state its oracle (autopilot-oracle.ts); without it the
 *   task's description and content decide. An incomplete oracle is refused by judge and the executor, not here.
 * - `blog:<post|none>` (optional): whether the task writes a blog post from the owner's experience (autopilot-blog.ts);
 *   without it the title decides. A missing experience record is refused by judge and the executor, not here.
 * - `issue:<owner/repo#N>` (optional): the GitHub issue the task came from; the lane's `ghIssue`, which CI follow-up
 *   closes once the lane's PR is merged. A task lane's Done gains `; closed <owner/repo#N>`.
 * - `done:<expression>` (optional, task lanes only): the lane's Done in place of the derived one.
 * - `autoClose:<machine|lead>` (optional): `machine` settles the lane on its Done signals alone (Lane.autoClose).
 * - `deliverable:report` (optional): the lane must leave a report (a repo-less task always does).
 * - `approved:<version>`: the lead reviewed the task at that contract version. It binds only while the version holds;
 *   once the task's content changes the approval is stale and the task goes back to review.
 *
 * A task whose contract is missing, invalid or carries a stale approval is not planned: planTask returns `review` with
 * the reasons, for the lead. The lane policy (autoClose, ghIssue, requiredReport) comes from these refs only, never
 * from the description text.
 */

/** Branch names that deploy when merged, whatever the repository calls its default branch. */
const DEPLOY_BRANCH = /^(main|master|production|prod|stable|release|release[/-].*|releases\/.*)$/i;

/**
 * Whether merging into `name` deploys: a name matching DEPLOY_BRANCH, or the configured `mergeBase` when the repository
 * has no branch of that name. The repository's default branch is not a deployment branch by itself (many repos integrate
 * on `develop` as their default); it is refused only when its name matches DEPLOY_BRANCH. Deployment branches merge only
 * on the owner's explicit word, so a task may not name one as its base (the repo's own base is exempt; planTask checks
 * it first).
 */
export const deployBranch = (name: string, mergeBase: string, repoFacts?: RepoFacts): boolean =>
  DEPLOY_BRANCH.test(name) || (repoFacts !== undefined && !repoFacts.hasMergeBase && name === mergeBase);

export const CONTRACT_REF_KEYS = ["repo", "base", "branch", "mode", "model", "machine", "oracle", "blog", "issue", "done", "autoClose", "deliverable"] as const;
type ContractKey = (typeof CONTRACT_REF_KEYS)[number];
const APPROVED_PREFIX = "approved:";
/**
 * A title that names an investigation: a review, survey, audit or diagnosis is the deliverable, so the lane must look
 * before it can decide what to change. `검토 대기` is the in_review status, not a review to do.
 */
const INVESTIGATION_TITLE = /(검토|조사|실태|점검|진단|리서치|research|investigat\w*|audit)(?!\s*대기)/i;
/** Description or criteria that ask for a choice among options rather than one stated change. */
const DECISION_ASK = /권장 설계|권고|가능 여부|방안|recommend|trade-?offs?|rank them|find ways|measure first|root cause|원인을 찾/i;
/** Work stated to span many places or to split into parallel parts. */
const WIDE_SCOPE = /병렬|parallel|여러 저장소|multiple repos|across (?:the )?repos|전수|every screen|모든 화면/i;
/**
 * A staged ask: investigate first, then fix or change what the investigation finds, including the usual
 * investigate-first line (fix only if needed, otherwise not adopted).
 */
const STAGED_ASK = /조사 후 수정|먼저 조사|조사하고[^\n.]*수정|단계별|단계적|investigat\w*\s+first|investigat\w*,?\s+(?:and\s+)?then|then fix|staged/i;
const WIDE_CRITERIA = 5;
const LONG_DESCRIPTION = 1800;
/** Weight at which the signals send a task to mass-ulw: an investigation title or a staged ask alone, or two other signals. */
const MASS_ULW_SCORE = 2;

/**
 * The lane mode for a task without a `mode:` ref, read from its content as the dori-mode routing describes it: ulw for
 * clear, contained work, mass-ulw for work that spans many places, splits into parallel parts, or must be investigated
 * before deciding what to change, or is asked in stages (investigate, then fix). Deterministic, so the same content always gets the same mode; `reason` names the
 * signals found, for the launch record.
 */
export const judgeMode = (task: Pick<ToodoTask, "title" | "description" | "criteria">): { readonly mode: LaneMode; readonly reason: string } => {
  const body = `${task.description}\n${task.criteria.map((c) => c.text).join("\n")}`;
  const signals: { readonly weight: number; readonly text: string }[] = [];
  const investigation = INVESTIGATION_TITLE.exec(task.title);
  if (investigation) signals.push({ weight: 2, text: `title names an investigation ("${investigation[0]}")` });
  const staged = STAGED_ASK.exec(`${task.title}\n${body}`);
  if (staged) signals.push({ weight: 2, text: `staged work ("${staged[0]}")` });
  const decision = DECISION_ASK.exec(body);
  if (decision) signals.push({ weight: 1, text: `asks for a choice among options ("${decision[0]}")` });
  const wide = WIDE_SCOPE.exec(body);
  if (wide) signals.push({ weight: 1, text: `wide scope ("${wide[0]}")` });
  if (task.criteria.length >= WIDE_CRITERIA) signals.push({ weight: 1, text: `${task.criteria.length} criteria` });
  if (task.description.length > LONG_DESCRIPTION) signals.push({ weight: 1, text: `description of ${task.description.length} characters` });
  const score = signals.reduce((sum, s) => sum + s.weight, 0);
  const mode: LaneMode = score >= MASS_ULW_SCORE ? "mass-ulw" : "ulw";
  const found = signals.length ? signals.map((s) => s.text).join(", ") : "no investigation, wide-scope or staged signal";
  return { mode, reason: `judged from the task: ${found}` };
};
/** Hex digits of a contract version and of a guideline snapshot hash. */
const VERSION_LENGTH = 12;

export const REVIEW_REASONS = ["repo-missing", "repo-mismatch", "ref-invalid", "ref-conflict", "base-not-allowed", "approval-stale"] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];
/** What the lead does about `repo-mismatch`, shown beside the reason. */
export const REPO_MISMATCH_FIX =
  "the task's repo: ref names a repository other than its workspace's; remove the repo: ref, or move the task to the workspace whose repository is that repo";

export type GuidelineSnapshot = {
  readonly workspaceId: number;
  /** Ascending by id. */
  readonly guidelines: readonly ToodoGuideline[];
  /** sha256 (first 12 hex digits) over the guidelines' ids, kinds, effects, bodies and update times. */
  readonly hash: string;
};

/** How a task lane is settled and reported, from the task's refs only (never its description). */
export type LanePolicy = {
  /** `autoClose:machine`: the Done signals settle the lane alone. */
  readonly autoClose?: "machine";
  /** `issue:owner/repo#N`: the issue CI follow-up closes once the lane's PR is merged. */
  readonly ghIssue?: string;
  /** The lane must leave a report: a repo-less task, or `deliverable:report`. */
  readonly requiredReport: boolean;
};

export type AutopilotContract = {
  readonly taskId: number;
  /** sha256 (first 12 hex digits) over the task content the lane works from; see contractVersion. */
  readonly version: string;
  /** `owner/name`, lowercase; null for a repo-less task. */
  readonly repo: string | null;
  readonly base: string;
  /** null for a repo-less task: it makes no branch. */
  readonly branch: string | null;
  /** The lane's Done expression: `pr <repo> <branch>`, or `file "<reportFile>"` for a repo-less task. */
  readonly done: string;
  readonly mode: LaneMode;
  /** Why the lane runs in `mode`: its `mode:` ref, or the signals judgeMode found. Absent in executions planned before it. */
  readonly modeReason?: string;
  /** Absent: laneModel's fallback, the config's defaultModel. */
  readonly model?: string;
  /** The `machine:` ref: the machine the lane is pinned to. Absent: placed like a launch without --machine. */
  readonly machine?: string;
  /** Why the task must follow its oracle (oracleCheck's reason); absent when the oracle does not apply. */
  readonly oracle?: string;
  /** Why the lane writes a blog post (blogCheck's reason); absent when it is no blog post. */
  readonly blog?: string;
  /** Whether the repository has CI, from its RepoFacts; absent when no facts were read (unknown). */
  readonly ci?: boolean;
  readonly guidelines: GuidelineSnapshot;
  /** The version a matching `approved:` ref names, or null when the task has none. */
  readonly approvedVersion: string | null;
};

export type PlanInput = {
  readonly task: ToodoTask;
  /** Toodo tasks by id; the task's dependencies are looked up here for the brief. */
  readonly tasks: ReadonlyMap<number, ToodoTask>;
  /** The guidelines of the task's workspace (ToodoClient.guidelines). */
  readonly guidelines: readonly ToodoGuideline[];
  readonly config: Pick<AutopilotConfig, "mergeBase">;
  /** The task workspace's `repository` (ToodoClient.workspaceRepository): free text, used only when it names a GitHub repo. */
  readonly workspaceRepository?: string | null;
  /**
   * The lead-host path the lane's `report.md` lands at once its claim is collected (lane-files.ts laneReportFile). A
   * task with no repo runs repo-less with this file as its Done; without it such a task goes to review `repo-missing`.
   */
  readonly reportFile?: string;
  /** The task repo's facts (readRepoFacts); absent when unread or unreadable: the base is then `config.mergeBase`. */
  readonly repoFacts?: RepoFacts;
};

export type Plan =
  | { readonly kind: "ready"; readonly contract: AutopilotContract; readonly brief: string; readonly policy: LanePolicy }
  | { readonly kind: "review"; readonly taskId: number; readonly version: string; readonly reasons: readonly ReviewReason[] };

const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, VERSION_LENGTH);

const REPO = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}$/;
const MODEL = /^\S+$/;

/** A branch name `git check-ref-format --branch` accepts (the rules that matter for a typed name). */
export const validBranch = (name: string): boolean =>
  name !== "" && name !== "@" && !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/") && !name.endsWith(".")
  && !name.endsWith(".lock") && !name.includes("..") && !name.includes("//") && !name.includes("@{")
  && !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) && name.split("/").every((part) => part !== "" && !part.startsWith("."));

const isContractKey = (key: string): key is ContractKey => (CONTRACT_REF_KEYS as readonly string[]).includes(key);

/** The GitHub repository a workspace's free-text `repository` names (`owner/name` or a github.com URL), lowercase. */
export const workspaceRepo = (repository: string | null | undefined): string | undefined => {
  const value = (repository ?? "").trim().toLowerCase();
  const repo = REPO.test(value) ? value : githubRepoFromRemote(value);
  return repo && REPO.test(repo) ? repo : undefined;
};

/** The task's contract refs by key (trimmed values, in ref order); other refs are left out. */
const contractRefs = (task: ToodoTask): Map<ContractKey, string[]> => {
  const out = new Map<ContractKey, string[]>();
  for (const ref of task.refs) {
    const colon = ref.indexOf(":");
    const key = colon < 0 ? "" : ref.slice(0, colon);
    if (!isContractKey(key)) continue;
    out.set(key, [...(out.get(key) ?? []), ref.slice(colon + 1).trim()]);
  }
  return out;
};

/**
 * The task's contract version: a hash of everything the lane works from (title, description, criteria, dependencies
 * and the contract refs). Notes, status, `lane:`/`owner:`/`approved:` and other refs are left out, so starting the task
 * or approving it does not change the version, while a scope change does. A task without a `repo:` ref also hashes the
 * repo its workspace gives it (or none), so changing the workspace's repository moves it; a task with one hashes as
 * before (approvals stay valid), and a workspace change there shows as `repo-mismatch` instead.
 */
export const contractVersion = (task: ToodoTask, workspaceRepository?: string | null): string => {
  const contract = contractRefs(task);
  const refs = [...contract].map(([key, values]) => [key, [...new Set(values.map((v) => (key === "repo" ? v.toLowerCase() : v)))].sort()]).sort();
  return sha({
    title: task.title, description: task.description,
    criteria: task.criteria.map((c) => [c.text, c.kind, c.target ?? null]),
    dependsOn: [...new Set(task.dependsOn)].sort((a, b) => a - b), refs,
    ...(contract.has("repo") ? {} : { workspaceRepo: workspaceRepo(workspaceRepository) ?? null }),
  });
};

export const snapshotGuidelines = (workspaceId: number, guidelines: readonly ToodoGuideline[]): GuidelineSnapshot => {
  const pruned = (g: ToodoGuideline): boolean => g.kind === "memory" && (g.effect === "no_effect" || g.effect === "harmful");
  const sorted = guidelines.filter((g) => g.workspaceId === workspaceId && !pruned(g)).sort((a, b) => a.id - b.id);
  return { workspaceId, guidelines: sorted, hash: sha(sorted.map((g) => [g.id, g.kind, g.effect, g.body, g.updatedAt])) };
};

/** One value for `key`: undefined when absent, `conflict` when the task names two different ones. */
const single = (refs: Map<ContractKey, string[]>, key: ContractKey): string | undefined | "conflict" => {
  const values = [...new Set(refs.get(key) ?? [])];
  return values.length > 1 ? "conflict" : values[0];
};

/** The task's `machine:` pin when it names one valid label; undefined otherwise (planTask sends that task to review). */
export const machinePin = (task: ToodoTask): string | undefined => {
  const value = single(contractRefs(task), "machine");
  return value !== undefined && value !== "conflict" && LABEL_PATTERN.test(value) ? value : undefined;
};

/** The repo a task's lane works in: its workspace's GitHub repository, whatever its `repo:` refs say; undefined for none. */
export const taskRepo = (workspaceRepository?: string | null): string | undefined => workspaceRepo(workspaceRepository);

/** `owner/repo#N`, the form of an `issue:` ref. */
const ISSUE = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/;

/**
 * How a contract is read. `autopilot` adds the autopilot-only checks (a deployment base, a stale approval) and keeps the
 * single-signal Done; a task lane (`dori launch --task`) derives a Done that may close its issue too. The other fields
 * are the launch's own flags, which win over the task's refs.
 */
export type ContractOptions = {
  readonly autopilot: boolean;
  readonly done?: string;
  readonly mode?: LaneMode;
  readonly model?: string;
  readonly machine?: string;
};

/** Reads an autopilot task's contract, or the reasons it needs the lead's review. */
export const planTask = (input: PlanInput): Plan => taskContract(input, { autopilot: true });

/** Reads the task's contract and lane policy, or the reasons it needs the lead's review. */
export const taskContract = (input: PlanInput, options: ContractOptions): Plan => {
  const { task, config, repoFacts } = input;
  const version = contractVersion(task, input.workspaceRepository);
  const refs = contractRefs(task);
  const reasons = new Set<ReviewReason>();

  const repo = taskRepo(input.workspaceRepository) ?? null;
  const named = (refs.get("repo") ?? []).map((r) => r.toLowerCase());
  for (const value of named) {
    if (!REPO.test(value)) reasons.add("ref-invalid");
    else if (value !== repo) reasons.add("repo-mismatch");
  }
  if (repo === null && named.length === 0 && input.reportFile === undefined) reasons.add("repo-missing");

  const pick = (key: ContractKey, valid: (v: string) => boolean): string | undefined => {
    const value = single(refs, key);
    if (value === "conflict") { reasons.add("ref-conflict"); return undefined; }
    if (value !== undefined && !valid(value)) { reasons.add("ref-invalid"); return undefined; }
    return value;
  };
  const allowedBase = repoFacts ? repoBase(repoFacts) : config.mergeBase;
  const base = pick("base", validBranch) ?? allowedBase;
  if (options.autopilot && base !== allowedBase && deployBranch(base, config.mergeBase, repoFacts)) reasons.add("base-not-allowed");
  const branch = pick("branch", (v) => validBranch(v) && v !== base) ?? `${options.autopilot ? "autopilot" : "task"}/${task.id}`;
  const modeRef = pick("mode", (v) => (LANE_MODES as readonly string[]).includes(v)) as LaneMode | undefined;
  const { mode, reason: modeReason } = options.mode ? { mode: options.mode, reason: "--mode flag" }
    : modeRef ? { mode: modeRef, reason: `mode:${modeRef} ref` } : judgeMode(task);
  const modelRef = pick("model", (v) => MODEL.test(v)), machineRef = pick("machine", (v) => LABEL_PATTERN.test(v));
  const model = options.model ?? modelRef, machine = options.machine ?? machineRef;
  pick("oracle", (v) => v === "required" || v === "none");
  const oracle = oracleCheck(task);
  pick("blog", (v) => v === "post" || v === "none");
  const blog = blogCheck(task);
  const ghIssue = pick("issue", (v) => ISSUE.test(v));
  const autoClose = pick("autoClose", (v) => v === "machine" || v === "lead");
  const deliverable = pick("deliverable", (v) => v === "report");
  const doneRef = pick("done", (v) => doneSyntaxErrors(v).length === 0);

  const approvals = task.refs.filter((r) => r.startsWith(APPROVED_PREFIX)).map((r) => r.slice(APPROVED_PREFIX.length).trim());
  const approvedVersion = approvals.includes(version) ? version : null;
  if (options.autopilot && approvals.length > 0 && approvedVersion === null) reasons.add("approval-stale");

  if (reasons.size > 0) return { kind: "review", taskId: task.id, version, reasons: REVIEW_REASONS.filter((r) => reasons.has(r)) };
  const derived = repo === null ? `file ${JSON.stringify(input.reportFile)}` : `pr ${repo} ${branch}`;
  let done: string;
  if (options.autopilot) {
    done = derived;
    parseSignal(done); // a valid repo and branch (or a quoted path) always parse; a throw here is a bug, not a review case
  } else {
    // A task lane's Done may close its issue too: a compound line, checked as validateLaunch checks every Done line.
    done = options.done ?? doneRef ?? (repo !== null && ghIssue ? `${derived}; closed ${ghIssue}` : derived);
    if (options.done === undefined && doneSyntaxErrors(done).length > 0) throw new Error(`derived Done line ${JSON.stringify(done)} is not checkable: ${doneSyntaxErrors(done).join("; ")}`);
  }
  const policy: LanePolicy = {
    ...(autoClose === "machine" ? { autoClose: "machine" as const } : {}), ...(ghIssue ? { ghIssue } : {}),
    requiredReport: repo === null || deliverable === "report",
  };
  const contract: AutopilotContract = {
    taskId: task.id, version, repo, base, branch: repo === null ? null : branch, done, mode, modeReason, ...(model === undefined ? {} : { model }),
    ...(machine === undefined ? {} : { machine }), ...(repoFacts ? { ci: repoFacts.hasCi } : {}),
    ...(oracle.applies ? { oracle: oracle.reason } : {}), ...(blog.applies ? { blog: blog.reason } : {}),
    guidelines: snapshotGuidelines(task.workspaceId, input.guidelines), approvedVersion,
  };
  return { kind: "ready", contract, brief: renderBrief(task, contract, input.tasks, config.mergeBase, allowedBase), policy };
};

const bullet = (text: string): string => `- ${text.trim().replace(/\n/g, "\n  ")}`;

/**
 * The lane brief for a ready contract: the task's title and description as written, its criteria, dependencies,
 * other refs, its decision notes (an owner decision answered before the lane starts), the workspace guidelines, and the
 * execution contract (with the oracle and blog-post narrative bullets when they apply). `dori launch` appends the lane footer (reporting,
 * Done, worktree rules, or for a conversation lane a pointer to the lane skill that holds them), so the brief does not
 * repeat it. `mergeBase` is the configured one and `ownBase`
 * the repo's own base: a contract on the repo's default branch (a repo without the merge base), one on a feature base
 * (the owner merges its PR) and one without CI each get a line saying so.
 */
export const renderBrief = (
  task: ToodoTask, contract: AutopilotContract, tasks: ReadonlyMap<number, ToodoTask>, mergeBase: string, ownBase: string = mergeBase,
): string => {
  const out: string[] = [`# ${task.title.trim()} (Toodo #${task.id})`, "", task.description.trim(), "", "## 완료 기준"];
  out.push(...task.criteria.map((c) => bullet(`${c.text} (${c.kind}${c.target ? `: ${c.target}` : ""})`)));
  const deps = [...new Set(task.dependsOn)].sort((a, b) => a - b);
  if (deps.length > 0) {
    out.push("", "## 의존성");
    for (const id of deps) {
      const dep = tasks.get(id);
      out.push(bullet(dep ? `#${id} ${dep.title} (${dep.status}${dep.resolution ? `, ${dep.resolution}` : ""})` : `#${id}`));
    }
  }
  const other = task.refs.filter((r) => {
    const colon = r.indexOf(":");
    const key = colon < 0 ? "" : r.slice(0, colon);
    return !isContractKey(key) && !r.startsWith(APPROVED_PREFIX);
  });
  if (other.length > 0) out.push("", "## 참조", ...other.map(bullet));
  const decisions = (task.notes ?? []).filter((n) => n.kind === "decision");
  if (decisions.length > 0) out.push("", "## 결정", ...decisions.map((n) => bullet(n.body)));
  const rules = contract.guidelines.guidelines.filter((g) => g.kind === "rule");
  const memories = contract.guidelines.guidelines.filter((g) => g.kind === "memory");
  if (rules.length + memories.length > 0) {
    out.push("", "## 워크스페이스 가이드라인", "규칙은 모두 따른다.");
    if (rules.length > 0) out.push("", "### 규칙", ...rules.map((g) => bullet(g.body)));
    if (memories.length > 0) out.push("", "### 메모", ...memories.map((g) => bullet(g.body)));
  }
  out.push("", "## 실행 계약");
  if (contract.repo === null) {
    out.push(
      bullet("저장소 없음: 레인 작업 폴더에서 작업하고 브랜치·커밋·PR을 만들지 않는다. 푸터의 PR·머지 규칙은 이 레인에 해당하지 않는다."),
      bullet("deliverable: report"),
      bullet(`결과를 DORI_LANE_OUT/${LANE_REPORT_NAME}에 쓴다: 완료 기준마다 기준 문구를 그대로 목록 항목이나 제목으로 쓰고 바로 뒤에 결과와 근거(링크, 파일, 확인한 내용)를 붙인다. 근거가 없는 기준은 체크되지 않고 리드에게 남는다. 다른 산출물도 DORI_LANE_OUT에 둔다. 다 쓴 뒤 done을 보고하면 그 파일이 리드에 설치되어 Done이 된다.`),
    );
  } else {
    out.push(
      bullet(`저장소 ${contract.repo}. 수정할 것이 있으면 origin/${contract.base}에서 브랜치 ${contract.branch}를 만들어 ${contract.base} 브랜치로 PR을 연다. PR 전에 origin/${contract.base} 위로 리베이스한다. 수정할 것이 없으면 아래 not-adopted 또는 보고서 경로로 끝낸다.`),
      ...(contract.base !== ownBase
        ? [bullet(`이 태스크의 대상 브랜치는 ${contract.base}다(base:${contract.base}). 푸터 규칙이 ${mergeBase} 브랜치를 말하면 이 레인에서는 ${contract.base} 브랜치를 뜻한다. 슈퍼바이저는 ${mergeBase} 브랜치로 가는 PR만 머지하므로 이 PR은 오너가 머지한다: PR을 열고 done을 보고한다.`)]
        : contract.base === mergeBase ? []
        : [bullet(`이 저장소에는 ${mergeBase} 브랜치가 없어 기본 브랜치(${contract.base})를 쓴다. 푸터 규칙이 ${mergeBase} 브랜치를 말하면 이 레인에서는 ${contract.base} 브랜치를 뜻한다.`)]),
      ...(contract.ci === false ? [bullet(`이 저장소에는 CI 워크플로가 없어 PR에 체크가 붙지 않는다. 열린 PR이면 PR 신호가 충족된다. 체크를 만들려고 CI 워크플로나 테스트를 추가하지 않는다. 슈퍼바이저는 체크가 통과한 PR만 ${mergeBase} 브랜치에 머지하므로 이 PR은 오너가 머지한다.`)] : []),
      bullet(`PR 없이 끝나는 일(보고서·조사 등)을 다 했으면 PR을 열지 않고 브랜치도 푸시하지 않는다. DORI_LANE_OUT/${LANE_REPORT_NAME}에 완료 기준마다 기준 문구를 그대로 목록 항목이나 제목으로 쓰고 바로 뒤에 결과와 근거(링크, 파일, 확인한 내용)를 붙인 뒤 done을 보고한다. 그 파일이 있고 ${contract.branch}에서 연 PR이 없으면 레인은 Done의 PR 대신 그 보고서로 닫히고, 태스크는 근거가 있는 기준만 체크되어 모든 기준에 근거가 있을 때 완료(completed)된다. 근거가 없는 기준은 체크되지 않고 리드에게 남는다. 이때 ${LANE_NOT_ADOPTED_NAME}는 쓰지 않는다.`),
      bullet(`조사 결과 수정할 것이 없거나 채택하지 않기로 했으면(not adopted) PR을 열지 않고 브랜치도 푸시하지 않는다. DORI_LANE_OUT/${LANE_NOT_ADOPTED_NAME}에 결론과 근거(확인한 내용, 파일, 링크)를 쓰고 done을 보고한다. 그 파일이 있고 ${contract.branch}에서 연 PR이 없으면 레인은 Done의 PR 대신 그 결론으로 닫히고 태스크는 not_adopted로 마무리된다(${LANE_REPORT_NAME}가 함께 있어도 not_adopted).`),
    );
  }
  if (contract.oracle) {
    out.push(bullet(`기준 구현이 명세다: 설명의 기준 구현 칸에 적힌 구현과 그 구현이 실제로 읽는 입력 파일을 그대로 기준으로 삼는다. 대상 집합과 개수는 그 입력에서 정하고 가정으로 만들지 않는다. 적힌 대조 방법으로 출력을 비교하고 그 결과를 PR 또는 보고서에 근거로 남긴다. (${contract.oracle})`));
  }
  if (contract.blog) {
    out.push(bullet(`블로그 글은 오너가 실제로 겪은 일에서 쓴다: 설명의 겪은 일 칸과 experience: ref에 붙은 작업 기록·태스크·대화를 읽고 그 경험을 바탕으로 쓴다. 글은 겪은 일 -> 문제 -> 해결 -> 배운 점 순서의 서사로 짜고, 각 부분을 그 기록에 근거해 쓴다. 유입 검색어만으로 주제를 정하지 않고, 글을 위해 재현 실측을 새로 하지 않는다. (${contract.blog})`));
  }
  out.push(
    bullet(`Done = ${contract.done}`),
    bullet(`모드 ${contract.mode}${contract.model ? `, 모델 ${contract.model}` : ""}${contract.modeReason ? ` (${contract.modeReason})` : ""}`),
    ...(contract.machine ? [bullet(`실행 머신 ${contract.machine}`)] : []),
    bullet(`계약 버전 ${contract.version}, 가이드라인 스냅샷 ${contract.guidelines.hash}`),
  );
  return `${out.join("\n")}\n`;
};
