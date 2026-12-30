# Task Workflow

This document describes how a task moves from planning to done, and what Toodo records
along the way.

Toodo is a tracker. It keeps the task DAG and the memory of the work: descriptions,
notes, decisions, refs, and a timestamped status history. It doesn't run the work.
Preparing a worktree, implementing, recording commits, opening a pull request, and
noticing a merge all happen outside Toodo, done by Dori, Toodo's executor (or by a person
or another agent doing the work). That executor tells Toodo what happened by changing
the task status through MCP or the web app.

## Task States

```
            start_task           update_task           complete_task
                              status in_review
planned -----------------> in_progress ---------> in_review ---------> done (completed)
   ^                           |                      |
   |                           +---- complete_task ---+--------------> done (completed)
   +------- pause_task --------+----------------------+
                               |                      |
                               +---- conclude_task ---+--------------> done (not_adopted)

planned ------------------------- conclude_task ---------------------> done (not_adopted)
```

| State | Meaning |
| --- | --- |
| `planned` | Nobody works on the task: it wasn't started yet, or it was paused. |
| `in_progress` | Someone recorded the start of the work with `start_task` (or "Start" in the app). |
| `in_review` | The work awaits review. The executor sets this with `update_task` and `status: "in_review"`, usually with a `pr:` ref once it opened a pull request. A Dori lane does it when it claims done. |
| `done` | Finished. Its `resolution` says how: `completed`, or `not_adopted` (concluded without adopting the work; it still releases its dependents). Tasks finished before the tracker-only model may read `merged`. |

A `planned` task that was worked on before shows as **paused**. Pausing isn't a separate
state: `pause_task` moves an `in_progress` or `in_review` task back to `planned` and
records the required reason in its status history, not as a note.

A task can also **wait** until a time: `wait_task` (or "Wait until..." in the app) pauses
an `in_progress` or `in_review` task until then, and a `planned` task keeps its status.
The task shows as waiting with the time and the status it returns to, and its status chip
reads "Planned" with the time left, e.g. `Planned ~7d`: a waiting task is neither ready
(`list_tasks` and `get_task` report `ready: false`) nor blocked, and the status filter
lists it under Planned. The time left is in minutes under an hour (`~45m`), half hours
under a day (`~1.5h`), days under two weeks (`~7d`), then whole weeks, months, and years
(`~3w`, `~5mo`, `~2y`), each rounded down. When the time
passes, the server returns it to that status on its own, within a few seconds, also when
the time passed while the server was stopped: then it happens at the next start. Calling
`wait_task` on a waiting task moves the time; `end_wait` ("End wait" in the app) returns
it now. Any other status change ends the wait, e.g. resuming or concluding the task by
hand. A task that was `in_progress` stays paused when a prerequisite added during the wait
is not done yet; a blocker note names it. An archived task, or a task of an archived
workspace, keeps its wait as it is while archived; once restored, a wait whose time has
passed ends at the next check, as for a server that was stopped. The pause and the return are status changes
like any other, so they appear in the history and as `task-status-changed` events; a
waiting `planned` task does not change status and records its wait as progress notes.

A wait is set on one task at a time, for that task's own reason. Toodo has no bulk wait,
and agents must not put every task, or a batch of tasks, on wait at once, e.g. because
they ran out of usage; such a stop is not a property of the tasks.

Whether a `planned` task can be started isn't a state either. It is **ready** once every
task it depends on is `done`, whatever its resolution. MCP's `list_tasks` and
`get_task` give each task `ready` and `blockedBy`, the prerequisites that aren't done
yet.

Every state change is recorded with its time in the task's status history, and a status
event can carry a note: the start reason, the pause reason, or the completion note. That
history feeds the timeline view and the review report (see
[architecture.md](architecture.md#task-timeline)).

## Completion Criteria

Criteria are structured data on the task, never parsed from its description. Each has a
text, a kind, a state (`pending`, `met`, or `failed`), the evidence of its last check, and
who checked it when. There are two kinds:

| Kind | Checked by | Met when |
| --- | --- | --- |
| `manual` | a person in the app, or the executor through MCP (`check_criterion`, evidence required) | someone checks it |
| `url` | Toodo, when the task is completed | a GET of its target, an http(s) URL on a public address, answers 2xx without a redirect |

The `url` check is the only outside call the server makes. Toodo never checks whether a
pull request merged or CI passed; the executor checks that before it completes the task,
and records it as a `manual` criterion if the task needs it written down.

Criteria are set when the task is created (`create_task`) and can be edited until the
task is done (`update_task`, or one at a time with `add_criterion` and
`remove_criterion`). Changing the text, kind, or target of an existing criterion appends
a decision note with its previous wording and the reason, which MCP's `update_task`
requires as `criteria_reason`. Removing a criterion, with `remove_criterion` or by leaving it
out of `update_task`'s criteria, appends the same note with its wording and any checked
evidence; MCP requires the reason as `remove_criterion`'s `reason` or as `criteria_reason`.
Criteria of older kinds were turned into `manual` criteria by a
migration, met when they had been met before.

`complete_task` is rejected while a `manual` criterion is unchecked or a `url` criterion
fails, and the error lists what isn't met. A task without criteria completes when someone
calls it. Done tasks keep their criteria as a record.

## Lifecycle

### 1. Register a workspace

A workspace is a group of tasks. It has a name, an optional Markdown description, and an
optional repository reference: a free string such as `Dubusoft/toodo` or
`slack:<channel>`. Toodo doesn't interpret it. A GitHub `owner/repo` value is shown as a
link. There's no directory or branch, so work that has no repository fits too. A workspace
can also name the machine it lives on (the server's host or a Dori runner), which the
navigation shows it under; without one it sits under the machines its lanes run on.

Create one in the app or with `create_workspace`, change it with `update_workspace`, and
archive it with `archive_workspace`. Archiving takes its tasks with it; they stay in the
review report.

### 2. Plan tasks

Create tasks in a workspace and declare which ones depend on which, also across
workspaces. Toodo rejects any dependency that would close a cycle, from either side.
Context that doesn't block goes in a **related** link (`add_related`,
`remove_related`). The creation time is recorded as the task's `plannedAt`.

Each task has a type (`feat`, `fix`, `modify`, `refactor`, `docs`, `test`, `chore`,
`rnd`), a title, and a description. Optional fields are labels, an estimate, a due date, criteria,
and refs, which can carry an issue reference (Toodo creates no issues).

Refs are an ordered list of strings without duplicates, by convention
`<kind>:<value>`: `lane:<key>`, `slack:<thread>`, `pr:<url or number>`,
`branch:<name>`, or a plain `http(s)://` URL, which is shown as a link. Toodo stores them
as given. `create_task`, `update_task`, `start_task`, and `complete_task` append refs,
`update_task` with `remove_refs` removes them, and `search_tasks` searches them.
`current_task` finds a task by one, e.g. `{"ref": "lane:search"}`.

`create_plan` creates several tasks with their dependencies in one call.

### 3. Start

`start_task` records that work on a ready `planned` task begins, with an optional reason
and refs. The task moves to `in_progress`, `startedAt` is recorded, and the reason goes
into the status history. Toodo creates nothing else. A task with a prerequisite that
isn't done is rejected, and the error names that prerequisite.

`resume_task` continues a paused task the same way, with an optional note. `startedAt`
stays the time of the first start.

Autopilot leaves a task a person paused alone until they resume it, even when it never ran
the task before. A task that paused only because an unfinished prerequisite was added starts
by itself once its prerequisites are done.

In the web app, Resume on a paused task marked for autopilot asks Dori to run it again
instead of changing its status. The task stays `planned` and shows "Waiting to start"
(`resumeRequestedAt`) until its open lane goes on or, when it has none, autopilot starts a
new one; a full machine or spent usage only delays that. When that start fails before the
task is in progress, Dori pauses the task again with the reason, and Resume can be pressed
anew. The request resolves the task's open blockers, as a start does. Any status change, a
wait, or taking the task off autopilot drops the request.

Pause in the web app also stops the task's agent: Dori pauses the goal and the running turn
of every open lane that works on the task, and only then is the task paused. The lanes and
their worktrees stay open, and Resume has the same lanes go on, whether autopilot or a
person started them. When a lane does not confirm that it stopped or went on (its machine
is not connected, or Dori does not run), the task keeps its status and the app says why, so
the user can press the button again. A lane that was paused while its running turn did not
stop shows as "Still working" rather than "Paused"; Dori keeps stopping the turn, and the lane
shows as paused once it stopped. A lane that claimed done has nothing left to stop and
its pull request would still merge, so its task is not paused; a message to the lane takes
the claim back. A pause by `pause_task`, a wait, or a new prerequisite changes only the task,
and its lane keeps working.

### 4. Record progress

While work goes on, the executor writes down what matters for later; what belongs in each kind of
note is defined in [`fields.md`](../server/src/mcp/shared/fields.md):

- `add_progress_note` with kind `progress` or `decision`. The review report lists decisions on their
  own. A decision stands until another replaces it (`supersedes`) or it is withdrawn, with `close_note` or in the
  task's details in the web app.
- `report_blocker`. A blocker shows as a "Blocker" chip and
  puts the task under "Needs attention" until it is resolved, with `close_note` or in the task's
  details in the web app, the task starts or resumes, or the task is done. A progress note leaves it open.
- `pause_task` with a required reason when the work stops for now, and `resume_task`
  when it can go on.
- `wait_task` with a time when the work can only go on later, e.g. after a reply; the
  task returns to its status on its own then, or with `end_wait`.

Work found during a task that the task needs before it can finish becomes a
**prerequisite** of that task, never a dependent. Adding a prerequisite that isn't done
to an `in_progress` task pauses it, and a blocker note names what it waits on. The
blocker closes, and the task shows as ready again, once those prerequisites are done, or
are removed.

### 5. Review

When the work awaits review, the executor moves the task to `in_review` with
`update_task`, passing `status: "in_review"` and a ref for what's under review, such as
`pr:<url>`. Toodo records `reviewAt`. Review itself happens wherever the executor put the
work.

A Dori lane keeps its task in step with the lane. Its done claim moves the task to
`in_review` with a `pr:<url>` ref per claimed PR, and pausing or resuming the lane pauses
or resumes the task. When the lead objects that the lane isn't done, or the owner writes to
the lane after its done claim, Dori returns the task to `in_progress` with `pause_task`
then `resume_task`, because `in_review` can't go straight back to `in_progress`.

The owner can also work with an agent without a task: Open lane, in a workspace or on the Agents page, opens a Dori lane
there with its folder prepared. The machine it opens on shows beside the button, where the owner may pick another; a
machine that cannot open it says why. While the workspace's machine has no room or is away, the lane opens on another
connected machine that has the workspace's repository; when none has room, it does not open and the app says why. A lane
never moves off a picked machine. The owner writes to it in its conversation and ends it with End lane; no task is
created or changed while it is open.

Once a lane the owner opened ends, by End lane or because its agent exited, Dori records it. A separate lane reads a copy
of the conversation with its secrets masked, over every session the owner started or resumed in the lane and only for the
time it was open there, and writes down what was done, each decision with its reason and who took it
(the owner, the owner on the agent's proposal, or the agent), the pull requests, commits and files, and what is left. Dori
checks that against the conversation before it writes it to Toodo:

- A lane opened for a task is recorded in that task's notes. The task's status stays as the lane's end left it.
- Work in a lane without a task gets a task of its own in the workspace, completed when it is finished and paused when
  something is left. Work on an open task of the workspace is added to that task's notes instead.
- A conversation in which nothing was worked on or decided makes no task.
- The result files the lane left in its output folder, such as a plan, a report or SQL, are attached to the task of the
  work that made them; a `report.md` or `not-adopted.md` becomes a document of that task instead. A file that is not
  attached is named with the reason in a note on the task: it is a draft, holds a secret, is larger than 256 KB, or could
  not be fetched.

The task's `lane:<key>` ref opens the original conversation (Open work), which stays on the machine the lane ran on.

### 6. Complete

Once the work shipped and its criteria hold, the executor checks the `manual` criteria
with `check_criterion` and calls `complete_task` with an optional note and refs. Toodo
runs the `url` checks, moves the task to `done` with resolution `completed`, records
`completedAt` and the note, and the task no longer holds back its dependents: each one
becomes ready once its other dependencies are done too. In the app, "Complete" does the
same.

Work that ends without being adopted, typically research, is concluded instead.
`conclude_task` takes a required completion note and ends the task as `not_adopted`. The
work wasn't needed, so its dependents are released as if it had completed; each one becomes ready once its other dependencies
are done too, and the last one announces it with a `task-ready` event. A `planned` task
can be concluded as well, without starting it first, e.g. an idea that is dropped before anyone works on it; its
prerequisites don't have to be done. In the app, "Conclude" does the same.

When another task's work shipped this one, call `conclude_task` with outcome
`shipped_with` and `shipped_with` set to that task's id. The task counts as done and no
longer holds back its dependents; each one becomes ready once its other dependencies are
done too. This also corrects a task already concluded as `not_adopted`, as does Set
outcome (`set_task_outcome`) with `completed`. Since a `not_adopted` task already
released its dependents, the correction changes no readiness and sends no `task-ready`.

The completion note can be edited later in the app.

### 7. Reopen

A task completed or concluded by mistake is reopened with `reopen_task` (or "Reopen" in
the app) and a reason. It moves back to `planned`, paused if it was started; its
resolution and completion note are cleared, and a progress note keeps the reason with the
earlier outcome. Reopening is rejected while a task that depends on it has started.

### 8. Delete

`delete_task` (or "Delete" in the app) archives the task record. It touches nothing
outside Toodo. An archived task leaves the task lists and stops holding back its
dependents, but keeps its history and notes, and the review report still counts it.
Settings > Trash restores an archived workspace or task, or deletes it for good after a
confirmation.

Only `planned` and `done` tasks can be deleted; pause an `in_progress` or `in_review`
task with `pause_task` first. `delete_done_tasks` (or "Delete done" on the app's done
group) archives every `done` task of a workspace at once.
