import { languageInstruction } from "./config.ts";
import { FILE_RULES, hostRules, INPUT_TEXT_RULE, JUDGEMENT_RULES, LANE_SKILL_PATH, laneSkillText, ownerDecisionRule, ownerInputRule, PERMISSION_RULE, remoteEffectRule, REPO_TEXT_RULE, SUMMARY_RULE, TASK_NAME_RULE, toolRules } from "./lane-skill.ts";
import { type Lane, staysForOwner } from "./registry.ts";
import { LANE_NOT_ADOPTED_NAME, LANE_REPORT_NAME } from "./lane-files.ts";
import { type RepoFacts, repoBase } from "./repo-facts.ts";
import { parseSignal, splitDone } from "./signals.ts";

/**
 * The done rules every footer carries, ahead of the lane's own values: how to claim, what the watcher checks, what happens
 * on a refusal. Every lane reports through its runner, so only the `dori` path differs between a local and a remote lane.
 * The rules every lane shares (no quotes, ids or usage numbers; no decision records in the repo; how to ask the owner) sit
 * here so a brief need not repeat them; the owner's own policy lines (`laneRules`: merge policy, CI policy) follow them.
 * Nothing lane-specific (key, thread, pane, Done line) may appear here; that is the "### This lane" section.
 */
/** The `dori` a lane runs: the runner's lane-mode CLI on a worker (installed by `dori runner install`), else the `dori` on PATH. */
export const laneCli = (lane: Pick<Lane, "machine">): string => (lane.machine ? RUNNER_LANE_CLI : "dori");
export const RUNNER_LANE_CLI = "~/.toodo/runner/bin/dori";

/** Whether a `Done =` line names a `merged <repo>#N` signal (the PR the supervisor merges after the claim). */
const hasMergedSignal = (done: string): boolean => splitDone(done).some((part) => /^merged\s/i.test(part.trim()));

/** Whether a `Done =` line names a `pr <repo> <branch>` signal. */
export const hasPrSignal = (done: string): boolean => splitDone(done).some((part) => {
  try { return parseSignal(part).kind === "pr"; } catch { return false; }
});

/** Whether a `Done =` line names a `pr` or `merged` signal: the only lanes the owner's PR, merge and CI rules apply to. */
const namesPr = (done: string): boolean => splitDone(done).some((part) => {
  try { const s = parseSignal(part); return s.kind === "pr" || s.kind === "merged"; } catch { return false; }
});

/** The footer line for a repo whose facts deviate from the dev-plus-CI assumption of the owner's rules: its real branch and CI. */
const repoFactsLine = (f: RepoFacts): string => {
  const base = repoBase(f);
  const facts = [`default branch ${f.defaultBranch}`, ...(f.hasMergeBase ? [] : [`no ${f.mergeBase} branch`]), ...(f.hasCi ? [] : ["no CI workflows, so its PRs get no checks"])];
  const names = [...(f.hasMergeBase ? [] : [f.mergeBase]), ...(f.hasCi ? [] : ["CI"])];
  const finished = f.hasMergeBase
    ? `do not add CI workflows or tests to create checks. Claim done once the PR is open: with no check to wait for, the supervisor merges a claimed PR into ${f.mergeBase} a few minutes after the claim when it has no conflict; if an outside service does check the PR, its result decides`
    : "an open PR is this repo's finished state (do not add CI workflows or tests to create checks; the owner merges it)";
  return `- Repo facts for ${f.repo} (read at launch): ${facts.join("; ")}. These facts override any rule above that names ${names.join(" or ")}: branch from origin/${base} and open the PR into ${base} unless the brief's execution contract names another base branch${f.hasCi ? "" : `; ${finished}`}.`;
};

/**
 * The lines after the owner's rules that correct them: each deviating repo's real facts, that a lane with no PR signal opens
 * none, and that a lane with a `pr` signal opens a PR only when its work changes the repo.
 */
const factLines = (lane: Lane, laneRules: readonly string[], repoFacts: readonly RepoFacts[]): string[] => [
  ...repoFacts.filter((f) => !f.hasMergeBase || !f.hasCi).map(repoFactsLine),
  ...(laneRules.length && !lane.webManual && !namesPr(lane.done) ? ["- This lane's Done names no PR: the PR, merge and CI rules above do not apply to it; open no PR."] : []),
  ...(laneRules.length && !lane.webManual && hasPrSignal(lane.done) ? [`- The PR rules above apply only when the work changes the repo: a lane with nothing to change opens no PR and closes on ${LANE_NOT_ADOPTED_NAME} or ${LANE_REPORT_NAME}, as the Done rules say.`] : []),
];

/** What stands in for the goal, `Done =` and claim rules on a lane its owner started from the web app (`Lane.webManual`). */
const WEB_MANUAL_DONE = "- Done: the owner drives this lane from the web terminal and completes its Toodo task; there is no `Done =` signal and nothing to claim.";

/** The same for a web-manual lane its owner opened in a workspace without a task (`Lane.workspace`). */
const WORKSPACE_DONE = "- Done: the owner drives this lane from its conversation and its web terminal, and ends it. It has no Toodo task, no `Done =` signal and nothing to claim, and no lead follows it: answer the owner in the conversation instead of sending reports.";

const webManualDone = (lane: Lane): string => lane.workspace === undefined ? WEB_MANUAL_DONE : WORKSPACE_DONE;

/** What a `merged` signal asks of the claim. */
const MERGED_NOTE = "A `merged` signal is the supervisor's to make live: claim done once the PR is pushed and open, without waiting for its CI. Push nothing after the claim, or claim again if you must.";

/** What a `pr` signal asks of the branch. */
const PR_NOTE = "A `pr <repo> <branch>` signal counts only a PR from that exact branch: push your work to it and open the PR from it (a worktree that starts detached has no branch, so create it with `git switch -c <branch>`). Never open a second PR for the same work: if you already opened one from another branch, report blocked with its link instead.";

/** What a `pr` signal asks when the work ends with nothing to change. */
const NO_CHANGE_NOTE = `Open the PR only when there is a change to ship. When the work ends with nothing to change (the investigation finds it already there or not needed, or the change is not adopted), open no PR, push no branch, write $DORI_LANE_OUT/${LANE_NOT_ADOPTED_NAME} (or $DORI_LANE_OUT/${LANE_REPORT_NAME} for a no-change report) and claim done: the watcher closes the lane on that file instead of the PR.`;

/** The claim notes a lane's own `Done =` signals call for, as footer lines of a conversation lane (the skill holds the rest). */
const claimNotes = (lane: Lane): string[] => [
  ...(hasMergedSignal(lane.done) ? [`- ${MERGED_NOTE}`] : []),
  ...(hasPrSignal(lane.done) ? [`- ${PR_NOTE}`, `- ${NO_CHANGE_NOTE}`] : []),
];

/** The goal and claim rules of a lane the supervisor closes on its `Done =` signals. */
const claimRules = (lane: Lane): string[] => [
  "- Set a goal restating the deliverable and its end condition (the `Done =` signals below decide the close), and work until it holds without asking leave for reversible steps the brief covers.",
  "- Done: once all work is pushed, your PR is open (when the work ships one) and every other `Done =` signal is live, run the done command below, then stop and stay idle. A lane ends once its PR is open: never wait for its CI or the merge (no monitor, wait, sleep or polling loop on either). The supervisor follows the CI, merges the PR at the head your claim recorded once its checks are green, and the watcher closes the lane after that merge (5 min after the claim when nothing is left to merge) unless the Dori objects; it refuses while a worktree has uncommitted or unpushed changes or a check has already failed. When a check fails or the PR conflicts after your claim, a `[system]` message wakes you: fix it, push and claim done again at the new head, again without waiting. On `[system] not done: <reasons>`, fix them and claim again.",
  ...(hasMergedSignal(lane.done) ? [`  ${MERGED_NOTE}`] : []),
  ...(hasPrSignal(lane.done) ? [`  ${PR_NOTE}`, `  ${NO_CHANGE_NOTE}`] : []),
  // The owner post contract (owner-post.ts): a lane's words never reach the owner as written.
  "  Your done `--text` and every report go to the lead, never to the owner as written: the owner sees the lane's status, and its result on the task once the lane closes (the completion note, the report and the review files). Write the done text in one or two plain lines in the owner's language anyway (what landed and anything left for the owner): the lead reads it when it checks your claim.",
  `  ${SUMMARY_RULE.slice(2)}`,
];

export const footerDoneRules = (lane: Lane, ownerLanguage?: string, laneRules: readonly string[] = [], repoFacts: readonly RepoFacts[] = []): string => [
  ...FILE_RULES,
  ...(lane.webManual ? [webManualDone(lane)] : claimRules(lane)),
  REPO_TEXT_RULE,
  INPUT_TEXT_RULE,
  TASK_NAME_RULE,
  ...(lane.webManual ? [] : [remoteEffectRule(laneCli(lane))]),
  ...JUDGEMENT_RULES,
  ownerDecisionRule("dori"),
  ownerInputRule("dori"),
  PERMISSION_RULE,
  ...hostRules(laneCli(lane)),
  ...(languageInstruction(ownerLanguage) ? [`- ${languageInstruction(ownerLanguage)}`] : []),
  ...toolRules(laneCli(lane)),
  ...laneRules.map((rule) => `- ${rule}`),
  ...factLines(lane, laneRules, repoFacts),
  ...(lane.autoClose === "machine" ? ["- autoClose: machine. When the Done signals read back live the lane closes on its own; the lead is not woken for the claim or the close."] : []),
].join("\n");

const FOOTER_HEADING = "\n## Lane footer (written by dori launch)";

/** The footer line placing a lane's git worktrees under its machine's reported worktree root. */
const worktreeLine = (root: string, key: string): string =>
  `- Create every git worktree this lane needs under ${root}, as ${root}/<repo name>-${key} (<repo name>: the last segment of owner/repo).`;

/**
 * The footer line telling a lane what its sandbox lets it touch, the same table `lane-sandbox --explain` prints on its
 * host (templates/lane-sandbox.sh and lane-sandbox-macos.sh); a lane without a sandbox is told it has none.
 */
const sandboxLine = (lane: Pick<Lane, "sandbox">): string => lane.sandbox
  ? "- Sandbox permissions: a safety net against what cannot be undone, not confinement. Reads, writes, sockets and "
    + "network are open, and git and gh use this machine's own sign-ins. "
    + "Deleting and renaming away work only in the deletable set: the cwd and its git dir, DORI_LANE_OUT, "
    + "the runner's worktree root and each .git under its repos root, TMPDIR, /tmp, "
    + "the Toodo root's work dirs (research and heavy), write grants, ~/.omo, ~/.cache and the package caches, and tool "
    + "state in ~/.claude, ~/.codex, ~/.local/state/claude, ~/.gradle, ~/.android, ~/.swiftpm, ~/.config/gh, "
    + "~/.config/git, ~/.local/bin, ~/.bun and ~/.cargo (on macOS also /var/tmp and ~/Library/Caches and Developer). "
    + "Anywhere else rm, rmdir, moving a file away and saving by rename over a file are refused, while plain writes "
    + "and truncating a file in place (> file) still work. "
    + "Also refused: writing Toodo's own state (the Toodo root, TOODO_HOME or ~/.toodo, and a separate ~/.dori) apart "
    + "from its work dirs and the lane's own entries, the lane-sandbox wrapper and its guard, ~/.ssh (known_hosts stays "
    + "writable) and on macOS the keychains but the login one; reading the root's keys (env, secrets, state, data, "
    + "backup, and the runner dir's keys and databases) and ~/.local/share/toodo-server; the hc and Docker sockets, the "
    + "runner's control socket and CLI, and on Linux the session bus and systemd user manager; and every path or glob "
    + "in the root's lane-sandbox-hide. "
    + "On Linux $HOME itself takes no new top-level entry, and without Landlock the delete rule is off. "
    + "`lane-sandbox --explain` prints the exact table on the host."
  : "- Sandbox permissions: none. This lane runs without a lane sandbox, so only omo's own path rules bound it.";

/** The footer line naming a lane's path grants; the paths themselves live in its runner's runner-config.json. */
const grantLine = (grants: readonly string[]): string =>
  `- Path grants: ${grants.join(", ")} (its runner's runner-config.json grants table names the paths). Those paths are writable or readable inside the sandbox as the table says; the hide list still wins, and nothing else outside the lane sandbox opens.`;

/** The kinds of a `dori report` footer and where each goes. */
const REPORT_KINDS_TEXT = "milestone = what landed, standing vs Done, scope change; progress = 1-2 lines (updates the thread status; send the first one as soon as you have read your task and set the goal); blocked wakes the lead. It is also how you ask the lead a question or for guidance: it reaches only the lead (never an owner card), and the lead answers with a [LEAD] message.";

/** What a lane's runner reports about driving a browser: `here` (undefined: never reported) and the machines that can. */
export type BrowserSupport = { readonly here?: boolean; readonly machines: readonly string[] };

/** The footer line naming whether this lane's machine can run BrowserSkill, and which machines can when it cannot. */
const browserLine = ({ here, machines }: BrowserSupport): string => {
  const list = machines.length ? machines.join(", ") : "none reported";
  if (here === true) return "- Browser: this machine runs BrowserSkill (runner-config browser), so step 2 of the login order applies here.";
  if (here === false) return `- Browser: this machine has no browser (runner-config browser is false): never try to sign in here; for a login, report blocked naming a machine with a browser: ${list}.`;
  return `- Browser: this machine's runner has not reported browser support; run \`bsk browsers\` before a login and treat no answer as no browser (machines with a browser: ${list}).`;
};

/** The lane skill inlined in a footer: its headings moved under the footer's, `<dori>` replaced with the lane's CLI. */
const inlineSkill = (cli: string): string => laneSkillText().replaceAll("<dori>", cli).replace(/^#/gm, "###").replace(/\n$/, "");

/**
 * The context-budget rule of a lane opened with `ulw`; a `mass-ulw` lane gets none, because its workflow nodes already
 * do the wide reading.
 */
export const ULW_CONTEXT_RULE = "- Context: everything you read stays in this session, so keep wide reading out of it. This rule overrides ultrawork's instructions to over-collect context, to read every source yourself and to run all QA yourself. Before you open any code, run one search that lists only file names for the names the task gives, and count the files you would have to read to understand and make the change: callers, the other side of an API or a process, tests and docs count, also when the task names the function to change. More than three files, or files of more than one part of the repository (such as the server and Dori), means a survey: hand it over before you open them. When you are unsure of the count, or you did start yourself and need a fourth file, hand the rest over then. Hand over the internals of an outside tool (its source, bundles, logs or session records) and long QA (repeated runs, or long output to read through) the same way. Use a subagent (`task` tool, `category: \"unspecified-low\"`, `run_in_background: true`), one per separate question and two at most at a time. Give it the questions to answer, and ask for the conclusion with `file:line` for every claim in at most 60 lines, with no pasted source or raw output. While it runs, do not read the same files; when nothing else is left, end your turn and its result wakes you. Then read yourself only what you will change or must judge: the line ranges the summary names, by offset and limit, never a whole large file or the survey's sources again. Cut long command output down to the lines you need. Start no subagent for a small change: when at most three files of one part hold all you must read and change (the code, its test and its doc), do the work, its reading and its checks yourself.";

/**
 * What a lane that stays open after its done claim does each time its owner writes again: it reads the present code,
 * and a change after its pull request merged is a new pull request from its `branch` into `base` (`origin/<name>`).
 */
export const ownerAgainRules = (repo: { readonly branch: string; readonly base: string } | undefined): string[] => repo
  ? [
    `- Other pull requests may have merged by then. Each time the owner writes, run \`git fetch\` first and read the files you speak of or edit at ${repo.base}; never answer about the current code from memory.`,
    `- While your pull request is open, a further change goes to it. Once it has merged, a new change starts over from the latest ${repo.base}: make the branch ${repo.branch} again there (\`git switch -C ${repo.branch} ${repo.base}\`), push it with --force-with-lease and open a new pull request that holds only that change. The rule against a second pull request does not cover this one.`,
  ]
  : ["- What you read before may have changed by then: read it again before you answer from it."];

/** What a task's lane is told of the time it stays open for its owner after its done claim. */
const stayLines = (lane: Lane, repoFacts: readonly RepoFacts[] | undefined): string[] => {
  if (lane.task === undefined || !staysForOwner(lane)) return [];
  const pr = splitDone(lane.done).map((signal) => { try { return parseSignal(signal); } catch { return undefined; } }).find((s) => s?.kind === "pr");
  const facts = pr?.kind === "pr" ? repoFacts?.find((f) => f.repo === pr.repo.toLowerCase()) : undefined;
  return [
    "- After your done claim is settled this lane stays open for a while, though its task is finished: the owner may read the result and write to you. Answer in this conversation, do any work asked for, and claim done again, also when nothing had to change. Leave the finished task and its result files as they are; for a new pull request, write summary.md anew for that change.",
    ...ownerAgainRules(pr?.kind === "pr" ? { branch: pr.branch, base: `origin/${facts ? repoBase(facts) : "<the base branch of your pull request>"}` } : undefined),
  ];
};

/** ULW_CONTEXT_RULE for a lane that opened with `ulw`; a web-manual lane opens on no keywords. */
const contextLines = (lane: Lane): string[] => lane.webManual || lane.mode === "mass-ulw" ? [] : [ULW_CONTEXT_RULE];

/**
 * The footer of a conversation lane (`Lane.conversation` "c"): first where the lane skill is (`skillOnRunner`: the lane's
 * runner writes it and puts its path in place of LANE_SKILL_PATH) or the skill itself, then this lane's values, the
 * owner's language and rules, the repo facts and what its own `Done =` line or web-manual start asks.
 */
const conversationFooter = (lane: Lane, ownerLanguage: string | undefined, laneRules: readonly string[], worktreeRoot: string | undefined, repoFacts: readonly RepoFacts[], browser: BrowserSupport, skillOnRunner: boolean): string => {
  const cli = laneCli(lane);
  return [
    "",
    FOOTER_HEADING.slice(1),
    `Read ${skillOnRunner ? LANE_SKILL_PATH : "the lane skill below"} to the end before anything else; it holds the rules every lane follows.`,
    ...(skillOnRunner ? [] : ["", inlineSkill(cli)]),
    "",
    "### This lane",
    `- Key: ${lane.key}. Work thread: ${lane.thread}. CLI: ${cli}${skillOnRunner ? " (the skill's `<dori>`)" : ""}.`,
    ...(lane.webManual ? [] : [`- Done = ${lane.done}`]),
    ...(worktreeRoot ? [worktreeLine(worktreeRoot.replace(/\/+$/, ""), lane.key)] : []),
    sandboxLine(lane),
    browserLine(browser),
    ...contextLines(lane),
    ...stayLines(lane, repoFacts),
    ...(lane.grants?.length ? [grantLine(lane.grants)] : []),
    ...(lane.fileRun?.requiredReport ? ["- This lane declares deliverable: report. Write at least one regular report file in DORI_LANE_OUT before claiming done."] : []),
    ...(lane.machine ? [`- Runs on machine ${lane.machine} under its runner.`] : []),
    `- Report with: ${cli} report ${lane.key} <milestone|progress|blocked> --text "<what, with links>" (never type into a pane). Answer an owner message assigned to you only with: ${cli} report ${lane.key} reply --to <id> --token <token> --text "<answer>"; hand it over with: ${cli} report ${lane.key} blocked --to <id> --token <token> --text "<why>".`,
    ...(lane.webManual ? [] : [`- When done: ${cli} report ${lane.key} done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>".`]),
    ...(lane.webManual ? [webManualDone(lane)] : claimNotes(lane)),
    ...(languageInstruction(ownerLanguage) ? [`- ${languageInstruction(ownerLanguage)}`] : []),
    ...laneRules.map((rule) => `- ${rule}`),
    ...factLines(lane, laneRules, repoFacts),
    ...(lane.autoClose === "machine" ? ["- autoClose: machine. When the Done signals read back live the lane closes on its own; the lead is not woken for the claim or the close."] : []),
    "",
  ].join("\n");
};

/**
 * The footer every lane brief gets. A legacy lane: the shared done rules, then this lane's values and how it reports
 * through its runner. A conversation lane: conversationFooter, short when `skillOnRunner` (its runner writes the lane
 * skill), else with the skill inline. `worktreeRoot`, the lane worktree root its machine's runner reported, adds where
 * the lane creates its git worktrees.
 */
export const footer = (lane: Lane, ownerLanguage?: string, laneRules?: readonly string[], worktreeRoot?: string, repoFacts?: readonly RepoFacts[], browser: BrowserSupport = { machines: [] }, skillOnRunner = false): string => lane.conversation === "c"
  ? conversationFooter(lane, ownerLanguage, laneRules ?? [], worktreeRoot, repoFacts ?? [], browser, skillOnRunner)
  : [
  "",
  FOOTER_HEADING.slice(1),
  footerDoneRules(lane, ownerLanguage, laneRules, repoFacts),
  "",
  "### This lane",
  `- Key: ${lane.key}. Work thread: ${lane.thread}.`,
  ...(lane.webManual ? [] : [`- Done = ${lane.done}`]),
  ...(worktreeRoot ? [worktreeLine(worktreeRoot.replace(/\/+$/, ""), lane.key)] : []),
  sandboxLine(lane),
  browserLine(browser),
  ...contextLines(lane),
  ...stayLines(lane, repoFacts),
  ...(lane.grants?.length ? [grantLine(lane.grants)] : []),
  ...(lane.fileRun?.requiredReport ? ["- This lane declares deliverable: report. Write at least one regular report file in DORI_LANE_OUT before claiming done."] : []),
  ...(lane.machine
    ? [
      `- Runs on machine ${lane.machine} under its runner. Report only with: ${RUNNER_LANE_CLI} report ${lane.key} <milestone|progress|blocked> --text "<what, with links>" (never type into a pane). ${REPORT_KINDS_TEXT} That CLI takes only report, claim-done, report ack, lane status, heavy, secret names|env|exec|run (run alias host) and toodo get|search|context|document, and only for this lane's key. A runner still on the legacy ~/.dori root uses ~/.dori/runner/bin/dori.`,
      ...(lane.webManual ? [] : [`- When done: ${RUNNER_LANE_CLI} report ${lane.key} done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>".`]),
    ]
    : [
      `- Report only with: dori report ${lane.key} <milestone|progress|blocked> --text "<what, with links>" (never type into a pane). ${REPORT_KINDS_TEXT}`,
      ...(lane.webManual ? [] : [`- When done: dori report ${lane.key} done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>".`]),
    ]),
  "",
].join("\n");
