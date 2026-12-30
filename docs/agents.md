# Agents

Coding agents use Toodo through its MCP server (`/mcp`, see
[Agents in docs/server.md](server.md#agents) for the client config). Toodo keeps the plan
and the record of the work; the server doesn't run agents, create worktrees, or open pull
requests. Dori, Toodo's executor (`dori/`), does that and writes the results back into
Toodo; a person or any other agent with the token works the same way.

Agents take one of two roles:

- A **worker** does one task and records it: the start, progress, decisions, blockers,
  review, and completion. It follows the `toodo` skill, which the `read_toodo_skill` tool
  returns.
- An **orchestrator** (a lead agent) plans tasks as a dependency DAG, picks ready tasks
  for workers, follows their records, and closes out tasks whose work shipped or was
  dropped.

The tool descriptions in `tools/list` give every argument; the examples below show the
arguments each step needs.

## Where the Instructions Come From

An agent gets two texts from Toodo:

- The MCP `initialize` reply carries the server instructions: how to use the tools, for
  any role.
- `read_toodo_skill` returns the skill (`server/src/mcp/toodo-skill.md`).

Rules both texts state, such as what each field of a task holds
([`fields.md`](../server/src/mcp/shared/fields.md), the only definition), how completion
criteria are checked, and how tasks are concluded, live once in `server/src/mcp/shared/`. A template
marks where one goes with `{{name}}`, and the server fills it in from `shared/<name>.md`
when it builds the texts. Change such a rule in its fragment file only; a test checks
that each text holds the fragments it shares and that no placeholder is left. A client may cut
off the end of long `initialize` instructions, so keep them short.

## Planning a DAG

1. Find earlier work before you plan: `search_tasks` with two or three distinctive
   words, in the language the tasks are written in. It returns 10 matches unless you pass
   `limit`. Each shows its `lane:` and `pr:` refs and an `excerpt` of its conclusion (or of
   the text that matched), without the title repeated. `match` shows where the other words
   are (`from`: a decision, a note, the description, a criterion). When a document has words
   that the task's own text lacks, `document` shows the passage with its `id` for
   `get_task_document`. To find only what was concluded or decided, pass
   `"fields": ["conclusion", "decisions"]`; for reports, `["documents"]`. Call
   `get_task_context` on the ones that matter to read what was concluded and decided, and
   `get_task` when you need a task's whole history and refs.

   ```json
   { "query": "push notifications" }
   ```

2. Pick the workspace with `list_workspaces` and create the tasks. Wire prerequisites
   with `depends_on` in the same call, and context that doesn't block with `related`:

   ```json
   {
     "workspace_id": 1,
     "task_type": "feat",
     "title": "Send push notifications for blocked tasks",
     "description": "## Purpose\n\nTell the user when a task reports a blocker.\n\n## Background\n\nBlocker notes already exist.",
     "criteria": [{ "text": "A blocker note sends a push notification", "kind": "manual" }],
     "depends_on": [41],
     "related": [37],
     "labels": ["notifications"],
     "estimate": { "unit": "days", "amount": 2 }
   }
   ```

   A dependency points from the dependent task to its prerequisites; a call that would
   make a cycle is rejected. Create independent tasks when the work can run in parallel.
   `create_plan` creates several tasks and their dependencies in one call.

3. Write every task so that a worker can start from it alone, with what has to hold in
   `criteria`.

## Recording the Work

1. List what can start now:

   ```json
   { "workspace_id": 1, "ready": true, "order": "unblocks", "brief": true }
   ```

   `list_tasks` replies `{ "tasks": [...], "more": false }`. It marks each task `ready`,
   lists `blockedBy` (prerequisites that aren't done yet) and `dependents` (tasks that
   depend on it), and counts in `dependentCount` the unfinished tasks waiting on it,
   directly or not, with `unblocksDue`, the nearest due date among them. `order:
   "unblocks"` puts first the task to start next: the one freeing work due soonest, then
   the one freeing the most tasks; `order: "due"` sorts by the task's own due date.
   `brief: true` leaves out descriptions, notes, and history and lists links as IDs.

2. Record the start with `start_task`, a reason, and refs that tie the task to where the
   work happens. Toodo moves it to `in_progress` and creates nothing else:

   ```json
   { "id": 42, "reason": "Picked up by the search lane", "refs": ["lane:search", "branch:feat/push-blockers"] }
   ```

3. A worker finds its task again with `current_task` and one of those refs, e.g.
   `{"ref": "lane:search"}`, or with `get_task` when it knows the id.

4. While working, record what later readers need (what goes where is in
   [`fields.md`](../server/src/mcp/shared/fields.md)): `add_progress_note` with kind `progress` or
   `decision`, `report_blocker`, and `pause_task` with a reason when the work stops.
   `resume_task` continues it. `wait_task` pauses it until a time, after which it returns on its own; `end_wait` returns it sooner. These tools reply with a
   receipt, the task's `id`, `status`, and `ready` with what the call added (such as
   `note` with its `id`, or `criterionId`), and the whole task with `"verbose": true`; see
   [Agent MCP Tools](server.md#agent-mcp-tools).

   A new decision that replaces an earlier one names it in `supersedes`, and
   `decided_by` says who took it (`owner` or `agent`). `close_note` resolves a blocker, or
   withdraws a decision, with an optional note. An executor that may send a note twice gives
   it an `effect_key`, so the repeat returns the stored note:

   ```json
   { "task_id": 42, "kind": "decision", "note": "Send through the gateway: no keys on the server.",
     "decided_by": "owner", "supersedes": 31, "effect_key": "run-7:3" }
   ```

5. When the work awaits review, move the task with `update_task`:

   ```json
   { "id": 42, "status": "in_review", "refs": ["pr:https://github.com/acme/app/pull/17"] }
   ```

## Following Progress

- `list_tasks` with `status` (e.g. `["in_progress", "in_review"]`) and `limit` (50 when
  omitted) keeps the overview short; `more: true` says the limit left tasks out, and by
  ID you page back with `before_id`.
- `get_task_context` reads what to know of a task in one reply of at most 8,000 characters
  of JSON; `limit` sets 2,000 to 24,000. It holds the description, the criteria (unmet
  first), the conclusion, the decisions in force, the open blockers, the conclusions and
  decisions of its prerequisites, the last three progress notes, the start of its newest
  five documents, and five related tasks. Each text and list has a maximum. When the reply
  would still be too long, progress, documents, and related tasks are shortened first, then
  prerequisites, then the description, then the rest. `cut` says what was left out, how
  much, and where to read it.

  ```json
  { "id": 42, "limit": 4000 }
  ```

- `get_task` shows a task's notes, refs, criteria, and status history. An open
  blocker note (`closedAt` is `null`) means the worker needs someone; answer it or tell the
  user.
- `review_report` renders the review of a week, month, quarter, year, or custom period as
  Markdown or CSV, the same report the app's Recap exports, e.g. `{"period": "week"}`
  for a weekly status update. Chat apps can call it with the `toodo.read` scope.
- `save_review_summary` keeps an agent's summary of a period, and `get_review_summary` reads
  it: read `review_report` with `"format": "brief"` first, and name the tasks each line and
  topic rests on. For a month or longer, that report gives the summaries saved of its weeks
  and only the titles of the other tasks (see [architecture.md](architecture.md#review-summaries)).
- A worker that finds a missing prerequisite creates the prerequisite tasks and adds
  them to its own task with `add_dependency`, which pauses it. Once they're done, the
  paused task is ready again and `resume_task` continues it.

## Closing Out

Toodo never completes a task by itself: it doesn't watch pull requests or CI. The
executor confirms the work shipped, then closes the task. The exact rules are in the
shared fragments the agents read:
[`completion.md`](../server/src/mcp/shared/completion.md),
[`review-timing.md`](../server/src/mcp/shared/review-timing.md),
[`other-tasks.md`](../server/src/mcp/shared/other-tasks.md), and
[`notes.md`](../server/src/mcp/shared/notes.md). In short:

- Shipped work: check each `manual` criterion with `check_criterion` and evidence, then
  call `complete_task` with the completion note and refs. Toodo fetches the `url` criteria and
  rejects the call with whatever isn't met.

  ```json
  { "id": 42, "note": "Push sent on every new blocker note.", "refs": ["pr:17"] }
  ```

- For a long text, call `put_task_document` with `task_id`, `name`, optional `source`
  (defaults to `""`) and `body` (up to 256 KiB of UTF-8). Each task keeps up to 20
  documents. Reusing a name and source replaces the body and raises `revision` only
  when the text changes. Use distinct sources for different lanes' reports.

  ```json
  { "task_id": 42, "name": "report", "source": "lane:login", "body": "Sign-in checks passed." }
  ```

  `get_task` lists `documents` without bodies. Call `get_task_document` with a document's
  `id`, optional `offset` (default 0) and `limit` (default and cap 16,000 Unicode code
  points). Append `text` and pass `nextOffset` as `offset` until null. Restart if
  `document.revision` changes. Chat apps may read documents and need `toodo.write` to store them.

- Files the work produced (such as screenshots): upload each with
  `POST /mcp/attachments?name=<file name>`, then attach the returned ids to the task; the
  app shows them in the task's details and `get_task` lists them.

  ```json
  { "task_id": 42, "attachments": [7, 8] }
  ```

- Work that didn't ship (research not adopted, a duplicate, work no longer needed):
  `conclude_task` with the reason. It counts as done, so its dependents are released.

  ```json
  { "id": 44, "note": "Duplicate of #42." }
  ```

- Work another task shipped: `conclude_task` with outcome `shipped_with`.

  ```json
  { "id": 43, "note": "Shipped in #42.", "outcome": "shipped_with", "shipped_with": 42 }
  ```

## Rules for Orchestrators

- Add a prerequisite to an `in_progress` task last, with all prerequisites in one
  `add_dependency` call: it pauses the task.
- Delete a `planned` task created by mistake, or a `done` task whose record is no longer
  wanted, with `delete_task`; `delete_done_tasks` deletes every `done` task of a
  workspace at once. Reopen a task done by mistake with `reopen_task` and a reason. A
  deleted task is archived: it stays in reviews, and only the user restores or purges it in the app.
- Move a task filed in the wrong workspace with `move_task`, e.g.
  `{"id": 42, "workspace_id": 3}`. Only its workspace changes: its history, notes,
  criteria, refs, and links stay. Refs such as `branch:` keep naming what they named;
  update them if the work moves too. An archived workspace is rejected.
- Archive a workspace that's no longer used with `archive_workspace`. Its tasks are
  archived with it and stay in reviews.
- When a call is rejected, read the error: it names the argument or step that succeeds.

## Example Session

1. `search_tasks {"query": "export csv"}` finds nothing open.
2. `create_task` for "Add CSV export API" (#50), then "Add CSV export button" (#51) with
   `depends_on: [50]`, and "Document CSV export" (#52) with `depends_on: [50]`.
3. `list_tasks {"workspace_id": 1, "ready": true}` returns #50 only.
4. A worker picks up #50 and calls `start_task {"id": 50, "reason": "First step of CSV export", "refs": ["lane:csv"]}`.
5. It records a decision note on the file format, opens a pull request outside Toodo,
   and calls `update_task {"id": 50, "status": "in_review", "refs": ["pr:61"]}`.
6. After the merge it calls `complete_task {"id": 50}`. `list_tasks` now returns #51 and
   #52 as ready, and both can start in parallel.
