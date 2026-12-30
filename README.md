# Toodo

Toodo is a self-hosted task tracker for planned work, used by people and coding agents:
`toodo-server` runs on a Linux machine and you use it from a browser as an installable web
app (PWA), and agents use it over MCP. It keeps the dependencies between tasks as a DAG and
keeps the memory of the work: notes, decisions, references, and a timeline of when and why
each task was planned, started, reviewed, and completed, so the year's work can be
compiled into a performance report.

Toodo's executor is Dori, which lives in this repository (`dori/`) and is the agent the
chat names by default: it creates worktrees, runs coding agents, opens pull requests, and
records the outcome in Toodo. The Toodo server itself runs none of that work, and a person
or another agent records their work over MCP the same way.

## Features

- **Workspaces**: group tasks by project; a workspace has a name, an optional description,
  and an optional repository reference such as `owner/repo`.
- **Planning**: create tasks per workspace; express ordering as dependencies (a DAG). A
  planned task is ready once every task it depends on is done; cycles are rejected.
- **Work memory**: progress, decision, and blocker notes on each task, a completion note,
  and references (`refs`) such as `lane:<key>`, `slack:<thread>`, `pr:<url>`, or a URL.
- **Reasons**: starting, pausing, and completing a task record why, next to the status
  change in its history.
- **Completion criteria**: `manual` items checked with evidence, and `url` items Toodo
  checks with an HTTP GET; completing a task releases the dependents waiting on it.
- **Agent access (MCP)**: coding agents read and plan tasks, record starts, notes, and
  decisions, and complete tasks through the server's MCP endpoint; copy the client config
  from AI app connections in Settings (in the account menu at the bottom of the sidebar). See
  [docs/agents.md](docs/agents.md).
- **Timeline**: every status change is timestamped; the dependency graph is drawn on a
  time axis showing when each task was planned, started, reviewed, and completed.
- **Recap**: a report of what was planned, started, and completed in a period, built
  from that history; see [Recap](#recap).

![Tasks of two workspaces on the timeline, with their dependencies](docs/images/timeline.png)

## Getting Started

[docs/quickstart.md](docs/quickstart.md) goes from installing the desktop app to a first
completed task, and [docs/troubleshooting.md](docs/troubleshooting.md) covers the errors
new setups run into most.

## Plan

**Plan** in the "All workspaces" view sums the estimates of tasks per quarter or year of
their due dates. Set a capacity per quarter and every period that holds more work than
it is highlighted as over capacity; tasks without an estimate or due date are listed so
you can fill them in. [docs/architecture.md](docs/architecture.md#plan-view) has the
rules.

## Recap

**Recap** in the sidebar reports the work recorded in a week, month, quarter, year, or a
custom range, across all workspaces or narrowed to one workspace or label. Its numbers and
lists come only from recorded facts: status changes and their reasons, decision notes,
references, and the completion notes you write. An agent can write a summary of a period
from them, shown in a section of its own. Commit and pull request figures recorded by earlier versions
still show in the periods they cover.

- One line of numbers counts completed tasks, tasks ended without changes, remaining
  work, and commits, leaving out any that are zero. Pull request changes show when there
  are values.
- A month, a quarter, or more than 31 days counts its completed tasks by week, and a year
  by month. Pressing one opens the recap of that week or month.
- In a shorter period, more than 10 completed tasks are sorted into "New and changed",
  "Fixed", "Looked into", "Upkeep and checks", and "Ended without changes", with
  follow-ups folded under the task they came from. 10 or fewer form one list in any
  period, each with the first sentence of its completion note.
- "Remaining work" lists the tasks with activity in the period that weren't completed in
  it and are still open. A task's "Details" holds its labels, full completion note, time,
  waits, and commits.
- "Time and plan" shows median durations, estimates against active time, due dates met,
  and late tasks, when there are any. A year adds a "Year in review" section.
- Export copies the recap as Markdown, saves it as Markdown or CSV, prints it, or changes
  the recap's time zone. The Markdown and the printout start with the period's summary when
  it has one. Recaps saved by earlier versions can still be opened and deleted.

The recap is the source for status updates and a year-end report.
[docs/architecture.md](docs/architecture.md#review) defines each number.

![The week recap](docs/images/review.png)

## Keyboard Shortcuts

The web app lists these with `?`. Letter shortcuts do nothing while you type in a field.

| Keys | Action |
| --- | --- |
| `Ctrl+K` / `Cmd+K` | Open the command palette: jump to a task by title or `#number`, or run an action such as opening a workspace, the review, or settings |
| `j` / `k` | Select the next or previous task in the list or on the timeline |
| `Enter` | Open the details of the selected task |
| `Esc` | Close the details, the palette, or a dialog |
| `/` | Search tasks |
| `?` | Show the shortcuts |
| `Up` / `Down` / `Home` / `End` | On a timeline bar, move the selection between rows |

## Documentation

- [toodo.dev](https://toodo.dev): website landing page; see [site/README.md](site/README.md) for preview and deployment.
- [docs/quickstart.md](docs/quickstart.md): from installing the desktop app to a first completed task.
- [docs/troubleshooting.md](docs/troubleshooting.md): common errors and what to do.
- [AGENTS.md](AGENTS.md): contributor and AI-agent guidelines, including the language policy.
- [docs/architecture.md](docs/architecture.md): domain model and system components.
- [docs/workflow.md](docs/workflow.md): task lifecycle from planning to completion.
- [docs/agents.md](docs/agents.md): using Toodo from coding agents, as an orchestrator or a
  worker, and where their instructions come from.
- [docs/server.md](docs/server.md): installing and running `toodo-server`, the web app, and
  its API.
- [docs/relay.md](docs/relay.md): the relay protocol that carries remote paths end to end
  encrypted through `relay.toodo.dev`; the relay Worker is in [relay/](relay/README.md), and the web app built for
  it is served at `app.toodo.dev` from [app/](app/README.md).
- [docs/migrate-desktop-data.md](docs/migrate-desktop-data.md): moving the data of the former
  Windows desktop app into a `toodo-server`.

## Requirements

- A machine for the server: Linux x86_64 or aarch64 (glibc or musl), macOS x86_64 or
  arm64, or Windows 10 1809 or later or Windows 11 on x64
- A current browser to use the web app
- git, for Dori: the install script sets Dori up with Toodo, with omo and hc (see
  [dori/README.md](dori/README.md))
- [gh](https://cli.github.com), for Dori's GitHub work: signed in on the Toodo host
  (`gh auth login`, `gh auth setup-git`). Every other machine that runs agents needs a git
  sign-in for GitHub. The toodo.dev GitHub App only delivers webhooks.

Without a terminal, get the desktop app for your system from
[toodo.dev](https://toodo.dev/#install): it installs and starts the server for you (see
[docs/desktop.md](docs/desktop.md#downloads-on-toododev)). macOS builds appear there once
signed builds are published.

From a terminal, install the latest release:

```sh
curl -fsSL https://toodo.dev/install.sh | bash
```

On Windows, in Windows PowerShell or PowerShell 7:

```powershell
irm https://toodo.dev/install.ps1 | iex
```

To read the script before it runs: `curl -fsSLO <same URL>`, read `install.sh`, then
`bash install.sh`. `toodo update` updates it (running the script again does too), and a
release's own `install.sh` on GitHub pins that version for a reproducible install;
`toodo uninstall` removes it (`--purge` deletes the data too). See [Install and Update](docs/server.md#install-and-update), and
then sign in from the desktop app or a browser and plan a first task as in
[docs/quickstart.md](docs/quickstart.md#4-create-a-workspace).

## End-to-End Tests

`e2e/` holds Playwright tests that drive the web app against a
scratch `toodo-server`. Every test starts its own server on a free loopback port with a
temporary data directory, so a run never touches the data of a real server and never binds
the default server ports.
CI does not run it; run it locally before merging changes to the web app.

To run it locally (Node and Bun):

```sh
npm ci
npx playwright install chromium                       # once
npm run test:e2e
```

The suite builds the web app into `dist-web/` itself (`npx vite build`) before the tests
run, and the tests start the server from the checkout (`bun server/src/main.ts`). Pass
Playwright options after `--`, for example `npm run test:e2e -- e2e/timeline.spec.ts
--headed`. `TOODO_SERVER_BIN` points the tests at a `toodo-server` binary instead and
`TOODO_E2E_WEB_DIR` at another web build, which skips the build and must already exist.
After a failure, `npx playwright show-report` opens the report.

## Tech Stack

TypeScript on Bun for `toodo-server`, React + TypeScript + React Flow for the web app,
SQLite. See [AGENTS.md](AGENTS.md#platform-and-stack) for details.

## Releases

A push to `main` releases the version in `package.json`: the `Release` workflow starts the
`npm` workflow, which compiles the `toodo` binary of every platform with Bun, uploads the
release assets with their SHA-256 and `install.sh` to the GitHub release, and publishes
`@dubusoft/toodo` to npm; every push to `dev` publishes a `-dev.N` prerelease the same way.
See [Versions and Releases](docs/server.md#versions-and-releases) and the release notes in
[docs/releases/](docs/releases/).

- `npm run bump <major|minor|patch|X.Y.Z>` sets the same version in `package.json` and
  `package-lock.json`, and `npm run check-version` checks that they agree.
- Before a release: `npm audit` at the root and `bun audit` in
  `dori/skills/dori-mode/scripts`, then build and smoke-test the packages:
  `scripts/build-binary.sh <platform> <dir>` and `scripts/package-release.sh` for every
  platform (Bun cross-compiles, so one machine builds all seven; `package-npm.mjs` needs
  each one's `.sha256`), then `node scripts/package-npm.mjs` and
  `node scripts/smoke-npm.mjs`, which needs the network for `toodo init` (see
  [docs/server.md](docs/server.md#npm)).
- A source checkout is the contributor setup: a host can run the server from one as
  `toodo.service` (see [docs/host.md](docs/host.md)). There `toodo` is the command for people (`toodo update`,
  `status`, `quota`, `doctor`, `logs`, `restart`, `review`), and `dori` is the internal
  command of the Dori lead, its lanes, and runners; `toodo` runs `dori`'s code for the
  commands both need.

## Language Policy

All repository content (docs, code, comments, commits, PRs) is written in English.

## Contributing

Contributions are welcome and are accepted under the MIT License, the project's own
license. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for how to open a pull request.

## Sponsoring

If Toodo is useful to you, you can support its development through
[GitHub Sponsors](https://github.com/sponsors/dev-bokdong).

## License

Copyright (C) 2026 dev-bokdong

Toodo is licensed under the [MIT License](LICENSE) (`MIT`).

Releases up to and including v1.3.1 were MIT. Releases after v1.3.1 up to and including
v2.0.1 were released under `AGPL-3.0-only` and remain available under it. Releases after
v2.0.1 are MIT.

The license covers the whole repository, `dori/` included. Dori mode was developed in the
now archived [Dubusoft/dori-mode](https://github.com/Dubusoft/dori-mode) repository under
the MIT License. Parts of it derive from YeonGyu Kim's MIT-licensed
Dori mode in [sisyphuslabs/dori-superagent](https://github.com/sisyphuslabs/dori-superagent);
[`dori/NOTICE.md`](dori/NOTICE.md) keeps that copyright and permission notice.
