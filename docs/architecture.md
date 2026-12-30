# Architecture

This document describes the domain model and the main components of Toodo.

## Purpose

Toodo does two things. It keeps tasks and the dependencies between them as a DAG, so
it's always clear what can start now and what waits on what. And it keeps the work
memory of every task: what it's for, what was decided, what blocked it, why it started,
paused, or ended, and when each of those happened.

Executing the work is the job of Dori, Toodo's executor, which ships in this repository
(`dori/`) and is the agent the chat names by default. Worktrees, branches, coding agents,
pull requests, CI, and merges happen outside the Toodo server, run by Dori (or by a
person or another agent doing the work). That executor writes the results
into Toodo through MCP or the web app: it starts the task, adds notes, moves the task to
review, and completes or concludes it. The server runs no git, gh, ssh, or agent
commands.

The same records feed the year-end performance report. For every task Toodo can answer
when it was planned, started, sent to review, paused, and completed, and show how tasks
depended on each other over time. Timeline data is therefore part of the domain, not a
UI detail: it's recorded at the moment each change happens.

## Domain Model

### Workspace

A group of tasks, usually the work on one repository. A workspace doesn't need a
directory or a repository; a channel or a project fits too.

| Field | Description |
| --- | --- |
| `id` | Stable identifier. |
| `name` | Display name. |
| `description` | Optional Markdown about the workspace. |
| `repository` | Optional free text naming where the work lives, such as `Dubusoft/toodo` or `slack:<channel>`. Toodo doesn't interpret it; a GitHub `owner/repo` form is shown as a link. |
| `machine` | Optional machine the workspace lives on, as Dori labels its runner (`local` for the server's host). The navigation shows the workspace under it; unset, the workspace sits under the machines its lanes run on, else under the server. Dori places a lane of one of its tasks there when no `--machine` or runner repo match decides first, its runner is connected, and that runner declares the repository; otherwise `placement.defaultMachine`. |
| `archivedAt` | Set when the workspace is archived (removed from the app); `null` otherwise. |

MCP tools: `list_workspaces`, `create_workspace`, `update_workspace`,
`archive_workspace`.

### Task Types

A fixed set; users can't define their own types for now.

| Type | Use for |
| --- | --- |
| `feat` | A new feature. |
| `fix` | A bug fix. |
| `modify` | A change to existing behavior that is neither a new feature nor a bug fix. |
| `refactor` | Restructuring code without changing behavior. |
| `docs` | Documentation-only changes. |
| `test` | Adding or changing tests only. |
| `chore` | Build, tooling, dependency, or maintenance work. |
| `rnd` | Research and development: exploring an approach whose result may be not to adopt it. |

### Task

A unit of work inside a workspace.

| Field | Description |
| --- | --- |
| `id` | Stable identifier. |
| `workspaceId` | Owning workspace. `move_task` (or the workspace picker in the task's details) moves a task, in any status, into another live workspace; everything else about the task stays, since its links and refs may cross workspaces anyway. |
| `type` | Kind of change, one of the [task types](#task-types). |
| `title`, `description` | What the task is for. |
| `estimate` | Optional expected size: an amount greater than 0 in `hours`, `days` (24 hours), `weeks` (7 days), or `months` (30 days) of active work. Reviews compare it with the task's active time. |
| `dueDate` | Optional calendar day (`YYYY-MM-DD`) the task should be done by. It's met when the task is completed before the end of that day in local time. |
| `labels` | Free text such as a project or goal; each trimmed, at most 40 characters, without commas, at most 20 per task. |
| `autopilot`, `autopilotAt` | Whether the task is marked for autopilot, and since when: an executor may take it up on its own once it is ready. Set on creation or edit, by the user in the app or by an agent the user asked; `list_tasks` with `autopilot: true` lists the marked tasks. Toodo stores the mark and never starts work itself. |
| `resumeRequestedAt` | When the user asked, with Resume in the app, that autopilot run the paused task again; `null` when nobody did or once its status changed. While it is set, the task stays `planned` and shows as waiting to start; see [workflow.md](workflow.md#3-start). |
| `status` | `planned`, `in_progress`, `in_review`, or `done`; see [workflow.md](workflow.md#task-states). |
| `resolution` | How a `done` task ended: `completed`, `not_adopted` (concluded without adopting it), or `merged` (historic, for tasks completed before the tracker-only model); `null` for every other status. |
| `dependsOn` | IDs of tasks that must be done first; see [Task Dependencies](#task-dependencies-dag). |
| `related` | IDs of [related tasks](#related-tasks). |
| `issue` | A linked GitHub issue that a task may carry. Toodo doesn't create issues; record an issue as a ref. |
| `refs` | Where the work is tracked or discussed; see [Refs](#refs). |
| `notes` | Progress, blocker, and decision notes; see [Notes](#notes). |
| `completionNote` | The conclusion of a `done` task; required for a `not_adopted` one. |
| `criteria` | Completion criteria; see [Completion Criteria](#completion-criteria). |
| `timeline` | Status history; see [Task Timeline](#task-timeline). |

What belongs in each field, and what doesn't, is defined once, in
[`server/src/mcp/shared/fields.md`](../server/src/mcp/shared/fields.md), which every agent reads.

Long texts such as reports are **documents** (table `task_documents`, one per task, name, and
source such as `lane:<key>`; `source` is empty when there is none). `put_task_document`
writes one: a changed body replaces the old one and raises `revision`, the same body changes nothing. A task holds at most
20, each up to 256 KiB. They aren't part of a task in lists: `get_task` names them, and
`get_task_document` reads one in parts.

Tasks completed before the tracker-only model may also carry a pull request snapshot and
commit records. Those are kept read-only for past reviews; nothing new is recorded in
them.

### Task Dependencies (DAG)

- There's one DAG across all workspaces: a task may depend on a task of another
  workspace, for example an application change that needs a library change first.
  Edges must never form a cycle, including cycles through several workspaces, and a task
  can't depend on itself.
- A task is **ready** when it's `planned` and every task it depends on is `done`, in
  whichever workspace it lives. Finishing a task can release dependents in other
  workspaces. Readiness is derived from the DAG whenever it's needed and is not a status.
- `start_task` is rejected while a prerequisite isn't done; the message names it.
  Dependents can be planned at any time.
- A `done` task releases its dependents whatever its resolution: `completed`, `merged`, or
  `not_adopted`. Concluding work as `not_adopted` means it turned out not to be needed, so
  it no longer holds anything back. Correcting an outcome later (Set outcome, or
  `conclude_task` with `shipped_with`) changes neither the status history nor readiness.
- Dependencies change while a task is `planned` or `in_progress`. A new prerequisite that
  isn't done pauses an `in_progress` task in the same transaction (back to `planned`,
  with a status event naming the prerequisites it waits on).
- An archived task is left out of the DAG: its edges are kept but no longer hold back
  their dependents, and no new edge can reach it. Restoring it brings its edges back, and
  is rejected if they would close a cycle with edges added meanwhile. A workspace can't be
  archived while a `planned` task of another workspace depends on one of its tasks.
- A topological order of the DAG is the suggested execution order.

### Related Tasks

- Tasks can also be **related**: context worth reading together, such as an earlier task
  whose decisions a new one builds on, or a follow-up of research that wasn't adopted.
- A related link is symmetric, may cross workspaces, and never affects readiness or
  starting a task; only dependencies do. Table `task_relations` stores each link once,
  from the lower task ID to the higher one, and purging a task drops its links.
- Related links are set through MCP (`add_related`, `remove_related`).

### Refs

A task's `refs` say where its work is tracked or discussed. They're an ordered,
de-duplicated list of strings (rows of `task_refs`, one per ref at its position, in the
order they were added; an index on the ref lets `current_task` find its tasks directly). The convention is `<kind>:<value>`, for example `lane:<key>`,
`slack:<thread>`, `pr:<url or number>`, or `branch:<name>`; a plain `http(s)://` URL is
shown as a link. Toodo stores refs without interpreting them.

- `create_task`, `update_task`, `start_task`, and `complete_task` append refs;
  `update_task` with `remove_refs` drops some.
- `search_tasks` searches refs along with the rest of the task.
- `current_task` finds a task by a ref (for example `ref: "lane:search"`). Without a ref,
  the executor reads its task with `get_task` by ID.

### Notes

Notes are timestamped Markdown entries on a task (table `task_notes`) that don't change
its status. There are three kinds:

| Kind | Added with |
| --- | --- |
| `progress` | `add_progress_note` |
| `decision` | `add_progress_note` with `kind: "decision"` |
| `blocker` | `report_blocker` |

Each note keeps who wrote it (`author`: `agent` over MCP, `user` in the web app, `toodo` for
the notes the server words itself, `null` when it is older than authors) and whether it still
stands (`closedAt`, with `closedNote` saying why). A decision closes when another one replaces
it (`supersedes`, kept as `closedBy`) or `close_note` withdraws it. A blocker closes with
`close_note`, when its task starts, resumes, or is done, and, for the server's own blocker on
unfinished prerequisites, once none is left. `close_note` is both the MCP tool and the command behind
the Resolve and Withdraw buttons of a task's details; a note that is already closed is refused.
`decidedBy` says whether the owner or an agent took a decision. A note sent with an `effect_key` is
stored once per key in its task, so a retry adds nothing.

Decisions are the task's work memory. `get_task` returns them with the other notes,
`get_task_context` those in force, and the review report lists them, so a later task (found
with `search_tasks` and read with `get_task_context`) can see what was decided and why without going
back to chat logs or pull requests.

### Completion Criteria

Each task has an ordered list of criteria (table `task_criteria`): text, kind, target,
state (`pending`, `met`, `failed`), evidence, and who checked it when.

| Kind | Checked by |
| --- | --- |
| `manual` | A person or the executor, with `check_criterion` and evidence. |
| `url` | Toodo itself: an HTTP GET of the target passes on a 2xx response. This is the only outside call the server makes; it reaches only public addresses, without a proxy, and does not follow redirects. A result counts only for the target it checked. |

`complete_task` succeeds once every `manual` criterion is checked and every `url`
criterion passes. Toodo doesn't check whether a pull request merged; the executor checks
that before it calls `complete_task`. Older criterion kinds (`pr_merged`,
`pr_open_ci_green`, `branch_merged_locally`, `command`) were turned into `manual`
criteria by a migration, checked when they had been met. See
[workflow.md](workflow.md#completion-criteria).

### Task Timeline

Every task keeps an append-only status history. Each entry is a `TaskEvent`:

| Field | Description |
| --- | --- |
| `taskId` | Task the event belongs to. |
| `status` | Status the task moved to. |
| `at` | Time of the change, in seconds since the Unix epoch (UTC), from the server's clock. Shown in the local time zone. |
| `reason` | The note recorded with the change, or `null`. |

Status changes carry their reasons, so the history explains itself:

- `start_task` takes an optional `reason`: why the work starts now.
- `pause_task` requires a `reason`. It and the note of `resume_task` are recorded in the
  status history, not as task notes. A task paused by a new prerequisite records the
  prerequisites it waits on, and reopening records why.
- `complete_task` and `conclude_task` record their `note`, which is also the task's
  completion note.

The task details list these under Timeline, in one list with the changes that have no reason.

The task details show first what matters in the task's status and fold its records to one line
each, with a count or summary. The actions, open blockers, and what the task waits on stand under
the title. A task that is not done then shows its description, criteria, linked tasks, and results
(links, documents, and files), and folds its notes and timeline. A done task shows its conclusion
and results, and also folds its description, linked tasks, and the criteria it met; a criterion
that was not met never folds.

- Creating a task records its initial status (`planned`). Every later status change
  records one event in the same transaction as the change itself. Dependency changes
  don't change a status, so they record nothing.
- Events are never edited or deleted on their own. Deleting a task or its workspace
  archives it (`archived_at` on `tasks` or `workspaces`): it leaves the task lists and the
  DAG, but its history and links stay, and reviews still report its work, marked
  archived. Settings > Trash restores it (`restore_task`, `restore_workspace`) or
  deletes it for good (`purge_task`, `purge_workspace`); only that purge removes its
  events, and it accepts archived items only.
- The milestones used by the timeline view and reports are derived from the history:

  | Milestone | Derived from |
  | --- | --- |
  | `plannedAt` | The first event (task creation). |
  | `startedAt` | The first move to `in_progress`; resuming a paused task keeps it. |
  | `reviewAt` | The first move to `in_review`. |
  | `completedAt` | The latest move to `done`, cleared when the task is reopened after it. |
  | `reopenedAt` | The latest move out of `done`, which only reopening makes; each such event is marked `reopened`. |
  | `pausedAt` | The latest move back to `planned` after `startedAt`, cleared when the task is started again. |
  | `lastReviewAt` | The latest move to `in_review`; later than `reviewAt` when the task went back to review. |
  | `activeSeconds` | Seconds spent `in_progress` or `in_review` up to the latest status change, pauses left out. |
  | `pauseCount` | How often the task moved back to `planned` after `startedAt`. |

  When a task became ready isn't recorded: it's the `completedAt` of its last
  dependency to be done.

- Tasks created before status history existed have no events; their milestones are
  unknown and aren't guessed.

### Historic Records

Before the tracker-only model, Toodo recorded the commits of each task branch and a
snapshot of each merged pull request (size, reviews, merge time). Schema version 71
dropped those rows, so no review has commit counts or changed lines any more; only
reviews saved before then still carry them.

## Timeline View

The dependency graph is drawn on a time axis instead of as a free-form layered DAG, so
the same picture shows both what depended on what and when it happened. The timeline
belongs to the "All workspaces" view, where it's the default (a workspace's own view is
a task list): it draws the tasks of every workspace together, each bar labeled with its
workspace, and can be narrowed to one workspace. Narrowed, prerequisites from other
workspaces are still drawn, dimmed and labeled with their workspace. A task list shows its
tasks in the order of the timeline's rows, top to bottom, oldest work first; its done tasks
are folded away until asked for.

The app loads tasks in pages so its first screen stays quick however long the history
grows: every open task, the 100 newest done tasks, and the done tasks open ones depend
on. Where done tasks are shown (the timeline with a status filter that includes them, or
the task list with its done tasks unfolded), "Load older finished tasks" loads the next 100.

- It reads like a Gantt chart: a time axis header (coarse dates above fine dates or
  hours) stays at the top while the rows scroll, and a cursor marks the current time,
  refreshed every 30 seconds.
- Each task is a bar whose ends follow its status:
  - Never started (`planned` without `startedAt`): a fixed-width bar attached to the
    current-time cursor, moving with it. One that waits until a later time (`wait`)
    starts at the end of the wait instead, when it can be started.
  - Being worked on (`in_progress`, `in_review`): fixed at `startedAt`, its end attached
    to the current-time cursor.
  - Paused or done (`planned` after a start, `done`): fixed from `startedAt` to
    `pausedAt` (drawn faded) or `completedAt`. A paused task's pause is a dashed line
    from `pausedAt` to the current time; when the task waits until a time, the line runs
    to the end of the wait, where a fixed-width box shows when the work can go on.
  A started bar is split into phases from the status history: in progress, in review,
  and paused (back in `planned` until the task was resumed), so a paused and resumed
  task shows its pause as a gap. Without history the phases come from the milestones:
  in progress (`startedAt` to `reviewAt`) and in review (`reviewAt` to the end).
- The wait before a bar is drawn lighter than the bar, so bar length still reads as
  work: a marker at `plannedAt` and a dashed line from it to the bar, with a tick at
  the `completedAt` of its last prerequisite when the task became ready later than it
  was planned. The axis starts early enough to show the earliest `plannedAt`.
- Every task has its own row. Rows are in dependency order: a task comes after all the
  tasks it depends on, otherwise in order of start time. Work in progress keeps its chain
  together: the tasks that depend on an active task (in progress or in review), directly
  or through others, follow right after their last prerequisite, and a done prerequisite
  of an active task (shown when the status filter includes done ones) sits right above
  it. Only statuses and dependencies move a row, so the order holds while time passes and
  through filter changes. A task that hasn't started is
  also placed to the right of its prerequisites' bars, so a chain of waiting tasks reads
  left to right from the current time. Its bar is as long as its estimate at the current
  scale, or a small fixed box without one; its label sits past the bar's right end when
  it doesn't fit inside. The label of a bar that starts left of the visible range is
  pinned to the left edge behind a chevron, so rows stay readable while their bars are
  cut off.
- "Earliest task" pans to the bar that starts first, and "Today" back to where the
  timeline opens.
- Dependency edges run from the prerequisite's bar to the dependent's bar.
- The visible range can be zoomed (hour, day, week, month) and narrowed to a period such
  as a calendar year, the unit of a performance report.
- Started or closed tasks without the milestones to place them (tasks created before
  status history existed) are listed beside the timeline instead of on it.
- Dependencies can still be added and removed in this view, with the same rules as in
  the task list.
- A task with a due date gets a vertical marker at the end of its due day, inside its
  row and behind its label, and the axis reaches far enough to show it. A task done after
  that day, or still open past it, is outlined in red, and so is its marker.

## Plan View

"Plan" in the "All workspaces" view (`?view=plan`) shows whether a quarter or a year of
planned work fits, before it slips. The view switcher offers it once a loaded task has an
estimate; until then `?view=plan` shows the timeline. Like the timeline it can be narrowed
to one workspace, and the search, status, and type filters apply.

- Each task counts in the calendar quarter or year of its due date, with its estimate
  converted to seconds as everywhere else (a day is 24 hours, a week 7 days, a month 30
  days). Done tasks count, since their work filled the period; tasks that weren't
  adopted don't.
- Periods run without gaps from the earliest due date to the latest, and always include
  the current one. Each lists its tasks, the summed estimate, the part of it already done,
  and how many of its tasks have no estimate and so are left out of the sum.
- Tasks without a due date are listed apart under "No due date", with their summed
  estimate.
- The capacity is an amount of work per quarter in an estimate unit; a year holds four
  quarters. A period whose summed estimate is more than its capacity is highlighted as
  over capacity, with the excess; without a capacity, no period is highlighted. Its fields
  are folded behind a button that names the capacity set, or offers to set one; folded,
  only the line saying whether every period fits shows, once a capacity is set. The
  capacity is saved in this browser only (`localStorage`), like the theme, so each device
  keeps its own.

## Review

A report of the work recorded in a period, across all workspaces, for status updates and
for the year-end report. Its numbers and task lists come only from recorded facts: the
status history and its reasons, task types, labels, refs, completion notes, and decision
notes, plus the read-only [historic records](#historic-records) of past periods. A period
can also have a [summary](#review-summaries), which an agent writes from those records. The
screen, the Markdown report, and the printout show it in a section of its own, with the time
of the records it was written from.

- The user picks a week (from any first day, by default the Monday of the current week),
  a calendar month, quarter, or year, or a custom range of days. The `review_period`
  command takes the first and last day, and the server turns them into the half-open
  period `[start, end)` from midnight of the first day to midnight after the last day in
  its review time zone, so the same days give the same numbers on every device.
- The review time zone is a server setting (`settings` table), changed from the Recap
  page (Export > Change time zone) or with `set_review_time_zone`; until one is set, it's
  the server's own time zone (UTC when that has no IANA name). The review's monthly counts
  are in it too.
- A review is kept by exporting it to a file; the app and the server save none. Reviews
  saved by earlier versions stay in `review_snapshots`: their reviewed tasks as JSON, the
  names of their workspaces, the time zone, and the Markdown and CSV reports. Saved recaps,
  shown only when there are some, opens one exactly as it was saved, with durations and due
  dates judged at that time, and exports or deletes it. They are kept until deleted and
  aren't merged by `toodo-server import`.
- The review can be narrowed to one workspace and to one label; the label filter shows
  only when the period has labels. The screen and the exports cover the narrowed tasks.
  Filters that match nothing offer Clear filters. A period without records offers the
  period before and has no Export.
- A task is in the review when it reached a milestone in the period (or, for past
  periods, got a historic commit record in it). Its outcome is the most advanced
  milestone reached in the period, in this order:

  | Outcome | Reached in the period |
  | --- | --- |
  | Completed | `completedAt` |
  | In review | `reviewAt` |
  | Started | `startedAt` |
  | Worked on | No milestone, but a historic commit record |
  | Planned | `plannedAt` |

- The Markdown report starts with the [summary](#review-summaries) of its workspace and days
  when there is one: its lines, the time of the records it was written from, and how many
  tasks were finished or reopened since. The numbers follow under "Counts". Without a summary
  they come first, under "Summary". A report narrowed to a label, or in another time zone
  than the review's, has none, and the CSV never does.
- The Markdown report lists each task once, under its outcome, with its workspace, the
  day of the outcome, its conclusion (the first sentence of its completion note), its refs, and the
  notes left in the period. A started task also shows its active time (`in_progress` or `in_review`) against its
  waiting time (back in `planned` after its first start: paused, blocked by a
  prerequisite, or reopened, until it was started again), and each wait in the period
  with the reason its event recorded; time still under way counts until now. The CSV
  export has both as `Active hours` and `Waiting hours`.
- The screen opens with one line of numbers, leaving out any that are zero: completed
  tasks, tasks ended without changes (concluded without adopting), remaining work, and
  commits. Pull request changes show when there are values.
- A month, a quarter, or a custom period of more than 31 days counts its completed tasks by
  week (from Monday), and a year by calendar month. Each is a row that opens the recap of
  that week or month. A week that reaches out of the period shows only its days in the
  period and counts only the tasks completed on them, while its own recap has all of them.
- With more than 10 completed tasks in a shorter period, the screen sorts them into five
  sections:

  | Section | Tasks |
  | --- | --- |
  | New and changed | `feat`, `modify` |
  | Fixed | `fix` |
  | Looked into | `rnd` |
  | Upkeep and checks | `refactor`, `docs`, `test`, `chore` |
  | Ended without changes | Concluded without adopting, of any type |

  A follow-up folds under the task it came from: the first `#N` in its title that is
  another task completed in the period with a lower number. A task that ended without
  changes keeps its own row, and its follow-ups join the task above it. Related links
  play no part. A thread of a task and its follow-ups sits in the section of the original
  task. Each section shows three tasks, those with the most follow-ups first, until "Show
  N more" is pressed.
- With 10 or fewer completed tasks, in any period, the screen lists them in one open list,
  each with the first sentence of its completion note.
- "Remaining work" holds the tasks with activity in the period, not completed in it, that
  are still open now; deleted tasks and tasks finished later are left out. It starts
  folded beside the sections.
- "Details" of a task holds its labels, full completion note, active and waiting time
  (from one hour), waits, and commits.
- The screen's "Time and plan" and the Markdown report's summary give the median durations
  of the tasks completed in the period; the screen shows those of at least one hour:

  | Duration | From | To |
  | --- | --- | --- |
  | Lead time | `plannedAt` | `completedAt` |
  | Cycle time | `startedAt` | `completedAt` |
  | Active time | `startedAt` | `completedAt`, counting only time `in_progress` or `in_review` |
  | Review time | `reviewAt` | `completedAt` |

  Cycle time includes pauses and active time leaves them out, so the two together show
  how long a task took and how long it was worked on. A task without one of the
  milestones (or without status history, for active time) is left out of that median.
- The Markdown report also counts the completed tasks by task type and by workspace, and
  those of each month in a period over several calendar months. It says how many were
  concluded without adopting them, marks those "not adopted", and lists the first
  sentence of their conclusion.
- When reviewed tasks have estimates or due dates, "Time and plan" and the Markdown report
  compare the plan with what happened: the summed estimates of the completed tasks against
  their summed active time, how many completed tasks met their due date, and the late tasks:
  those completed after their due date, and open tasks whose due date passed before the
  end of the period (or before now, while the period is under way). The screen shows each
  only when it has a value. The Markdown report puts the first two in its summary and the
  late tasks in a "Late" section.
- A year review adds a "Year in review" section, also in its Markdown report, from the
  tasks completed in the year: every completed `rnd` task with whether it was adopted and
  the first sentence of its conclusion, and the three tasks whose active time overran
  their estimate the most.
  For years with historic pull request snapshots it also sums them.
- The review can be copied as Markdown, or saved as a Markdown or CSV file (one row per
  task with its milestones as local times, its resolution, its active hours so far, its
  estimate and unit, its due date and whether it was met (`On time`, `Late`, `Overdue`,
  or `Not due yet`), its completion note, and its conclusion, the first
  sentence of that note; UTF-8 with a byte order mark; a text cell
  that starts with `=`, `+`, `-`, `@`, a tab, or a carriage return gets a leading `'` so
  spreadsheet apps don't evaluate it as a formula, while numbers stay as they are). The server
  renders the reports with the `review_report` command, in the review time zone unless
  the caller names another IANA time zone, and the browser downloads the file. Agents get
  the same report from the MCP tool `review_report`, and the CLI prints it with
  `toodo review` (see [server.md](server.md)).
- Printing the review (Export > Print or save as PDF, or the browser's print command)
  leaves out the sidebar, the controls, and banners, uses the light theme, and opens every
  fold, so the page holds every task. The period's summary, when the screen shows one, comes
  right under the title.

### Review Summaries

An agent can write a short summary of a period with the MCP tool `save_review_summary`.
`review_summaries` keeps one per workspace (or for all of them) and days.

- A summary has lines and topics, each with the IDs of the tasks it rests on. The server
  refuses one with a line or topic that names no task, with a task that has no milestone in
  the period or is of another workspace, or with a task in two topics, and says every
  reason. Only the one line marked `nothingLeft`, which says that no work is left, names no
  task.
- The web app asks Dori's lead for one through `POST /api/supervisor/review-summary`: the server records the request,
  so a period is asked for once at a time, and the host hands the order to the supervisor, which wakes the lead. The
  request ends when a summary of its workspace and days is saved, by the lead or any other agent, and counts as failed
  after 10 minutes, when it can be asked for again (see [server.md](server.md)).
- The Recap screen shows the summary above the completed tasks, each line with a toggle that opens the tasks it rests
  on, and lists more than 10 completed tasks of a week, or of up to 31 days, by its topics instead of by section. It
  says which records the summary was written from and how many tasks were finished or reopened since, and never writes
  it again by itself. A recap filtered by label, or saved, shows none. Its Write summary button (with 10 or fewer completed tasks, an item of the
  Export menu) is left out without Dori and disabled while the supervisor is not connected.
- To write one, the agent reads `review_report` with `format: "brief"`: the ID, title, and
  first sentence of the completion note of each task, and the time of the records. It passes
  that time as `as_of`; without it, the summary counts as written from the records of now.
- For a month, a quarter, or a custom period of more than 31 days, that report has the summaries saved of its weeks (any
  seven days), and only the titles of the tasks none of them covers. A year takes the summaries of its months first,
  then those of weeks. A summary covers the tasks of its days up to its `asOf`, less those reopened since, and each task
  counts once. A line keeps only the tasks completed in the period or still open, so a task of a week in two months
  counts in the month it was completed in. Only summaries of the same workspace (or of all) are taken, and none for a
  report narrowed to a label or in another time zone than the review's.
- Writing a summary again replaces the old one only when the new one is accepted, so a
  refused one leaves the old in place.
- `get_review_summary` (command and MCP tool) returns the summary with what the records say
  now: `otherTaskIds`, the completed tasks of the period that no topic has, and
  `completedSince` and `reopenedSince`, how many tasks were completed in the period or
  reopened after `asOf`. The server never rewrites a summary by itself.
- Its period is judged in the review time zone. Deleting a workspace for good deletes its
  summaries, and `toodo-server import` doesn't merge them.

## Components

```
+-----------------+      +-------------------+      +------------------+
| Toodo UI (PWA)  | ---> | Toodo Core (Bun)  | ---> | Storage (SQLite) |
| React + React   | HTTP | (tasks, DAG rules,|      | (workspaces,     |
| Flow, browser   | SSE  |  lifecycle)       |      |  tasks, history) |
+-----------------+      +-------------------+      +------------------+
                                  ^
                                  | MCP (bearer token or OAuth)
                         +-------------------+
                         | Executor (agent   |
                         | or person)        |
                         +-------------------+
```

- **Server** (`toodo-server`): serves commands over HTTP (`/api/rpc/*`), events over
  server-sent events, MCP on `/mcp`, Web Push, and the web app, all on one port. It also
  handles backups, `toodo-server import`, and device access. It needs no other program
  on `PATH`. See [server.md](server.md).
- **Toodo Core**: the domain rules in `server/src/domain/`: DAG validation, readiness,
  and the task state machine. Pure logic with no I/O.
- **Web app**: React, TanStack Query, and React Flow, installable as a PWA. It shows the
  task lists, the timeline, the plan view, task details with notes and history, and the
  review.
- **MCP server** (`server/src/mcp/`): how coding agents and other executors read and
  record work while the server runs.
  - Served by `toodo-server` itself (Streamable HTTP, stateless JSON responses) on
    `/mcp` of its port (`http://127.0.0.1:47616/mcp` by default), loopback only. It shares
    the database lock with the commands and emits `TasksChanged`, so the UI refreshes like
    after any command.
  - Every request needs `Authorization: Bearer <token>`. The token is 32 random bytes,
    hex encoded, created once in `mcp-token` in the server's data directory. rmcp also
    rejects non-loopback `Host` headers against DNS rebinding.
  - Tools: `read_toodo_skill`, `list_workspaces`, `create_workspace`, `update_workspace`,
    `archive_workspace`, `list_tasks`, `search_tasks`, `get_task`,
    `get_task_context`, `get_task_document`,
    `put_task_document`, `attach_to_task`, `add_related`,
    `remove_related`, `current_task`, `create_task`, `create_plan`, `check_criterion`,
    `add_criterion`, `remove_criterion`, `update_task`, `move_task`, `add_dependency`,
    `remove_dependency`, `add_progress_note`, `report_blocker`, `close_note`, `pause_task`,
    `resume_task`, `delete_task`, `delete_done_tasks`, `reopen_task`, `start_task`,
    `complete_task`, `conclude_task`, `review_report`, `get_review_summary`, and
    `save_review_summary`. They reuse the storage rules, so cycles are rejected.
  - The lifecycle tools only record: `start_task` moves a ready task to `in_progress` and
    creates nothing else; `update_task` with `status: "in_review"` marks work that awaits
    review; `complete_task` checks the criteria and moves the task to `done`;
    `conclude_task` ends it, started or still `planned`, as `not_adopted`, or as shipped
    with another task (`outcome: "shipped_with"`). See [workflow.md](workflow.md).
  - `create_plan` creates several tasks linked to each other by key and to existing tasks
    by ID in one transaction; any failure creates nothing. `add_dependency` takes several
    prerequisites in one call and pauses an `in_progress` task they block.
  - `delete_task`, `delete_done_tasks`, `reopen_task`, and `archive_workspace` change
    nothing unless called with `confirm: true`; without it the reply says what the change would do.
  - `search_tasks` finds tasks of all workspaces (or one, or one status) by words in their
    title, conclusion (completion note), decisions, description, criteria with their evidence,
    notes, refs, and documents, or only in the `fields` named. `decisions` are those in force;
    withdrawn and replaced ones and the server's own notes are in `notes`. Tasks with every
    word in their own text besides the criteria come first. When fewer than the limit do,
    tasks with some of the words follow: first those with most of the words in that text, two
    thirds of them in the title, or all of them together with their criteria and documents,
    then by score. Rarer words count more, words in the title most, those that only a
    document has half, and those only in the criteria least. A Korean word also matches without its ending and, next to other words, by
    its first two syllables, both for less than the word as written. The best 50 of these
    tasks are ranked again: words within 100 characters of each other, or in the title, raise
    a score up to twofold. Results come best match first with their `depends_on`,
    `dependents`, and `related` IDs. A task number alone (`431` or `#431`) puts that task
    first.
  - Each result has an `excerpt` of up to 200 characters (`server/src/commands/excerpt.ts`): the start of its
    completion note, else the part of a note or the description that matches, else the start of
    its newest note or description. `match` is the passage, up to 120 characters, that has words
    the title and the excerpt do not show, with `from` naming its text; the best results get
    theirs first, and those that would take the reply past 6,000 characters get null, unless the
    search names `fields`. When a document has words of the query that the task's own text lacks,
    `document` gives its `id`, `name`, and the matching passage as `text`; otherwise it is null.
    The web app's task list runs the same search: a row found by such a document shows its name
    and passage, and pressing them opens the document over the list.
    The reply, `{ "tasks", "omitted" }`, is at most 20,000 characters; `omitted` lists the IDs of
    the tasks that did not fit. `get_task` returns
    one task with its whole history and its linked tasks, and `get_task_context`
    (`server/src/commands/task-context.ts`) what still holds of it within a length the caller
    sets. Search runs on `task_search`,
    an FTS5 table with the trigram tokenizer, ranked by bm25 with the title weighted
    highest, and on `task_document_search`, the same for the documents. A word shorter than
    three characters is looked up as the trigrams that start with it, which the `_vocabulary`
    tables of both list; the indexed texts end with two line breaks so that a word at their end
    has such a trigram.
  - Tool failures come back as tool errors with the error's kind, code, and message as
    structured content `{ "error": { "kind", "code", "message" } }`; unknown arguments
    are rejected, naming the ones the tool accepts.
  - The `initialize` instructions and the `toodo` skill (`toodo-skill.md`) share rules
    kept once in `server/src/mcp/shared/` and filled in where a template says
    `{{name}}`; see [agents.md](agents.md). They tell agents what each field holds, to search
    before planning, to read `get_task_context` before relying on a task, and to record decisions
    and blockers as they work. Toodo never prompts agents itself.
  - The coding agents card under Settings > External AI connections copies the Claude Code and
    Codex commands or an MCP client config with the URL and token (`mcp_server_info`), tests that the server accepts that
    token, and shows the last request `/mcp` turned away with its reason; Settings >
    Advanced names the server instance agents reach.
- **OAuth server** (`server/src/oauth/`): the single-owner authorization server that
  lets chat apps reach `/mcp` in public mode: at `TOODO_PUBLIC_URL`,
  read on every request so it starts without a restart. It serves discovery
  metadata, dynamic client registration and client ID metadata documents, the consent
  page (the owner approves with `web-token`), and the token and revocation endpoints.
  Grants carry an owner key and the scopes `toodo.read` and `toodo.write`; tokens and
  secrets are stored as SHA-256 hashes in `storage/oauth.ts`, while codes and pending
  consents stay in memory. Off by default, when its routes aren't mounted.
- **Web Push** (`server/src/push/`): notifications to subscribed browsers.
- **Storage**: SQLite database `toodo.sqlite3` in the server's data directory
  (`TOODO_DATA_DIR`) for workspaces, tasks, dependencies, related links, notes,
  criteria, documents, status history, reviews, and the historic records
  (`server/src/storage/`).
  - The schema is versioned with `PRAGMA user_version` and migrated forward on startup;
    a database from a newer Toodo version is refused rather than modified. Migrations
    are only appended, never edited once released.
  - Before it migrates an existing database, the server writes a backup of it,
    `toodo-pre-migration-v<version>-<time>.sqlite3`, and does not start when it can't; see
    [server.md](server.md) for the ones it keeps.
  - The search index `task_search` has the columns `title`, `conclusion` (the completion note),
    `decisions` (those in force that the server did not write), `description`, `criteria` (with
    their evidence), `notes` (all other notes), and `refs`; `task_document_search` has the name and
    body of each document. Triggers keep both in step with their tables.
  - Workspace and task IDs are never reused after a delete.
  - Writes that touch the task DAG run in one transaction: new edges are validated
    against the DAG rules, and starting a task checks in the same transaction that all
    its dependencies are done.
  - Every task status change appends a row to the task's status history in the same
    transaction (see [Task Timeline](#task-timeline)).
  - Deleting a workspace or task archives it; only purging an archived one deletes its
    tasks, dependency edges, and status history.

### Native shells

The Tauri 2 desktop and Capacitor mobile apps load the same web build, bundled in the app and
never fetched from a remote address. `npm run build:shell` builds it into `dist-web/` with
relative asset URLs (`tauri://` and `capacitor://` origins have no server root). `src/platform/`
detects the runtime (`window.__TAURI_INTERNALS__`, then `window.Capacitor.isNativePlatform()`,
else web) and reaches the shell through those injected globals. Only the web registers the
service worker and the install offer. The desktop app's `tauri://` page cannot register a service
worker, so it gets no Web Push: its notifications are local to the computer, their settings kept in
`localStorage`, and the page shows them while the app runs (`src/web/push.ts`). The page's origin is the bundle, not a Toodo server, so
the shell must build with `VITE_TOODO_RELAY` or otherwise provide the server
(`src/web/server.ts`); `src/platform/server-compat.ts` checks the server's version. The
desktop shell lives in `desktop/`; see [desktop.md](desktop.md).

#### Mobile shell (Capacitor)

`mobile/` is the Capacitor 8.6 project (`appId` `com.dubusoft.toodo`) with its `ios/` (Swift
Package Manager) and `android/` platforms and the official App, Network, Browser, and Push
Notifications plugins. Its `webDir` is `../dist-web` and it has no `server.url`: the UI is
always the bundled build, which the live-update plugin `@capgo/capacitor-updater` replaces in
the background from Toodo's own endpoint (`https://app.toodo.dev/mobile-updates/check`, never
Capgo's cloud; see `app/README.md`). The web app calls `platform.appReady()`
(`CapacitorUpdater.notifyAppReady()`) once its UI has rendered; a new bundle that does not
within `appReadyTimeout` is rolled back to the previous one and marked failed. The store builds use the
`production` channel, published from main. The test app (the Android workflow run on dev with
channel `dev`, `versionName` with a `-dev` suffix, Google Play internal testing only) uses the `dev` channel,
published on every merge to dev. A store app never matches a dev bundle: both the channel and the native
version differ. In `mobile/`,
`npm run build:web+sync` runs `build:shell` and
`cap sync`; `npx cap open ios` and `npx cap open android` open Xcode and Android Studio.
The Android app is the App Link handler of `https://app.toodo.dev` and `https://dev.toodo.dev`
(`RELAY_APPS`), verified by `app/.well-known/assetlinks.json`, and of the `toodo:` scheme; such a
link reaches `platform.onOpenUrl` and `followOpenedLinks` (`src/web/server.ts`). Its local
plugins are `ToodoSecureStorage` (`SecureStoragePlugin.java`: values encrypted with an AES-GCM
key in the Android Keystore, kept out of backups) and `BarcodeScanner`
(`BarcodeScannerPlugin.java`: Google Play services' code scanner, which needs no camera
permission; unsupported on a device without Play services). Both apps also provide `ToodoFiles`
(`FilesPlugin.java`, `FilesPlugin.swift`), which `platform.saveFile` uses for attachments, review
reports, and backups: the web view downloads nothing, so the file is kept in the app's cache and
opened in the system's viewer for
its type (Android, through the app's `FileProvider`, or the share sheet when no app views the type)
or in Quick Look (iOS), whose share button saves it. A release build is signed when
`TOODO_ANDROID_KEYSTORE_FILE`, `TOODO_ANDROID_KEYSTORE_PASSWORD`, `TOODO_ANDROID_KEY_ALIAS`, and
`TOODO_ANDROID_KEY_PASSWORD` name the upload key, whose certificate fingerprint
`assetlinks.json` lists. Push needs APNs signing (the iOS target's `App.entitlements` sets
`aps-environment`) and `android/app/google-services.json`, supplied later; without that
file the Android build skips the google-services plugin.

##### Mobile releases

The `Mobile release` workflow (`.github/workflows/mobile-release.yml`) runs on every push to `main` and `dev` and
compares `mobile/package.json`'s `version` before and after the push. When it is the same, nothing is built for the
stores: the apps get the change as a live update. When it went up on `main`, the workflow dispatches the `iOS` and
`Android` workflows with `submit`, which build the store apps and submit them to App Review and to Google Play's
production track; both stores release the version as soon as it is approved. When it changed on `dev`, it dispatches
the `Android` workflow with channel `dev`: live-update bundles reach only an app of their exact version, so a new
version needs a new test app. The `iOS` and `Android` workflows never start on a push themselves, and a run started by
hand without `submit` stops at TestFlight or Play's internal testing track.

`submit` is refused for any branch but `main` and for channel `dev`. The "What's new" text comes from
`mobile/release-notes/<version>.json`, or from `mobile/release-notes/default.json` when the version has no file of its
own; both map a language (`en`, `ko`) to at most 500 characters. A failed submission fails the workflow run. Re-run it
(or its failed jobs) once the cause is fixed: a version that is already in review or released is left alone, and a
half-done submission is completed. An older version still in review is replaced by the new one, which starts its
review over.

##### Android release (Google Play)

The `Android` workflow (`.github/workflows/android.yml`) builds `bundleRelease` and signs the AAB with the
upload key. It runs when dispatched, and builds without uploading on a pull request to `dev`. With `submit`,
`scripts/play-submit.mjs` uploads the AAB and releases it to all users on the production track; it refuses an AAB whose
`versionName` has a `-dev` suffix. Without `submit` the AAB goes to the internal testing track, which is the only
track the channel `dev` build may reach. A later release from `main` replaces that build for testers until the next
dispatch with channel `dev`. `node scripts/play-submit.mjs <file.aab> --validate-only` has Play check a production
release without submitting it.
Secrets: `ANDROID_UPLOAD_KEYSTORE_B64` (the base64 PKCS12 keystore), `ANDROID_UPLOAD_KEYSTORE_PASSWORD`,
`ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_KEY_PASSWORD`, `PLAY_SERVICE_ACCOUNT_JSON`, and
`GOOGLE_SERVICES_JSON` (the Firebase `google-services.json` contents). The `versionCode`
(`TOODO_ANDROID_VERSION_CODE`) is the workflow's run number plus 100, so it only increases; the `versionName` is
the app version, `mobile/package.json`'s `version`, which `app/build.gradle` reads and the iOS app shares (the root
`package.json` version is the server's). Raise it to release a new version to the stores, with
`npm run bump:mobile <major|minor|patch|X.Y.Z>`, which also records the native side in
`mobile/native-version.json`. Live-update bundles are matched to this version, so the workflow first runs the check
of `npm run check-mobile-version` and fails when the native side (`mobile/android`, `mobile/ios`, the Capacitor
config, or the app's dependencies) changed without a new version. The signed AAB is
always kept as the `toodo-android-aab-<versionCode>` artifact. A new Play app takes its first AAB only by hand in Play Console, so the
workflow uploads to Play only when the repository variable `PLAY_UPLOAD` is `true`, which the owner sets after that
first upload; `submit` fails without it. `PLAY_RELEASE_STATUS` (default `completed`; a draft app needs `draft`) sets the
release status on the internal testing track. Play re-signs what it delivers with the app signing key, so
`assetlinks.json` lists that key's fingerprint (Play Console > App integrity > App signing) next to the upload key's.

##### iOS release (TestFlight and App Review)

The iOS workflow (`.github/workflows/ios.yml`) uploads the app to TestFlight when dispatched. With `submit`,
`scripts/app-store-submit.mjs` first checks what App Store Connect already has of the version, so a re-run uploads
nothing twice, and after the upload it waits until Apple has processed the build, creates the App Store version (released
automatically on approval) with its "What's new" text, attaches the build, and submits it for review. The rest of the
listing carries over from the version before. `node scripts/app-store-submit.mjs plan --build <number>` only reads that
state. To build, the workflow builds the web bundle, runs `cap sync ios`, and runs
`mobile/ios/scripts/testflight.sh`. That script imports the Apple Distribution certificate into a
temporary keychain and runs `mobile/ios/scripts/asc-profiles.mjs`, which uses the App Store
Connect API key to enable Push Notifications and Associated Domains on `com.dubusoft.toodo`,
register `com.dubusoft.toodo.NotificationService` when it is missing, and reuse or create one
App Store profile per bundle id (`Toodo App Store <bundle id>`, holding the certificate whose
serial the `.p12` carries). The script installs those profiles for the run, archives the App
scheme (with the NotificationService extension) with manual signing (Apple Distribution and
those profiles), so Xcode never provisions by itself or creates an Apple Development certificate,
then exports with the same manual signing and uploads the build. The workflow needs the repository
secrets `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_API_KEY_P8` (the `.p8` key's text),
`IOS_DIST_P12_B64` (the certificate's `.p12` in base64), and `IOS_DIST_P12_PASSWORD`, and uses
build number `github.run_number + 100`, which leaves 1-100 for builds uploaded by hand. The script
sets the marketing version (`MARKETING_VERSION`) to `mobile/package.json`'s `version`, the same app
version the Android `versionName` uses. To run the
script on a Mac, export the same variables plus `BUILD_NUMBER` (greater than any earlier upload)
and `UPLOAD=0` to export only the signed `.ipa`, or `UPLOAD=1` to upload it. Output goes to
`mobile/ios/build/`. The upload fails until the app's App Store Connect record exists.

## Search Benchmark

`bun scripts/search-eval.ts --db <file> --questions <file.json> [--json <out>] [--time]`
measures how well `search_tasks` finds known tasks, before and after a change to search.
It copies the database to a temporary directory, never writing the given file, migrates the
copy to the checkout's schema, and calls the MCP tool's own search with the default limit.

A question file is a JSON array of `{ "id", "kind", "query", "expect" }`, where `expect`
lists the IDs of the tasks that answer the query, plus optionally `fields`, passed to the
tool as is (`scripts/search-eval.example.json`). For each kind it prints the questions,
those with an expected task in the top 5 and top 10, those without any result, and the
median and maximum characters of the reply's JSON. `--json` also writes each question's
best rank, the rank of each expected task (null outside the top 10), the first 10 result
IDs, and the reply length. The same database and questions give the same output on every
run. `--time` prints each query's median time over 5 repeats after a warm-up, apart from
that output. The logic is in `server/src/search-eval/`.

## Decisions

- Toodo tracks; it doesn't execute. Worktrees, branches, agents, pull requests, CI, and
  merges stay with the executor, which records the outcome through MCP. This keeps the
  server free of external tools and lets any kind of executor use it.
- Target: `toodo-server` on Linux, used through the web app (PWA) in a browser.
- Backend in TypeScript on Bun; frontend in React + TypeScript with React Flow for the DAG.
- Storage uses SQLite through `bun:sqlite` (single-user server; no async pool needed).
- Task types are a fixed set (see [Task Types](#task-types)).
- Completion criteria are `manual` or `url` only; Toodo doesn't read pull request or CI
  state.
- Toodo is used for year-end performance reporting, so every task status change is
  timestamped and kept as history with its reason, and the dependency graph is drawn on a
  time axis (see [Timeline View](#timeline-view)).

## Deferred

Out of the current scope; revisit when needed.

- User-defined task types.
- Rotating the MCP access token from the UI.
- Correcting timeline timestamps by hand, for example to enter work done before the task
  was created in Toodo.
- Showing related links in the app.
