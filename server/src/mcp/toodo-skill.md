---
name: toodo
description: Record task plans, notes, dependencies, references, and status in Toodo.
---

# Task records

Call list_workspaces and search_tasks before creating records. Read get_task for the task description, notes, references, status history, dependencies, dependents, and related tasks. current_task finds a task by ref, such as lane:search; use get_task with id when the task id is known.

move_task moves a task, in any status, into another live workspace when it was filed in the wrong one. Only its workspace changes; its refs stay as recorded, and it follows the guidelines of its new workspace along with the global ones.

When you change a task's criteria, especially to narrow its scope, reread the description and revise it in the same update_task call. An executor's brief is built from the description, so a stale one sends it after work the criteria dropped; the reply's notice says when criteria changed and the description didn't. When update_task changes the text, kind, or target of an existing criterion or leaves one out, pass criteria_reason with why, and pass reason to remove_criterion; the task keeps the old wording and the reason as a decision note.

{{task-description}}

# Work and memory

{{guidelines}}

{{other-tasks}}

To pick the next task, call list_tasks {"ready": true, "order": "unblocks", "brief": true}: ready tasks whose finish frees work due soonest come first, then those that free the most tasks.

Set autopilot true in create_task, create_plan, or update_task only when the user asks for autopilot on that task: an executor may then take it up on its own once it is ready. A follow-up task is not marked unless the user asks for that one too. update_task with autopilot false clears the mark. list_tasks with autopilot true lists the marked tasks of every workspace, or of workspace_id; autopilotAt says since when each one is marked. When the reply of create_task, create_plan, or update_task carries autopilotWarnings, the executor would refuse the task as written: fix every entry with update_task before you leave the task. An owner: ref of the Toodo chat must name the owner's own message, e.g. owner:toodo:channel/<id>/<messageId>. When the reply of create_task or create_plan carries similarTaskWarnings, an open task with a similar title exists: delete the new task with delete_task if that one already covers the work, otherwise link them with add_related.

{{merge-policy}}

# Sticky notes

The owner posts sticky notes on the app's board for the lead to turn into tasks. take_sticky_notes returns the notes posted since the last take and marks them taken; peek_sticky_notes reads them without marking them. Reply to people's chat messages before working through notes, and leave long investigation to a task: a note only needs to be registered.

For a clear note, check search_tasks for duplicates, create the tasks with refs ["sticky:<id>"] and autopilot set to the note's autopilot, then call close_sticky_note with their task_ids. For an unclear note, ask the owner with ask_sticky_note and its question; the owner answers on the sticky note board, with no chat thread, and the note comes back to take_sticky_notes with question, answer, and answeredAt. Create no task for it until then. get_sticky_note with thread_id finds a note asked about in a chat thread before. A note with nothing to do is closed without task_ids and with a note saying why, such as a duplicate.

# Completion and review

{{completion}}

{{review-timing}}

Use add_dependency for prerequisites and add_related for context. Dependencies must remain acyclic. Read review_report to summarize recorded work in a period.
