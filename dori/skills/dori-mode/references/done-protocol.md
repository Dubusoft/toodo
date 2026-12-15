# Lane done protocol

The `dori launch` footer already carries these rules to every lane, so the Dori does not paste them. This file is the full version.

When your lane's `Done =` signals are live and every change is pushed, claim done from your own session. The signals might be a PR merged, a branch's PR merged or green (`pr <owner/repo> <branch>`), an issue closed or a version published. For local or QA-only work they can also be a command that passes, a file with the expected content, or a URL that answers (see `sessions.md`). Run them yourself first: the watcher re-runs every one and never takes your word for it.

A lane ends at its green PR. Once the PR is pushed, its CI is green and the `Done =` signals are live, claim and stop: never wait for the merge yourself, with no monitor, wait, sleep, polling loop or `gh pr checks --watch` on the PR or its merge. The supervisor has a claimed PR reviewed, then merges it into `dev` at the head your claim recorded, and the watcher closes the lane after that merge; the Dori follows it up, not you.

A `merged <repo>#N` signal is the exception: the supervisor merges your PR only after your claim, so it cannot be live before you claim. Push everything, open the PR, and claim as soon as its CI is running or green; do not wait for the merge. The claim records the PR's head, and the supervisor merges exactly that head once its checks are green, GitHub calls it clean, and, for a repo in config `review.repos`, a review lane has passed that exact snapshot (head, merge base and criteria; see the review gate in scripts.md).

If your footer says to report with `dori report`, claim done the same way:

```sh
dori report <your-lane-key> done --text "<one line>" --evidence "<PR link and head SHA, closed issue, version, links>"
```

The supervisor turns that row into the same claim within a few seconds. `dori claim-done` (below) still works and records the same claim at once.

```sh
dori claim-done <your-lane-key> --evidence "<PR link and head SHA, closed issue, version, links>"
```

The key is in your brief's lane footer. With `claim-done`, if you leave it out, the lane registered for your pane is used. Running `claim-done` (or `report done`) again with the same evidence while the claim stands prints `LANE_DONE_ALREADY_CLAIMED <key> <at> <evidence>` and doesn't wake the Dori again; new evidence, or a claim after an objection, is a new claim. A session that recovery replaced gets `LANE_STALE_SESSION` from `claim-done` and `report`: only the session in the lane's registered pane may report.

## Reporting before done

Follow your footer. A footer that names `dori report` means: report only with `dori report <key> <milestone|progress|question|request|blocked> --text "..."`, and never type into the Dori's pane. `question`, `request` and `blocked` wake the Dori, `milestone` reaches it with its next update, and `progress` (1-2 sentences: done since last, and next) updates your work thread's status message. A `milestone` is a state change the owner would care about: what now works or landed, where you stand against your Done condition, and whether scope changed. No pane is read for a report: text printed in your pane or typed into the Dori's pane reaches no one. Thread posts the supervisor makes for you (`dori report progress`) read `relayed from lane <key>: ...`. A lane on a footer an older dori wrote is moved onto `dori report` (footer rewritten) when recovery relaunches it.

Ask the owner only what the owner alone can decide: money or a subscription, input only the owner can give, a product or business direction with no right answer, or an operational change or deletion that is hard to undo. Any other technical choice is yours: decide it, go ahead, and say what you chose in a `milestone`. What an existing implementation already decides (its output format, file layout, target set, dtypes, headers, and the input and geometry files it loads) is not such a choice: follow it as it is and cite the file:line you followed. A blocker the Dori can clear goes to the Dori as `blocked`, never as a question: a file the brief names that was not attached, a tool to install, a path outside your sandbox, a check on the Mac or another machine, a credential.

When the work reproduces, transforms, regenerates or verifies what an existing system produces, the existing code is the spec: import and call it instead of rewriting it. Check every list or count you build against a baseline you can count in the live system before you use it, and verify against the existing code's actual output, never against your own reimplementation.

A question whose answer the code decides (a path, coordinate frame, format or setting) is asked only after you trace it: follow the loading code to the function that decides the path and to the point that creates or downloads the file, check that path on disk, and put the file:line you traced and what you found in the question (a lane asks the lead, the lead asks the owner). A file name search that finds nothing is no reason to substitute or to ask. When an input the existing code loads is missing, do not substitute another source for it; if you end up using a substituted input (an inherited cache included), report it as a milestone before the main work.

To ask the owner, use only `dori report <key> question --text "<question>" --option A --option B --recommend N --reason "..." [--waiting "..."] [--doc "..."]` (2-9 options; add `--nonblocking` when you go ahead on your pick, and `--doc` with the document and item the question decides, such as `plan.md §9 D3`, which the card shows as its source). It opens a decision thread for the owner; while a blocking decision of your lane is still open, a new question joins that decision's thread instead of opening another. A question without choices is refused: report an open-ended blocker with `blocked`. The owner's answer comes back through the Dori. When the question blocks your work, park instead of waiting: set your goal blocked (`waiting on owner answer <id>`) and end your turn, with no wait tool, monitor, sleep or polling loop. While it waits the supervisor sends you no progress nudge and the lead gets no `NO-PROGRESS`, `IDLE-ESCALATE` or milestone `LANE_DRIFT` for you. The answer is typed into your session: ack it as it says first, then act on it. You cannot make the goal active again yourself (update_goal sets only complete or blocked), so once that turn ends the supervisor types `/goal resume` into your session and goal continuation carries the work on. A blocking request parks the same way.

When a plan or design leaves two or more decisions for the owner, write its decision section as shown by
`dori report --help` and run `dori report <key> interview --doc PATH`. Two or more undecided items open one blocking
form; exactly one opens a card. Park on either as on any question. For a form submission, run the
relayed `--answer dN=@TOKEN` command, which records every item (including free text), and ack that revision. For a card,
ack the reply and record it with `--answer dN=K`. When all items are decided, Dori posts the summary as a milestone.
Apply the decisions before going
on. Ask a single-item document with `question --doc`.

To ask the owner for input only they can give (a one-time 2FA, login or device code; a file or value), use `dori report <key> request --text "<what you need>" --reason "..." [--secret NAME | --file <path>] [--waiting "..."]`. It opens a `[요청]` card for the owner. Never ask for a long-lived secret (password, API key, token) in the chat or in a file: `--secret NAME` names it, the owner enters the value under that name in Toodo Settings > Dori > Details > Work secret keys, and you use it only through `dori secret exec -- <command>`, which never prints it. Such a request without `--secret` is refused. `--file` is only for a non-secret file the owner gives, and the two can't go together. A login that reaches a step only the owner can do (a code on their phone, a new-device approval) is a request saying the login screen is ready and what they must do there, never a password ask. A `--nonblocking` request opens no card: it reaches the Dori as a digest line, and the Dori asks the owner only when it is really needed. So a check the work does not wait on (a real device or real account after the merge) is not a request at all: note it in your report.

A credential is never an owner question. Every stored secret is already in your environment from launch. A name you need that isn't there isn't stored: report it as `blocked` with the name and the command, and the Dori adds it with `dori secret add`.

When the deliverable is a review or gate review, run it through the omo gate reviewer subagent via the review-work skill. Cross-check its findings against evidence, apply the fixes they call for, and report. If the gate reviewer cannot run, do not review by yourself instead: report `blocked` with the reason and let the lead decide.

A lane runs on the machine it was placed on; a task's `machine:<label>` ref pins it there. When the work needs another machine's data, device, checkout or service, do not copy or pull it to your machine: report `blocked` naming that machine. The lead closes the lane and re-runs the work there (`dori launch --machine <label>`, or a `machine:` ref on the autopilot task).

A lane on another machine (`dori launch --machine`) reports the same way with its runner's `~/.toodo/runner/bin/dori report <key> ...`, so everything below applies unchanged (remote worktree checks are skipped and say so in the close receipt).

## What happens next

1. The supervisor records the claim (`LANE_DONE_CLAIMED` wakes the Dori, who checks your evidence and reports the lane to the owner at that point, not at the close), and you get a `[LEAD]` line saying when the lane closes. A lane config `autoReport` covers (every lane but review lanes by default) whose claim reads clean is reported by the supervisor instead: your done `--text` is posted to the owner as your report, as written. So write it in the owner's language, in one or two lines: what landed, its links, and anything left for the owner.
2. Stop: stay idle, start no new work, and do not watch or wait for the merge. While the claim stands, the freshness sweep neither nudges you nor raises `NO-PROGRESS` or `IDLE-ESCALATE` for your silence.
3. If nobody objects within 5 minutes, the watcher re-checks everything live and closes the lane. When the only signals not yet live are `merged` PRs your claim recorded, still at that head with checks pending or green and no conflict, the claim keeps waiting for the supervisor's merge, up to `mergeWaitMaxMin` (60) minutes after the window started; a failed check, a conflict, a draft, a push after the claim, or a wait past that bound becomes the objection, with that reason. Likewise, when every signal reads live but a PR the claim recorded into `dev` is still open at that head with no failed check and no conflict (a `pr` signal is live at a green open PR), the close waits for the supervisor's merge, up to the same bound, so the PR is never left unmerged; a PR into another base, or one the supervisor cannot merge as it stands, does not hold the close. A lane whose PR is confirmed merged (the supervisor merged it, or GitHub reports a PR merged into `dev` from your worktree branch at its HEAD) closes on the next pass instead, and its merged branch is deleted locally and on the remote. Before closing, it reads back every `Done =` signal live. It refuses to close if any of your worktrees still has uncommitted changes, untracked files (gitignored ones don't count), or commits that are on no remote.
   While a PR your claim binds is still open into `dev` at the head your claim recorded, its checks green or still running, in a repo the review gate covers, and no reviewer has passed that head, the lane stays open: no close, no objection and no worktree cleanup, even past `closeAfterMin` and `mergeWaitMaxMin`. That covers a review that is queued, running, failed, escalated, ended in findings or hasn't started yet, and it holds across a supervisor restart. A PR that is merged or closed, moved to another head, or has a failed check stops holding, whatever its review record says. The hold ends once those PRs are merged. Findings are reported to the Dori (`REVIEW_FINDINGS`) and sent to you.
   Review findings come back to you as `[LEAD] not done`; `dori lane status` lists each finding. Answer every finding in `review-response-<jobId>.json` in `DORI_LANE_OUT` as `fixed` (commit, verify and push the fix first) or `disputed` (with the reason and its code or test evidence); when every finding is disputed, the same head is fine. Then claim done again: a new reviewer reviews that claim with the previous findings and your answers. After 2 review rounds ending in findings, 2 stale re-schedules, or 60 minutes from the first review request, automatic review stops and the owner gets one decision: continue (the last findings come back to you and the limits start again), dismiss the findings and re-review the same head, or hold. There is no merge without a review. Apart from that decision, none of these limits resets on a new claim, a new lane, or a reopened PR. Your thread's status message shows where each of your PRs stands in review.
4. Closing closes your tab and queues your worktrees and merged branches in the close receipt; it removes nothing itself. The watcher's next pass removes each queued worktree once it is clean and has no commit that no remote has, then deletes its merged branch, and reports `WORKTREE_CLEANED` and `BRANCH_CLEANED`; a worktree that is not clean then (for example untracked files) stays until it is. omo's own `.omo/omo.jsonc` migration (`_migrations`) and `.omo/omo.jsonc.bak.*` backups do not make a worktree dirty. A lane that has not closed never loses a worktree to that sweep, even after its PR merged. A worktree that is already gone when the close runs (for example removed by hand) does not stop the close: the Done signals run in `leadCwd` and the receipt lists it as already removed.

## If the Dori objects, or a check fails

You get `[LEAD] not done: the Done check of <key> did not pass. Read the reasons with dori lane status <key>, ...` in your pane, and the lane goes back to not-done. Run `dori lane status <key>`: its `objection.reasons` lists what failed. This happens when:

- the Dori objects;
- a `Done =` signal does not read back live;
- there is unpushed work (the reason names the path).

Fix every reason, then claim again. A new claim starts a fresh 5-minute window.

## Messages from the supervisor

A `[LEAD]` line that ends with `dori report ack <id>` (for example failing CI on your PR) needs that confirmation: run `dori report ack <id>` once you have read it, then act on it. Keep your own CI wait until the PR is green; the message does not replace it. Never wait for the merge. Without the ack the lead is told after 20 minutes. When your PR is green and mergeable into `dev`, the supervisor merges it for you, but only at the head SHA your done claim recorded: push everything before you claim, and claim again after any later push; a conflict with `dev` may get its own merge lane. A merge lane doesn't merge either: it pushes the resolution to the PR branch and claims done at that head, and the supervisor reviews and merges it like any lane PR.

## When the window starts

The window starts when the Dori actually receives your claim, not when you make it: a claim that waits behind a restarting lead still gets the full 5 minutes after it arrives, and your `[LEAD]` line says so instead of naming a time. A brief that declares `autoClose: machine` on a line of its own (its `Done =` signals settle it alone) closes 5 minutes after the claim without waking the Dori; the footer says so. An objection or a failing signal still reaches the Dori as usual.

## What you may touch

`dori launch` sets `DORI_LANE_KEY` in your lane. From inside it, `claim-done`, `object-done`, `close`, `pause` and `resume` work only on your own key, and you may not run `dori send` at all: ask the owner with `dori report <key> question --text ...` and the Dori relays the answer. You may not run `ack`, `handled`, `launch`, `adopt`, `hold` or `lead-restart` at all. Anything else exits 1 with `LANE_PERMISSION_DENIED`. Ask the Dori instead. A manual `dori close` runs the same worktree checks as the watcher and refuses with `REFUSED <key>: ...`; only the Dori uses `--force`. A lane the owner cancelled, or whose Done can never hold, is closed by the Dori with `dori close <key> --cancelled --reason TEXT`: no Done check, recorded as cancelled; a lane cannot run it.
