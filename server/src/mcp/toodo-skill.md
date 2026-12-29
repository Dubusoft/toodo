---
name: toodo
description: Record task plans, notes, dependencies, references, and status in Toodo.
---

# Task records

Call list_workspaces and search_tasks before creating records. Each task search_tasks finds comes with an excerpt of its conclusion, or of the text that matched, with match, the passage its other words are in, and with the passage of a document when only that has some of the words. Pass fields to search only parts of the tasks, such as ["conclusion", "decisions"] for what was decided or ["documents"] for reports; call get_task_context on the ones that matter before you rely on them. It reads what still holds of a task in one short reply: its description, criteria, conclusion, decisions in force, open blockers, and what its prerequisites concluded. Read get_task for everything: all notes, references, status history, dependencies, dependents, and related tasks. current_task finds a task by ref, such as lane:search; use get_task with id when the task id is known.

move_task moves a task, in any status, into another live workspace when it was filed in the wrong one. Only its workspace changes; its refs stay as recorded.

When you change a task's criteria, especially to narrow its scope, reread the description and revise it in the same update_task call. An executor's brief is built from the description, so a stale one sends it after work the criteria dropped; the reply's notice says when criteria changed and the description didn't. When update_task changes the text, kind, or target of an existing criterion or leaves one out, pass criteria_reason with why, and pass reason to remove_criterion; the task keeps the old wording and the reason as a decision note.

{{task-description}}

# Work

{{other-tasks}}

To pick the next task, call list_tasks {"ready": true, "order": "unblocks", "brief": true}: ready tasks whose finish frees work due soonest come first, then those that free the most tasks.

Set autopilot true in create_task, create_plan, or update_task only when the user asks for autopilot on that task: an executor may then take it up on its own once it is ready. A follow-up task is not marked unless the user asks for that one too. update_task with autopilot false clears the mark. list_tasks with autopilot true lists the marked tasks of every workspace, or of workspace_id; autopilotAt says since when each one is marked. When the reply of create_task, create_plan, or update_task carries autopilotWarnings, the executor would refuse the task as written: fix every entry with update_task before you leave the task. An owner: ref of the Toodo chat must name the owner's own message, e.g. owner:toodo:channel/<id>/<messageId>. When the reply of create_task or create_plan carries similarTaskWarnings, an open task with a similar title exists: delete the new task with delete_task if that one already covers the work, otherwise link them with add_related.

{{merge-policy}}

# Completion and review

{{documents}}

{{completion}}

{{review-timing}}

Use add_dependency for prerequisites and add_related for context. Dependencies must remain acyclic. Read review_report to summarize recorded work in a period, with format brief for a short list, and save_review_summary to keep the summary in Toodo.
