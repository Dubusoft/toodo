# Lane done protocol

The `dori launch` footer already carries these rules to every lane, so the Dori does not paste them. This file is the full version.

Once every change is pushed, your PR is open (when the work ships one) and every other `Done =` signal is live, claim done from your own session. The signals might be a PR merged, a branch's PR merged or green (`pr <owner/repo> <branch>`), an issue closed or a version published. For local or QA-only work they can also be a command that passes, a file with the expected content, or a URL that answers (see `sessions.md`). Run the others yourself first: the watcher re-runs every signal and never takes your word for it.

A lane ends once its PR is open. Run the repo's own checks (typecheck, tests) before you push, then claim and stop: never wait for the PR's CI or its merge, with no monitor, wait, sleep or polling loop on either. The supervisor follows the CI, has a claimed PR reviewed, then merges it into `dev` at the head your claim recorded once its checks are green, and the watcher closes the lane after that merge; the Dori follows it up, not you. A failed check or a conflict wakes your still-open lane: fix it, push and claim done again at the new head, again without waiting. A claim made while a check has already failed is refused.

A `pr` or `merged` signal is not live yet when you claim while the checks run: a `merged` one turns live only after the supervisor's merge, and a `pr` one once the checks are green (at once in a repo with no active Actions workflow, whose claimed PR the supervisor merges into `dev` after a few minutes unless an outside service checks it). The watcher keeps such a claim and waits for the merge, up to `mergeWaitMaxMin`, instead of objecting. The claim records the PR's head, and the supervisor merges exactly that head once its checks are green, GitHub calls it clean, and, for a repo in config `review.repos`, a review lane has passed that exact snapshot (head, merge base and criteria; see the review gate in scripts.md).

If your footer says to report with `dori report`, claim done the same way:

```sh
dori report <your-lane-key> done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version, links>"
```

The supervisor turns that row into the same claim within a few seconds. `dori claim-done` (below) still works and records the same claim at once.

```sh
dori claim-done <your-lane-key> --evidence "<PR link and head SHA, closed issue, version, links>"
```

The key is in your brief's lane footer. With `claim-done`, if you leave it out, the lane registered for your pane is used. Running `claim-done` (or `report done`) again with the same evidence while the claim stands prints `LANE_DONE_ALREADY_CLAIMED <key> <at> <evidence>` and doesn't wake the Dori again; new evidence, or a claim after an objection, is a new claim. A session that recovery replaced gets `LANE_STALE_SESSION` from `claim-done` and `report`: only the session in the lane's registered pane may report. While a blocking question of your lane still waits on the owner (not closed, and no direct answer queued or acked), a claim records nothing and answers `LANE_DONE_NOT_CLAIMED <key>: blocking owner decision <ids> ...` (a `report done` hears it as a `[system] done claim not recorded` line), and one opened after your claim withdraws it at the settle as `[system] not done`: wait for the answer, run the `dori report ack` it names, act on it, then claim again; a non-blocking ask never holds a claim.

## Reporting before done

Follow your footer. A footer that names `dori report` means: report only with `dori report <key> <milestone|progress|blocked> --text "..."`, and never type into the Dori's pane (a question to the owner is an `ask_user_question` call, below). `blocked` wakes the Dori, `milestone` reaches it with its next update, and `progress` (1-2 sentences: done since last, and next) updates your work thread's status message. A `milestone` is a state change the owner would care about: what now works or landed, where you stand against your Done condition, and whether scope changed. No pane is read for a report: text printed in your pane or typed into the Dori's pane reaches no one. Thread posts the supervisor makes for you (`dori report progress`) read `relayed from lane <key>: ...`. A lane on a footer an older dori wrote is moved onto `dori report` (footer rewritten) when recovery relaunches it.

Ask the owner only what the owner alone can decide: money or a subscription, input only the owner can give, a product or business direction with no right answer, or an operational change or deletion that is hard to undo. Any other technical choice is yours: decide it, go ahead, and say what you chose in a `milestone`. What an existing implementation already decides (its output format, file layout, target set, dtypes, headers, and the input and geometry files it loads) is not such a choice: follow it as it is and cite the file:line you followed. A blocker the Dori can clear goes to the Dori as `blocked`, never as a question: a file the brief names that was not attached, a tool to install, a path outside your sandbox, a check on the Mac or another machine, a credential.

When the work reproduces, transforms, regenerates or verifies what an existing system produces, the existing code is the spec: import and call it instead of rewriting it. Check every list or count you build against a baseline you can count in the live system before you use it, and verify against the existing code's actual output, never against your own reimplementation.

A question whose answer the code decides (a path, coordinate frame, format or setting) is asked only after you trace it: follow the loading code to the function that decides the path and to the point that creates or downloads the file, check that path on disk, and put the file:line you traced and what you found in the question (a lane asks the lead with a `blocked` report, the lead asks the owner). A file name search that finds nothing is no reason to substitute or to ask. When an input the existing code loads is missing, do not substitute another source for it; if you end up using a substituted input (an inherited cache included), report it as a milestone before the main work.

To ask the owner anything, use only omo's question tool `ask_user_question`. The runner raises each call as a question report that opens a form for the owner in your task's thread; a question without options takes the owner's own words. The owner's answer comes back through the Dori. A question always waits for the owner's answer: do no work that depends on it and never go ahead on your recommendation. Park instead of waiting: finish only work that does not depend on the answer, set your goal blocked (`waiting on owner answer <id>`) and end your turn, with no wait tool, monitor, sleep or polling loop. While it waits the lead gets no `IDLE-ESCALATE` for you. The answer is typed into your session: ack it as it says first, then act on it. You cannot make the goal active again yourself (update_goal sets only complete or blocked), so once that turn ends the supervisor types `/goal resume` into your session and goal continuation carries the work on.

Put related questions in one `ask_user_question` call, with at most 4 questions per call. Keep only one question tool
call open at a time: never send two calls in one message or start one while another waits for its answer. Each call
becomes one form in your lane's thread, one item per question as you asked it, with no recommendation added; calls are
never merged. The answers come back as one `[dori] Owner answered ...` line to that call. Ack it once per form; there
is no document to update.

An approval (publish this, use this screen) is such a question, with an option to approve and one to reject, in the
owner's language; the owner can add what to fix as a note, which comes back with the answer. To show captures, save
them in `DORI_LANE_OUT` before asking (png, jpg, gif or webp, file names without spaces) and name each file in the
question's text: Dori attaches them to the form, from any machine. The `DORI_LANE_OUT` limits apply to the whole
directory (262144 bytes per file, 393216 bytes in total, 64 files), so shrink captures first, or none is attached.

When a plan or design leaves decisions for the owner, even a single one, ask them with `ask_user_question`: one
question per decision, related ones in one call of at most 4, each with its options and the context it needs. Keep only
one question call open at a time and never send two calls in one message. With more than 4 decisions, ask the 4 that
matter most first, wait for and confirm the answers, then ask the rest in the next call. Park on it as on any question,
then apply the answers to the plan before going on.

Input only the owner has is asked the same way, once nothing is left that you can do yourself: finish a login on your
own, its approval buttons included, and ask only for a code that arrives solely on the owner's phone, with the login
screen ready for it. For a one-time code, ask one question with no options and the header exactly `one-time`. The form
tells the owner the value is not kept, and it reaches you exactly as typed. Drafts, chat text, events and task notes
never hold it, and it is erased once the question closes, so use it at once and keep it out of reports, task notes, the
repo and other threads. For a file, ask one question with no options: the owner attaches it in the form
(at most 256 KB), it lands on your machine, and the answer holds its path there. Never ask for a long-lived secret (password, API key,
token): use only secrets the owner stored (`dori secret names`) through `dori secret exec -- <command>`, which never
prints them; if the one you need isn't stored, report `blocked` naming it. A check the work does not wait on (a real
device or real account after the merge) is no question: note it in your report.

A credential is never an owner question. A stored secret reaches you through `dori secret exec -- <command>`. A name you need that isn't there isn't stored: report it as `blocked` with the name and the command, and the Dori adds it with `dori secret add`.

When the deliverable is a review or gate review, run it through the omo gate reviewer subagent via the review-work skill. Cross-check its findings against evidence, apply the fixes they call for, and report. If the gate reviewer cannot run, do not review by yourself instead: report `blocked` with the reason and let the lead decide.

A lane runs on the machine it was placed on; a task's `machine:<label>` ref pins it there. When the work needs another machine's data, device, checkout or service, do not copy or pull it to your machine: report `blocked` naming that machine. The lead closes the lane and re-runs the work there (`dori launch --machine <label>`, or a `machine:` ref on the autopilot task).

A lane on another machine (`dori launch --machine`) reports the same way with its runner's `~/.toodo/runner/bin/dori report <key> ...`, so everything below applies unchanged (remote worktree checks are skipped and say so in the close receipt).

## What happens next

1. The supervisor records the claim and you get a `[system]` line saying when the lane closes. The supervisor settles a clean claim with a PR of a task lane without waking the Dori (`LANE_DONE_VERIFIED`); any other claim wakes the Dori (`LANE_DONE_CLAIMED`), who checks your evidence. Your done `--text` is never posted to the owner as written; write it in the owner's language in one or two plain lines anyway (what landed and anything left for the owner): the Dori reads it.
2. Stop: stay idle, start no new work, and do not watch or wait for the CI or the merge. While the claim stands, the freshness sweep raises no `IDLE-ESCALATE` for your silence.
3. If your claim woke the Dori and nobody objects within 5 minutes, the watcher re-checks everything live and closes the lane. A verified claim (`LANE_DONE_VERIFIED`), or one under `autoClose: machine`, waits for nobody: it is re-checked and closed on the pass that announces it. A claim that binds no PR still wakes the Dori, but it doesn't wait either when every Done signal reads back live (at least one, none a `pr` signal), or when its only missing signal is the PR and its `report.md` or `not-adopted.md` is there: it is re-checked and closed on the pass that confirms it. Unpushed or uncommitted work, a failing signal, no Done signal or an unmerged PR keeps the window. When the only signals not yet live are `merged` PRs your claim recorded, or `pr` signals whose PR checks are still running, still at that head with checks pending or green and no conflict, the claim keeps waiting for the supervisor's merge, up to `mergeWaitMaxMin` (60) minutes after the window started; a failed check, a conflict, a draft, a push after the claim, or a wait past that bound becomes the objection, with that reason. Likewise, when every signal reads live but a PR the claim recorded into `dev` is still open at that head with no failed check and no conflict (a `pr` signal is live at a green open PR), the close waits for the supervisor's merge, up to the same bound, so the PR is never left unmerged; a PR into another base, or one the supervisor cannot merge as it stands, does not hold the close. A lane whose PR is confirmed merged (the supervisor merged it, or GitHub reports a PR merged into `dev` from your worktree branch at its HEAD) closes on the next pass instead, and its merged branch is deleted locally and on the remote. Before closing, it reads back every `Done =` signal live. It refuses to close if any of your worktrees still has uncommitted changes, untracked files (gitignored ones don't count), or commits that are on no remote.
   While a PR your claim binds is still open into `dev` at the head your claim recorded, its checks green or still running, in a repo the review gate covers, and no reviewer has passed that head, the lane stays open: no close, no objection and no worktree cleanup, even past `closeAfterMin` and `mergeWaitMaxMin`. That covers a review that is queued, running, failed, escalated, ended in findings or hasn't started yet, and it holds across a supervisor restart. A PR that is merged or closed, moved to another head, or has a failed check stops holding, whatever its review record says. The hold ends once those PRs are merged. Findings are reported to the Dori (`REVIEW_FINDINGS`) and sent to you.
   Review findings come back to you as `[system] not done`; `dori lane status` lists each finding. Answer every finding in `review-response-<jobId>.json` in `DORI_LANE_OUT` as `fixed` (commit, verify and push the fix first) or `disputed` (with the reason and its code or test evidence); when every finding is disputed, the same head is fine. Then claim done again: a new reviewer reviews that claim with the previous findings and your answers. After 2 review rounds ending in findings, 2 stale re-schedules, or 60 minutes from the first review request, automatic review stops and the owner gets one decision: continue (the last findings come back to you and the limits start again), dismiss the findings and re-review the same head, or hold. There is no merge without a review. Apart from that decision, none of these limits resets on a new claim, a new lane, or a reopened PR. Your thread's status message shows where each of your PRs stands in review.
4. Closing closes your tab and queues your worktrees and merged branches in the close receipt; it removes nothing itself. The watcher's next pass removes each queued worktree once it is clean and has no commit that no remote has, then deletes its merged branch, and reports `WORKTREE_CLEANED` and `BRANCH_CLEANED`; a worktree that is not clean then (for example untracked files) stays until it is. omo's own `.omo/omo.jsonc` migration (`_migrations`) and `.omo/omo.jsonc.bak.*` backups do not make a worktree dirty. A lane that has not closed never loses a worktree to that sweep, even after its PR merged. A worktree that is already gone when the close runs (for example removed by hand) does not stop the close: the Done signals run in `leadCwd` and the receipt lists it as already removed.

## If the Dori objects, or a check fails

You get `[system] not done: the Done check of <key> did not pass. Read the reasons with dori lane status <key>, ...` in your pane, and the lane goes back to not-done. Run `dori lane status <key>`: its `objection.reasons` lists what failed. This happens when:

- the Dori objects;
- a `Done =` signal does not read back live;
- there is unpushed work (the reason names the path).

Fix every reason, then claim again. A new claim starts a fresh 5-minute window.

## If the user writes after your claim

A message of the user withdraws your claim at once, without a report from you: text in the lane panel, a message in the
task thread, an answer to your question or to a prompt on your screen, or files in the task thread (the Dori passes
those on). The lane and its task are in progress again. You get the message as the user wrote it, and once
`[system] the done claim of <at> was withdrawn because <why>. ...`.

Answer the user and finish any work they ask for, then claim done again, even when nothing had to change. Until then
nothing is merged or closed for the lane. A PR that was merged already stays merged; only the lane stays open. Messages
from the Dori and the supervisor don't withdraw a claim.

## Messages from the supervisor

A `[system]` or `[LEAD]` line that ends with `dori report ack <id>` (for example failing CI on your PR) needs that confirmation: run `dori report ack <id>` once you have read it, then act on it. After a fix for a failed check or a conflict, claim done again at the new head; never wait for CI or the merge. Without the ack the lead is told after 20 minutes. Once your PR is green and mergeable into `dev`, the supervisor merges it for you, but only at the head SHA your done claim recorded: push everything before you claim, and claim again after any later push; a conflict with `dev` may get its own merge lane. A merge lane doesn't merge either: it pushes the resolution to the PR branch and claims done at that head, and the supervisor reviews and merges it like any lane PR.

## When the window starts

The window starts when the Dori actually receives your claim, not when you make it: a claim that waits behind a restarting lead still gets the full 5 minutes after it arrives, and your `[system]` line says so instead of naming a time. A claim that binds no PR and is confirmed (every Done signal live with none a `pr` signal, or only the PR missing beside its `report.md` or `not-adopted.md`) skips the window too, though it wakes the Dori. A claim that does not wake the Dori has no window at all: a lane whose task carries the `autoClose:machine` ref (its `Done =` signals settle it alone) closes as soon as its signals read back live, without waking the Dori, and the footer says so; a claim the supervisor verified (`LANE_DONE_VERIFIED`) closes the same way. A PR such a claim recorded still waits for the supervisor's merge, as in step 3. An objection or a failing signal still reaches the Dori as usual.

## What you may touch

`dori launch` sets `DORI_LANE_KEY` in your lane. From inside it, `claim-done`, `object-done`, `close`, `pause` and `resume` work only on your own key, and you may not run `dori send` at all: ask the owner with omo's question tool `ask_user_question` and the Dori relays the answer. You may not run `ack`, `handled`, `launch`, `adopt`, `hold` or `lead-restart` at all. Anything else exits 1 with `LANE_PERMISSION_DENIED`. Ask the Dori instead. The supervisor alone closes lanes, once a claim's Done reads back live; a plain `dori close <key>` is refused with `CLOSE_BY_SUPERVISOR`. A lane the owner cancelled, or whose Done can never hold, is closed by the Dori with `dori close <key> --cancelled --reason TEXT`: no Done check, recorded as cancelled; a lane cannot run it.

## Lane results

The owner reads a lane's result on its task: the completion note (the conclusion), the report document, the attachments (review images and videos) and the lane's last answer in its conversation. You post no result. Question, decision and request cards use the task thread, and so does your reply to an owner message there (`dori send --handles`). Any other `dori send` into a lane's task thread is refused (`SEND_WORK_THREAD`).

A clean claim of a lane with a Toodo task is settled by the supervisor without waking you: you get digest `LANE_DONE_VERIFIED <key> ...`. It has no window, so `dori object-done <key>` reaches it only while it waits for its PR's merge. Clean means the claim bound a PR, every bound PR reads `checks=green conflict=no` at the claimed head, `sig=ok` with nothing UNREAD, the lane is no review lane, and nothing is open for you (no objection on record, no open blocking question, request or decision, no unresolved event). Any other claim (a claim without a PR included) is urgent `LANE_DONE_CLAIMED`: check it, and object with `dori object-done` if it does not hold.

When the merge of a verified claim stalls past `mergeStallMin` or a review holds it, the supervisor attaches a task lane's report and review media to the task then; a lane that continues a closed one says in its conversation that its PR is open. You still get `MERGE_STALLED`.

The completion note and a continued lane's conversation post take their subject and state from the lane's records, never from its words. The lane's `$DORI_LANE_OUT/summary.md` lines `what:`, `how:` and `result:` go into the completion note (when the lane has no `result.json`) and into that post: plain words in the owner's language, at most 300 characters each, dropped when they fail the checks. A merge reads only as merged.

The supervisor stores `report.md` and `not-adopted.md` as documents of the task and attaches the lane's review files (the images, GIFs and short videos it left in DORI_LANE_OUT), so don't upload them yourself. Secrets, data and hand-off files stay in the lane's research directory for you.

A lane run for a Toodo task, and one that continues a closed lane for the owner (`<closed key>-c<n>`), stays open after its done claim, so the owner can go on writing to it. A review lane, a merge lane, one that records a session and one the owner opened do not. The claim is checked and its PR merged as usual, and a task finishes then: it is completed, its conclusion and outputs are recorded, and you get `LANE_FINISHED <key> finished ...` with the lines a close brings (`TOODO_TASK_COMPLETED` or `TOODO_TASK_NOT_COMPLETED`, `LANE_FOLLOW_UPS`, `AUTOPILOT_LANE_DONE`). It is digest when the task is finished (`toodo=done`, `toodo=not-adopted`) after a claim you took, urgent otherwise. Nothing waits for the lane: the tasks that depend on it start, and the task itself may run again. From then on nothing the lane does changes that task, and its close is digest (`LANE_CLOSED ... toodo=handed-over`). A task moved back after the claim closes its lane at once. Then, instead of closing, the lane waits until `continueHoldMin` (30) minutes after the claim. The owner's message to a waiting lane withdraws the claim without a line for you, the same lane answers it, and its next claim starts the time again. It closes sooner when its terminal is gone, when the owner ends it (a done close, with its worktree cleaned up), or when a new lane needs its slot: a launch closes as many of the lanes that have waited longest as it needs, never one at work or with a PR still to merge, and each pass closes one on a machine that has no free slot left or is short of memory. `dori status` shows a waiting lane as `waiting-for-owner closes=<time>`. The result of a PR the lane merged outside a task is posted in its conversation once the PR merges, not at the close. A text sent while the lane closes goes to the lane that continues it; one the closed lane may have taken is shown as not confirmed and goes to no other lane.

A lane that continues a closed one and closes without a PR, on its `report.md` or `not-adopted.md`, or on an answer it gave after its PR merged: the owner reads the answer in the lane's conversation. Its claim and close are not announced. When the conversation holds no message after the owner's last one, does not hold what the file says, or cannot be read, you get urgent `LANE_ANSWER_MISSING <key> ...` once: read the file it names and tell the owner the answer. With a merged PR the supervisor shows the result once in that conversation; if that post fails, you get urgent `LANE_RESULT_NOT_POSTED <key> <why>`: tell the owner the result with `dori send`. The closed lane's task and its record stay as they are.

### Follow-up suggestions

A lane may end its `summary.md` with up to three `follow-up: <the work> | <why it is worth doing>` lines, in the owner's language. Lines that fail the post checks are dropped and logged as `LANE_FOLLOW_UPS_SKIPPED <key>: <why>`; the summary itself is unaffected. When the lane closes, you get urgent `LANE_FOLLOW_UPS <key> #<task> 1. <work> (<why>) 2. ...` once. When you close a lane yourself with `dori close`, read its `summary.md` for them.

The owner hasn't approved anything yet: ask the owner in a plain chat message with `dori send` whether to create each suggestion (`references/messaging.md`, Follow-up suggestions), and never create or start a follow-up task before the owner says to, whatever the lane's pick. For each suggestion the owner says to create:

1. Call `current_task` with ref `follow-up:<source task>-<n>` (`n` its number in the list). If a task comes back, it already exists, so stop here.
2. Call `create_task` in the source task's workspace. Write `## Purpose` from the suggestion and `## Background` from its reason plus the source task `#N`. Give it one manual criterion and the ref `follow-up:<source task>-<n>`, and leave autopilot off: a follow-up is never marked by inheritance (`references/autopilot.md`).
3. Call `add_related` between the new task and the source task.

A form closed on "skip" needs nothing more.
