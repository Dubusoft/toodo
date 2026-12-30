# Quickstart

From installing the Toodo desktop app to a first completed task. Plan on about ten minutes.

Toodo tracks work; it doesn't run it. You or your agents do the work wherever you like,
and record its start, progress, and completion in Toodo.

## 1. Check the Prerequisites

You need two things:

- A computer that runs the desktop app: Windows 10 1809 or later or Windows 11 on x64, or
  Linux on x86_64 or aarch64 (AppImage, deb, or rpm). macOS builds show up on toodo.dev
  once signed DMGs are published.
- A [toodo.dev](https://toodo.dev) account.

## 2. Install the Desktop App

Download the app for your system from [toodo.dev](https://toodo.dev/#install), install it,
and open it. The page lists only the builds that are available and highlights yours.

## 3. Sign In

The app opens on **Sign in with your toodo.dev account**. Choose it, and finish signing in
in the browser window that opens.

- If your account already has a server, the app opens it and you're done with this step.
- If it has none, the app says so and asks what to do. Choose **1. Install a server** >
  **1) Install on this computer**. The app installs and starts Toodo on this computer,
  which takes a moment.

The app then links this computer by itself. toodo.dev opens in your
browser: sign in, check that the approval code matches the one in the app, and approve
this computer. The browser then opens Toodo again and you're signed in. No terminal needed.

Quitting the app leaves the server running, so your tasks stay reachable. More on the app
in [desktop.md](desktop.md#account-sign-in).

## 4. Create a Workspace

A workspace groups related tasks. Add one from the sidebar and give it a name. A
description and a repository reference are optional; the reference is any string, such
as `acme/my-app`, and a GitHub `owner/repo` value shows as a link.

An agent can do the same with the `create_workspace` MCP tool.

## 5. Plan a Task

Type a title in **New task** at the top of the workspace, e.g. "Add a health check
endpoint", and expand the form to add a type, a description, labels, an estimate, and
criteria. Say in the description what the outcome is and why. A criterion is either
checked by hand or is a URL that Toodo fetches when the task completes. Select
**Add task**.

To make one task wait for another, type the prerequisite's number or a part of its title
under "Must finish first" in the task's details and pick it, or on the timeline drag from the prerequisite's right handle to the task
that waits for it. A task can start only once every task it depends on is done.

![Tasks of a workspace, oldest first](images/task-list.png)

## 6. Start It and Record Progress

Select **Start** on the task; it's now `in_progress`. Through MCP, an agent calls
`start_task` with a reason and refs, such as `lane:health` or `branch:feat/health`, that
tie the task to where the work happens.

Then do the work. Toodo keeps what you tell it: progress and decision notes
(`add_progress_note`), blockers (`report_blocker`), and pauses with their reasons
(`pause_task`, `resume_task`). When the work waits for review, move the task to
`in_review` (`update_task` with `status: "in_review"` and a ref such as `pr:<url>`).

## 7. Complete It

Once the work shipped, check the task's manual criteria and select **Complete**, or call
`complete_task` with a note through MCP. The task is `done`, the note and timestamps are
recorded, and every task that depended on it can start.

That's the whole loop. Next:

- The **Recap** page in the sidebar reports what was planned, started, and completed in
  a week, month, quarter, or year; see "Recap" in the [README](../README.md#recap).
- [agents.md](agents.md) shows how a coding agent plans tasks and records its work
  through Toodo's MCP tools.
- [troubleshooting.md](troubleshooting.md) covers the errors new setups run into most.
- [workflow.md](workflow.md) describes every step of the task lifecycle in detail.

## Other Ways to Run Toodo

- A headless Linux or macOS server through the install script, and its updates:
  [Install and Update](server.md#install-and-update); on Windows, see [Windows](server.md#windows).
- Opening the server from other devices, the setup code, and the server password:
  [Devices](server.md#devices).
- Remote access without an inbound port, including `toodo remote connect`:
  [Remote Access through toodo.dev](server.md#remote-access-through-toododev).
- Dori, the agent that runs coding agents for you: [Dori](server.md#dori).
- Connecting Claude Code, Codex, and other agents over MCP: [Agents](server.md#agents).
