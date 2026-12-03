# Quickstart

From installing Toodo to a first completed task, on one Linux, macOS, or Windows machine. Plan
on about ten minutes.

Toodo tracks work; it doesn't run it. You or your agents do the work wherever you like,
and record its start, progress, and completion in Toodo.

## 1. Check the Prerequisites

A machine to run the server: Linux x86_64 or aarch64 (glibc or musl), or macOS x86_64 or
arm64, with `curl` and `tar`, or Windows 10 1809 or later or Windows 11 on x64, with
Windows PowerShell or PowerShell 7. Nothing else: the release is one binary with the web
app. Node.js is needed only to install through npm instead.

## 2. Install and Start the Server

### Desktop App

Don't want a terminal? Download the desktop app for your system from
[toodo.dev](https://toodo.dev/#install) and open it. On first launch, sign in with your
toodo.dev account: when the account has a server, the app opens it. When it has none, the
app asks whether to install one or connect to one; choose **1. Install a server** > **1) Install
on this computer** and it installs and starts the server here, then shows Link this computer
and sign in: approve the machine and you're signed in. The app installs no server on its
own; one already installed is updated at startup when the bundled version is newer and
started if it is down. macOS DMGs show up on that page once signed builds
are published. See [Downloads on toodo.dev](desktop.md#downloads-on-toododev) and
[Local Server](desktop.md#local-server) in `docs/desktop.md`, then skip to
[4. Create a Workspace](#4-create-a-workspace).

### Install Script

```sh
curl -fsSL https://github.com/Dubusoft/toodo/releases/latest/download/install.sh | bash
```

To read the script first, download it with `curl -fsSLO` (same URL), read it, then run
`bash install.sh`. With npm, `npx @dubusoft/toodo init` does the same.

The script checks the SHA-256 of the download and runs `toodo init`, which installs Toodo to
`~/.local/lib/toodo`, creates the data directory (`~/.local/share/toodo-server` by default),
and starts the server on `0.0.0.0:47616` (every interface, so other devices on your network
reach it) as the systemd user service `toodo.service` (on macOS, the launchd agent
`dev.toodo.server`), also after a reboot. It prints the web app URL, the addresses other
devices open, the setup code (below), the file that holds the web access token, and the
commands that connect Claude Code and Codex over MCP. To keep the server to this machine,
install with `--listen 127.0.0.1:47616`; an update keeps the address an install has.
`toodo status` shows whether it runs; running the script again updates it. `toodo
uninstall` removes it, signs the machine out of toodo.dev, and removes a Dori runner
installed on it and the runners its Dori installed on other machines, but keeps the data; `toodo uninstall --purge` deletes the data too
([docs/server.md](server.md#install-and-update)).

On Windows, run this in Windows PowerShell or PowerShell 7 instead:

```powershell
irm https://github.com/Dubusoft/toodo/releases/latest/download/install.ps1 | iex
```

It installs Toodo to `%LOCALAPPDATA%\Programs\toodo`, keeps the data in
`%LOCALAPPDATA%\toodo-server`, puts `toodo` on your `PATH`, and starts the server on
`127.0.0.1:47616` (this machine only) as the scheduled task `\toodo\toodo-server-<your Windows user name>`, which
starts each time you sign in to Windows and opens no console window. To pass options such
as `-Listen` or `-DataDir`, run it as a script block:
`& ([scriptblock]::Create((irm <same URL>))) -Listen 0.0.0.0:47616`. The release is not
code-signed, so antivirus or SmartScreen may ask about `toodo.exe`. See
[Windows](server.md#windows) in `docs/server.md`; `toodo uninstall` removes it here too.

The script also sets up Dori, the agent that runs coding agents for you and part of every
Toodo install. It installs omo and hc (and the bun Dori runs on), connects omo to this
server over MCP, and starts Dori with the server. It needs git (on Windows, Git for
Windows). If Dori's setup stops,
`toodo init` prints why and running it again finishes it. See
[docs/server.md](server.md#dori) and [dori/README.md](../dori/README.md).

## 3. Sign In

Open `http://127.0.0.1:47616` in a browser on the same machine. To use the app from
another device over the internet, see
[Remote Access through toodo.dev](server.md#remote-access-through-toododev) in
`docs/server.md`. On a server with no screen and no inbound port, turn remote access on
from its terminal:

```sh
toodo remote connect
```

Open the link it prints on any device, approve the code it shows with your toodo.dev
account, and it waits until the relay is online, then prints the app link to open. With a
toodo.dev account, the install command on your account page does both at once: it installs
Toodo and links the machine, and signing in to the account then opens it on any device.

The sign-in screen shows a command for Linux, macOS, and Windows. Copy the one for the
server's system and run it in a terminal on the server; it reads the server's access token
there, and the waiting browser signs in on its own within a few seconds. The browser then
gets a device token of its own, which Settings > Devices & sign-in lists.

A fresh server opened from another device on the LAN shows the setup screen instead. Enter
the setup code `toodo init` printed (also in the server's log and in `setup-code` in its
data directory), then link the server to your toodo.dev account (recommended): sign in on
toodo.dev, approve the machine, and from then on sign in with that account from anywhere.
If you'd rather not use toodo.dev, set a server password there instead and that browser
is signed in. Until then, other devices reach only the sign-in screen and this setup. See
[Devices](server.md#devices) for when setup is offered.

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

To make one task wait for another, pick the prerequisite in "Add dependency..." in the
task's details, or on the timeline drag from the prerequisite's right handle to the task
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

- The **Review** page in the sidebar reports what was planned, started, and completed in
  a week, month, quarter, or year; see "Review" in the [README](../README.md#review).
- [agents.md](agents.md) shows how a coding agent plans tasks and records its work
  through Toodo's MCP tools.
- [troubleshooting.md](troubleshooting.md) covers the errors new setups run into most.
- [workflow.md](workflow.md) describes every step of the task lifecycle in detail.
