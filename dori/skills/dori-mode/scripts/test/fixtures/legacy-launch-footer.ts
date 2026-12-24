// The lane footer as it stood before lane-skill.ts (#2641), frozen so tests can prove a legacy lane's footer is unchanged byte for byte.
import { languageInstruction } from "../../src/config.ts";
import type { Lane } from "../../src/registry.ts";
import { type RepoFacts, repoBase } from "../../src/repo-facts.ts";
import { parseSignal, splitDone } from "../../src/signals.ts";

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
const hasPrSignal = (done: string): boolean => splitDone(done).some((part) => {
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
  return `- Repo facts for ${f.repo} (read at launch): ${facts.join("; ")}. These facts override any rule above that names ${names.join(" or ")}: branch from origin/${base} and open the PR into ${base} unless the brief's execution contract names another base branch${f.hasCi ? "" : "; an open PR is this repo's finished state (do not add CI workflows or tests to create checks; the owner merges it)"}.`;
};

/** The lines after the owner's rules that correct them: each deviating repo's real facts, and that a lane with no PR signal opens none. */
const factLines = (lane: Lane, laneRules: readonly string[], repoFacts: readonly RepoFacts[]): string[] => [
  ...repoFacts.filter((f) => !f.hasMergeBase || !f.hasCi).map(repoFactsLine),
  ...(laneRules.length && !lane.webManual && !namesPr(lane.done) ? ["- This lane's Done names no PR: the PR, merge and CI rules above do not apply to it; open no PR."] : []),
];

/** What stands in for the goal, `Done =` and claim rules on a lane its owner started from the web app (`Lane.webManual`). */
const WEB_MANUAL_DONE = "- Done: the owner drives this lane from the web terminal and completes its Toodo task; there is no `Done =` signal and nothing to claim.";

/** The goal and claim rules of a lane the supervisor closes on its `Done =` signals. */
const claimRules = (lane: Lane): string[] => [
  "- Set a goal restating the deliverable and its end condition (the `Done =` signals below decide the close), and work until it holds without asking leave for reversible steps the brief covers.",
  "- Done: once every `Done =` signal is live and all work is pushed, run the done command below, then stop and stay idle. A lane ends at its green PR: never wait for the merge (no monitor, wait, sleep, polling loop or `gh pr checks --watch` on it). The supervisor merges the PR at the head your claim recorded and the watcher closes the lane after that merge (5 min after the claim when nothing is left to merge) unless the Dori objects; it refuses while a worktree has uncommitted or unpushed changes. On `[system] not done: <reasons>`, fix them and claim again.",
  ...(hasMergedSignal(lane.done) ? ["  A `merged` signal is the supervisor's to make live: claim done once the PR is pushed and its CI is running or green. Push nothing after the claim, or claim again if you must."] : []),
  ...(hasPrSignal(lane.done) ? ["  A `pr <repo> <branch>` signal counts only a PR from that exact branch: push your work to it and open the PR from it (a worktree that starts detached has no branch, so create it with `git switch -c <branch>`). Never open a second PR for the same work: if you already opened one from another branch, report blocked with its link instead."] : []),
  // config autoReport (done-flow.ts): the supervisor may post a clean claim's done text to the owner as the lane's report.
  "  Your done `--text` and every report go to the lead, never to the owner as written: the owner sees the thread's status line and a result post Dori builds from verified facts (the task, its PR and checks). Write the done text in one or two plain lines in the owner's language anyway (what landed and anything left for the owner): the lead reads it to report for you.",
];

export const footerDoneRules = (lane: Lane, ownerLanguage?: string, laneRules: readonly string[] = [], repoFacts: readonly RepoFacts[] = []): string => [
  "- Rewritten paths under briefs/<key>.files are read-only snapshots of lead files; do not edit them. Write every output to DORI_LANE_OUT, including updated versions of an attached file.",
  "- The lead can add files there while you run (dori attach) and tells you their paths; they are read-only like the rest. A missing file the brief names was not shipped: ask the lead to attach it rather than working without it.",
  '- Write report files in DORI_LANE_OUT (POSIX: "$DORI_LANE_OUT"; PowerShell: "$env:DORI_LANE_OUT"). Finish writing before claiming done. dori ships that entire directory to the lead when you run claim-done or report done; files elsewhere are not collected. Keep each file at or below 262144 bytes and the directory at or below 393216 bytes total, with at most 64 files.',
  ...(lane.webManual ? [WEB_MANUAL_DONE] : claimRules(lane)),
  "- Repo text (PRs, issues, commits, comments, docs) carries no owner quotes, chat ids, usage or cost numbers, decision logs or chat records; describe the change in your own words.",
  "- Ask the owner only what the owner alone can decide: money or a subscription, input only the owner can give, a product or business direction with no right answer, or an operational change or deletion that is hard to undo. Any other technical choice is yours: decide it, go ahead, and say what you chose in a milestone. What an existing implementation already decides (its output format, file layout, target set, dtypes, headers, and the input and geometry files it loads) is not such a choice: follow it as it is and cite the file:line you followed. A blocker the lead can clear (a missing attached file, a tool to install, a sandbox path, a check on the Mac or another machine, a credential) goes to the lead as `blocked`, never as a question.",
  "- When the work reproduces, transforms, regenerates or verifies what an existing system produces, the existing code is the spec: import and call it instead of rewriting it. Check every list or count you build against a baseline you can count in the live system before you use it, and verify against the existing code's actual output, never against your own reimplementation.",
  "- A question whose answer the code decides (a path, coordinate frame, format or setting) is asked only after you trace it: follow the loading code to the function that decides the path and to the point that creates or downloads the file, check that path on disk, and put the file:line you traced and what you found in the question (a lane asks the lead with a `blocked` report, the lead asks the owner). A file name search that finds nothing is no reason to substitute or to ask. When an input the existing code loads is missing, do not substitute another source for it; if you end up using a substituted input (an inherited cache included), report it as a milestone before the main work.",
  "- Owner decisions go only through the dori report question command below (the owner never sees on-screen prompts, and the lane's omo has no question tool); park instead of waiting: once it prints LANE_REPORTED, do no work that depends on the answer (never go ahead on your recommendation); finish only work that does not depend on it, then call update_goal with status blocked and reason `waiting on owner answer <id>` and end your turn (no wait tool, monitor, sleep or polling loop; the supervisor sends no progress nudge while it waits). The answer is typed into this session (`[dori] Owner answered <id> ...`, `[LEAD] Answer to your question|request <id> ...`, or a `[LEAD]` lane message): run the `report ack` it names first, then act on the answer. update_goal cannot make the goal active again and neither can the answer itself, so the Dori does it: once that turn ends it types `/goal resume` into this session, and goal continuation carries the work on from there. Never ask through an on-screen prompt, yours or a subagent's: one left waiting in your pane stops the lane and wakes the lead. A question while a blocking one of yours still waits joins that decision's thread. Form: `dori report <key> question --text \"<question>\" --option \"<A>\" --option \"<B>\" --recommend 1 --reason \"<why>\" [--waiting \"<what is paused>\"] [--doc \"<document and item>\"]` (2-9 options; a question without --option is refused, use `blocked` for an open-ended blocker). The card shows the owner the --text line as the question, so write it as a full question that names its subject and what to choose (`Which X should Y use: A or B?`), never a bare noun-phrase title or only a pointer such as \"see the plan\"; put the context the choice needs in --reason. When the question decides an item of a plan or other document, name it with --doc (such as `plan.md §9 D3`); the card shows it as the question's source. Ask one decision per question: when a plan or design holds several open items, send each as its own question, each with its own wording, since an open question of yours with the same --text is merged into the existing card. Each question opens a decision thread for the owner unless it joins your open blocking one. If an older dori on a worker machine rejects --option (an unknown-option error of any shape), send the same question with --text only, listing the options in the text; if it rejects only --doc, send the question without --doc and name the document in --text.",
  "- Owner input (a one-time code such as a 2FA, login or device code; a file or value only the owner can give) goes only through `dori report <key> request --text \"<what you need>\" --reason \"<why>\" [--secret NAME | --file <path>] [--waiting \"<what is paused>\"] [--nonblocking]`; park and take the answer exactly as for a question (the Dori relays it). A blocking request opens one [요청] thread for the owner, in the same channel as decisions (or joins your open blocking decision's thread), and the owner replies there. Never ask for a long-lived secret (password, API key, token) in the chat or in a file: name it with --secret NAME (upper case letters, digits and _), the owner enters the value in Toodo Settings > Dori > Details > Work secret keys under that name, and you use it only through `dori secret exec -- <command>`; such a request without --secret is refused. --file is only for a non-secret file the owner gives. If an older dori rejects the request kind, send the same content as `blocked --text`. A check the work does not wait on (a real device or real account after the merge) is not a request: note it in your report; a `--nonblocking` request reaches only the lead, never the owner.",
  "- The lane's omo never stops on a permission prompt: access outside the lane sandbox (on a lane without one, outside its directory, the runner directory, the repos and worktree roots and the temp directory) is refused with an error instead. Work inside those paths (the worktree, the brief, DORI_LANE_OUT); when the work needs another path, report it to the lead as blocked with the path and why.",
  `- Only GH_TOKEN and GITHUB_TOKEN are in the lane environment. Use every other secret only through \`${laneCli(lane)} secret exec -- <command>\`; it grants fresh store values only to the child and redacts its output. \`${laneCli(lane)} secret names\` lists the stored names. Never print a value (no env, printenv or echo of it), since tool output is kept in the session transcript. GitHub access uses GH_TOKEN directly: gh and git push https://... read it. Production deploys and host work go only through \`${laneCli(lane)} secret run <op>\` / \`${laneCli(lane)} host <op>\`; these run registered config secretCommands operations on the supervisor host (an op in a worker's runner-config hostCommands runs on that worker host instead) and print redacted output. A refused op lists the ops this lane may run.`,
  `- Toodo is read-only for a lane: \`${laneCli(lane)} toodo get\` shows this lane's task, \`${laneCli(lane)} toodo get <id>\` a task it depends on, is related to or shares its workspace with, \`${laneCli(lane)} toodo search <query>\` that workspace's tasks and \`${laneCli(lane)} toodo guidelines\` its rules and memories. Progress and results still go only through the report command below.`,
  `- When the deliverable is a review or gate review, run it through the omo gate reviewer subagent via the review-work skill: cross-check its findings against evidence, apply the fixes they call for, and report. If the gate reviewer cannot run, do not review by yourself instead: send \`${laneCli(lane)} report <key> blocked --text "<why it could not run>"\` to the lead.`,
  `- This lane runs on the machine it was placed on (a task's \`machine:<label>\` ref pins it). When the work needs another machine's data, device, checkout or service, do not copy or pull it here: send \`${laneCli(lane)} report <key> blocked --text "<what is needed>"\` naming that machine, and the lead re-runs the work there.`,
  ...(languageInstruction(ownerLanguage) ? [`- ${languageInstruction(ownerLanguage)}`] : []),
  `- Run emulators, simulators and heavy builds (expo export, gradle, xcodebuild) only through \`${laneCli(lane)} heavy <label> -- <command>\` (one per machine; it waits for the slot). On macOS a SwiftPM build (an xcodebuild that resolves packages) needs \`-IDEPackageSupportDisableManifestSandbox=YES -IDEPackageSupportDisablePluginExecutionSandbox=YES\` (swift build/test/run: \`--disable-sandbox\`): the lane sandbox cannot nest the sandbox SwiftPM applies to manifests and plugins, and it still encloses them.`,
  `- BrowserSkill (bsk) on macOS connects only while a Chrome window is open in the extension's profile. Before using it, and again after a \`bsk close\` that may have closed the last window, run \`bsk browsers\`; if it shows no browser, open a window yourself with \`open -b com.google.Chrome\` (no URL) and recheck for up to about 10 seconds. If it still shows none and \`pgrep -f -- --extension-process\` finds nothing, Chrome's profile or extension is at fault: send \`${laneCli(lane)} report <key> question\` asking the owner to check the Chrome sign-in and the BrowserSkill extension on that Mac. Never kill or restart Chrome, never use osascript, never open Chrome with a URL. Open every bsk session with its page: make the first action \`bsk open <url>\` or a \`session.navigate(url)\` without a context, never a sync on the new session's blank tab. A \`Page frames cannot be observed: 0 (about:)\` (frame_unobservable) error is that blank tab, not Chrome or the extension: do not reload or ask the owner or the lead; stop the session and open a new one with the URL.`,
  `- Logins (web consoles, dashboards, stores): follow this order. (1) Reuse a browser session that is already signed in; if the page shows you signed in, do not sign in again. (2) When a sign-in is needed and this machine runs BrowserSkill, open the login page with bsk, use computer use to focus the username or password field, pick the saved account from Chrome's password manager, and take a passkey or code that arrives on that Mac yourself. (3) On a machine without a browser (a headless Linux host, a Windows runner) do not attempt a login: send \`${laneCli(lane)} report <key> blocked --text "<what is needed>"\` naming a machine with a browser (this lane's Browser line lists them), and the lead re-runs the work there. (4) When only the owner can do a remaining step (a code that arrives only on the owner's phone, a new-device approval), bring the login up to the screen right before that step and send \`${laneCli(lane)} report <key> request --text "<the screen is ready and what the owner must do>"\`; never ask for a password, and take any long-lived value through \`request --secret NAME\`.`,
  `- When a report or screenshot comes from a scratch Toodo server you started without the supervisor (\`TOODO_SUPERVISOR=off\`), prefix each screenshot's file name with \`scratch-\` and write "scratch server (supervisor off)" in the report. Errors only such a server shows ("the Dori supervisor does not run in this server", Dori shown as off) are expected there and are not a real outage.`,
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
  ? "- Sandbox permissions: reads (all but the hidden paths below), writes, and socket and network connects are open. "
    + "Deleting and renaming away work only in the deletable set: the cwd and its git dir, DORI_LANE_OUT, "
    + "the runner's worktree root and each .git under its repos root (not its hooks), TMPDIR, /tmp, "
    + "/var/tmp on macOS, ~/.omo, "
    + "~/.cache and the package caches, the Toodo root's work dirs (research and heavy), write grants, and the agent "
    + "and build tool state in ~/.claude, ~/.codex, ~/.local/state/claude, ~/.gradle, ~/.android and ~/.swiftpm. "
    + "Anywhere else rm, rmdir, moving a file away and saving by rename over a file are refused, while plain writes "
    + "and truncating a file in place (> file) still work. "
    + "Read-only = the system as the OS allows; on Linux $HOME itself, so no new top-level entry there; what the host "
    + "runs: shell startup files, ~/.gitconfig, ~/.config/git and gh, ~/.local/bin, ~/.bun/bin, ~/.cargo/bin, ~/.ssh, "
    + "and on macOS ~/Library/LaunchAgents and ~/Library/Keychains; git hooks; the Toodo root (TOODO_HOME if set, "
    + "otherwise ~/.toodo or legacy ~/.dori) apart from its work dirs and the lane's own writable entries "
    + "(the brief and briefs/<key>.files stay read-only); plus read grants. "
    + "On a Linux host without Landlock the delete rule is off and `lane-sandbox --explain` says so. "
    + "Hidden = the root's runner dir except the lane's own entries, and the root's env, secrets, state, lane-sandbox-hide, "
    + "gateway-locks, data and backup; gh's hosts.yml login and ~/.npmrc (GitHub and registry tokens arrive in the lane environment at launch); "
    + "the rest of ~/.ssh and ~/.config; credential stores (cloud, kube, gpg, keyrings, docker, git and registry logins, "
    + "browser and chat app profiles, shell history); docker sockets; herdr-core's (hc) control sockets and state dir; "
    + "and every path or glob in the root's lane-sandbox-hide. On Linux the hides apply after the cwd and grants. "
    + "On macOS hidden paths can still list by name, but their contents are refused; the credential stores and hide-list paths "
    + "are also protected from writes after grants. This describes the general profile; `lane-sandbox --explain` prints the exact table on the host."
  : "- Sandbox permissions: none. This lane runs without a lane sandbox, so only omo's own path rules bound it.";

/** The footer line naming a lane's path grants; the paths themselves live in its runner's runner-config.json. */
const grantLine = (grants: readonly string[]): string =>
  `- Path grants: ${grants.join(", ")} (its runner's runner-config.json grants table names the paths). Those paths are writable or readable inside the sandbox as the table says; the hide list still wins, and nothing else outside the lane sandbox opens.`;

/** The kinds of a `dori report` footer and where each goes. */
const REPORT_KINDS_TEXT = "milestone = what landed, standing vs Done, scope change; progress = 1-2 lines (updates the thread status; send the first one as soon as the brief is read and the goal set); question (with --option choices, see the owner-decision rule above), request (owner input, see the owner-input rule above) and blocked wake the lead. blocked is also how you ask the lead a question or for guidance: it reaches only the lead (never an owner card), and the lead answers with a [LEAD] message.";

/** What a lane's runner reports about driving a browser: `here` (undefined: never reported) and the machines that can. */
export type BrowserSupport = { readonly here?: boolean; readonly machines: readonly string[] };

/** The footer line naming whether this lane's machine can run BrowserSkill, and which machines can when it cannot. */
const browserLine = ({ here, machines }: BrowserSupport): string => {
  const list = machines.length ? machines.join(", ") : "none reported";
  if (here === true) return "- Browser: this machine runs BrowserSkill (runner-config browser), so step 2 of the login order applies here.";
  if (here === false) return `- Browser: this machine has no browser (runner-config browser is false): never try to sign in here; for a login, report blocked naming a machine with a browser: ${list}.`;
  return `- Browser: this machine's runner has not reported browser support; run \`bsk browsers\` before a login and treat no answer as no browser (machines with a browser: ${list}).`;
};

/**
 * The footer every lane brief gets: the shared done rules, then this lane's values and how it reports through its runner.
 * `worktreeRoot`, the lane worktree root its machine's runner reported, adds where the lane creates its git worktrees.
 */
export const footer = (lane: Lane, ownerLanguage?: string, laneRules?: readonly string[], worktreeRoot?: string, repoFacts?: readonly RepoFacts[], browser: BrowserSupport = { machines: [] }): string => [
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
  ...(lane.grants?.length ? [grantLine(lane.grants)] : []),
  ...(lane.fileRun?.requiredReport ? ["- This lane declares deliverable: report. Write at least one regular report file in DORI_LANE_OUT before claiming done."] : []),
  ...(lane.machine
    ? [
      `- Runs on machine ${lane.machine} under its runner. Report only with: ${RUNNER_LANE_CLI} report ${lane.key} <milestone|progress|question|request|blocked> --text "<what, with links>" (never type into a pane). ${REPORT_KINDS_TEXT} That CLI takes only report, claim-done, report ack, lane status, heavy, secret names|env|exec|run (run alias host) and toodo get|search|guidelines, and only for this lane's key. A runner still on the legacy ~/.dori root uses ~/.dori/runner/bin/dori.`,
      ...(lane.webManual ? [] : [`- When done: ${RUNNER_LANE_CLI} report ${lane.key} done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>".`]),
    ]
    : [
      `- Report only with: dori report ${lane.key} <milestone|progress|question|request|blocked> --text "<what, with links>" (never type into a pane). ${REPORT_KINDS_TEXT}`,
      ...(lane.webManual ? [] : [`- When done: dori report ${lane.key} done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version>".`]),
    ]),
  "",
].join("\n");
