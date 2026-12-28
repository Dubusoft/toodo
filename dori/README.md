**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

<p align="center">
  <img src="skills/dori-mode/assets/dori-avatar.png" alt="Dori" width="120">
</p>

# omo-dori-mode-experimental

Dori mode turns one coding-agent session into an always-on messenger agent. You talk to it on the Toodo chat, in the Toodo web app. The Dori hands each job to its own agent session in an hc terminal, keeps track of every session it started, and only closes one after the work is actually done: the PR merged, the issue closed, the version published.

It ships as a skill (`skills/dori-mode/SKILL.md` plus references) and a small bun + TypeScript CLI called `dori`. Experimental: expect rough edges.

## Install

Dori is part of Toodo, so you install Toodo and get Dori with it. On macOS or Linux:

```sh
curl -fsSL https://toodo.dev/install.sh | bash
```

On Windows (PowerShell):

```powershell
irm https://toodo.dev/install.ps1 | iex
```

The script runs `toodo init`, which sets Dori up with the server, installs omo, hc, and the bun Dori runs on, connects omo to the Toodo server over MCP, and starts Dori with the server. `toodo init` again finishes a setup that stopped, and `toodo update` updates Toodo and Dori from the newest release. See [Dori in docs/server.md](../docs/server.md#dori).

### For contributors: run from a source checkout

To work on Dori itself, run it from a checkout instead:

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Dubusoft/toodo/main/dori/install.sh)"
```

This clones the public Dubusoft/toodo repo (Dori lives in its `dori/` directory) to `~/.toodo/src` anonymously over https, links the skill into `~/.agents/skills/dori-mode`, puts `dori` on your PATH with `bun link`, and starts `dori setup`. Set `SKILLS_DIR` if your agent loads skills from somewhere else.

`dori setup` asks whether new GitHub issues start work and, if you want, installs systemd user units so the hc core and the supervisor start at boot (`--advanced` also asks the model, the folders and every other key). It asks before each system step. Run it again any time: current values are the defaults, and Enter keeps them. Piped into bash there is no terminal to ask in, so the installer only prints the hint; run `dori setup` yourself. For scripts: `dori setup --yes [--autostart]`.

Then open your agent and say "Dori mode".

## Requirements

- [bun](https://bun.sh) 1.3 or newer, and git
- hc (herdr-core), the headless terminal runtime the lead and the lanes run in: `curl -fsSL https://releases.herdr.dev/core/install.sh | sh`
- a coding agent that loads skills (built for [OmO](https://github.com/code-yeongyu/oh-my-openagent); the agent command is configurable)
- [gh](https://cli.github.com) on the Toodo host, signed in (`gh auth login`, `gh auth setup-git`): the supervisor opens, reads and merges pull requests and closes issues with it, so they show that account
- a git sign-in for GitHub on every machine that runs lanes: the lane's runner pushes and fetches for it (`dori git push|fetch`, which does not upload Git LFS objects); no token reaches a lane, and `dori doctor` checks both sign-ins
- the toodo.dev GitHub App installed on your repos, which only delivers webhooks (PR and CI updates); `npm` for published versions
- a running toodo-server on the same host: the owner talks to Dori in its web app

macOS gets the full host guard. On Linux, load and disk work, and memory and swap read as unknown.

## First run

From nothing to your first finished job:

1. **Run toodo-server** on the host and open its web app: the Toodo chat there is where you talk to Dori.
2. **Install hc**, then run the one-line install above.
3. **Check the install** with `dori doctor`. It prints OK, WARN or FAIL for each part, with the exact fix for anything that failed.
4. **Switch it on.** Start your coding agent in the `dori-lead` pane and say "Dori mode". The Dori asks what to call itself, greets you on the Toodo chat, and offers onboarding.
5. **Give it a job.** Write to it on the Toodo chat, for example "fix the typo in the README of acme/app and open a PR". It opens a lane in hc, posts progress in the task's thread, and closes the lane once the PR is merged.

The full setup reference, including monitors and autostart, is in [`references/setup.md`](skills/dori-mode/references/setup.md).

## Naming your Dori

The first thing a Dori does is ask you what it should be called. "Dori" is fine. So is a name that ends in Dori, like ShipDori or WorkDori, which helps when you run more than one. It uses that name for how it signs off and for the mode, so next time "ShipDori mode" is all you have to say.

## How the Dori writes

It talks the way you do. If you write short, casual and lowercase, it answers short, casual and lowercase. It uses no emojis, in any language. When a reply has several parts, it sends a few short messages instead of one long block, each sent as soon as it's ready, with no artificial pauses. A single status that keeps changing is the exception: that stays one message, edited in place.

## Configuration

Everything lives in `~/.toodo/config.json`, and every field is optional. The ones you will want to set:

| Field | What it is |
|---|---|
| `leadCwd` | the lead session's working directory; also where local lanes started without `--cwd` start, and the repo whose worktrees they own |
| `agentCommand` | how to start an agent, as an argv list with `{model}` and `{prompt}` |
| `laneSandbox` | `{ "command": ["lane-sandbox"] }` when unset: every new local lane's agent (never the lead's) runs behind `command`; there is no setting or flag that turns it off. Before anything is reserved, a local launch runs `<command> --check`: a wrapper missing from PATH refuses the launch with `SANDBOX_MISSING`, and a failed check (no `bwrap`, or bubblewrap can't start) with `SANDBOX_BROKEN` and the check's stderr. `dori runner install` puts the wrapper on Linux runners (bubblewrap) and macOS runners (Seatbelt `sandbox-exec`) and makes it required there. Windows has no lane sandbox: a runner whose machine reports Windows runs its lanes without one by design (`dori runner install` gives it a `"sandbox": "optional"` policy with only the default profile), and `dori doctor` and `dori status` (`샌드박스 없음`) show it. Any other machine runs lanes unsandboxed only when the `runners.<label>.allowUnsandboxed: true` key below opts it in and its `runner-config.json` says `"sandbox": "optional"`. Every unsandboxed launch prints `SANDBOX_SKIPPED <key>: <why>` and posts a sandbox notice. Every refusal is posted to the lane's thread (or the Toodo chat's default room), and `dori doctor` fails when the wrapper or `bwrap` is missing; on a Mac runner it checks the Seatbelt wrapper and reports `seatbelt`. A bubblewrap wrapper ships as [`scripts/templates/lane-sandbox.sh`](skills/dori-mode/scripts/templates/lane-sandbox.sh); install it on PATH as `lane-sandbox`; once it is in `~/.local/bin`, `dori update` and the supervisor's start keep it in step with the template. The macOS wrapper, [`scripts/templates/lane-sandbox-macos.sh`](skills/dori-mode/scripts/templates/lane-sandbox-macos.sh), takes the same inputs and runs the agent under `sandbox-exec`. Seatbelt cannot hide paths, only refuse them (EPERM), so reads stay broadly allowed. The sandbox is kept shallow: it blocks credentials, the few paths a lane could use to break the host or run code outside the sandbox, and deletes outside the lane's own work area, and leaves the rest open. Reads (all but the hidden paths), writes, and socket and network connects are allowed. Deleting a file or directory and renaming one away (`mv` out, an atomic save by rename over an existing file) work only in the deletable set: the cwd and its git common dir, the worktree root, each repo's `.git` (not its hooks), the lane's out file and `TMPDIR`, `/tmp`, `~/.omo`, `~/.cache`, the package caches, the Toodo root's work dirs, write grants, and the agent and build tool state in `~/.claude`, `~/.codex`, `~/.local/state/claude`, `~/.gradle`, `~/.android` and `~/.swiftpm`. Everywhere else those are refused, while plain writes and truncating a file in place still work. On Linux bubblewrap sets up the mounts and a Landlock rule applied inside the sandbox refuses the deletes; a host without Landlock (an older kernel, or no `bun`) starts lanes without the delete rule, the wrapper warns on stderr, `--check` prints `DORI_LANE_DELETE_GUARD=0` and `--explain` says the guard is off. On macOS Seatbelt refuses `file-write-unlink` outside the deletable set. On Linux `$HOME` itself stays read-only, so a lane cannot create a new top-level file there, but every existing top-level entry of it is writable (deletes refused), and `/data` is read-only apart from the worktree root, each repo's `.git` and grants under it. Both refuse writes to `~/.toodo` itself and what dori runs or trusts in it (`runner` but the lane's own out file, `bin`, `src`, `dori-boot-prep.sh`, `config.json*`, `ops`, `lead`, `lane-attachments`, `worktrees`), while its work dirs such as `~/.toodo/research` and `~/.toodo/heavy` are writable; `~/.ssh`, shell startup files, `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, `~/.gitconfig`, `~/.config/git`, `~/.config/gh`, systemd and autostart config on Linux, `~/Library/LaunchAgents` and `~/Library/Keychains` on macOS, and repo `.git/hooks`, since the host runs those outside the sandbox. Both wrappers hide what no lane may read, after the cwd and every grant: `~/.toodo/runner` but the lane's own brief, files, out dir and token (other lanes' briefs and tokens and the control sockets stay out of reach), `~/.toodo/env`, `secrets` and `state` (but `state/review-inputs`, read-only), `~/.ssh` but `known_hosts` and `config`, the shared credential list and the host's `~/.toodo/lane-sandbox-hide` (see [Lane sandbox hiding](skills/dori-mode/references/secrets.md#lane-sandbox-hiding)); `lane-sandbox --explain` prints the exact table. On macOS a hidden path is refused (EPERM) rather than hidden; only the entry names of `~/.toodo/runner` and `~/.toodo/runner/lanes` stay listable, because omo resolves every parent of a cwd-less lane's directory, and `/bin/ps` and `/usr/bin/log`, which refuse to run under a sandbox, run outside the profile. It takes extra read-write paths from `LANE_SANDBOX_RW`, and the local runner has it bind `<leadCwd>/state/verify` read-write through `LANE_SANDBOX_VERIFY`, so review it before use |
| `hooks.threadReply` | optional messenger CLI, as an argv list with `{thread}` and `{text}`, used only for the sandbox notice of a lane with no Toodo task; without it, the notice goes to the Toodo chat's default room |

The rest (timings, thresholds, heavy-slot count) has sensible defaults. The full table is in [`references/scripts.md`](skills/dori-mode/references/scripts.md). `DORI_CONFIG`, `DORI_STATE_DIR` and `DORI_LEAD_PANE` override the file.

The lead's pane isn't configured: the supervisor opens it as the hc terminal `dori-lead` when it's missing and records it in `<stateDir>/herdr-panes.json`. An older config's `leadPane` is copied there once and then ignored. A leftover `leadRuntime` key is ignored, and `dori setup --migrate` removes it, along with `laneRuntime` from the local runner's `runner-config.json`: hc is the only terminal runtime.

## Onboarding

On first setup, before it reads anything of yours, the Dori asks whether it may learn how you work: your tools, what you're working on and why, who you and your company are. Only if you say yes does it look at your tools, one at a time. For each one it says which integration it would use and what that reads, for example a CLI that reads Gmail and Calendar so it can watch your schedule, and asks before it touches it. Tools you decline are skipped and remembered.

Everything is read-only. It writes what it learns to memory as it goes and ends with a short summary of what it knows and what's still missing. The full process is in [`references/onboarding.md`](skills/dori-mode/references/onboarding.md).

## Routing a request

The Dori decides on its own how to handle each message.

- Questions, status checks, lookups and small edits get answered directly, with no new session.
- Code that ends in a PR, multi-step work, and anything long or parallel gets a lane. If an idle lane already owns that repo, the work goes there instead.
- When the host is short on memory, disk or panes (`dori can-launch` says HOLD), nothing new opens. The work is queued and the Dori tells you why.
- New work gets a new thread. A follow-up goes back to its original thread, reopening the old session if its lane was closed. A quick question is answered where you asked it.

## The session registry

Every lane gets one JSON file under `~/.toodo/state/lanes/`. It maps the messenger thread to the hc pane, the pane to the agent's own session id, and records a status: `working`, `done-claimed`, `verified-done`, `not-done` or `closed`. Each change is kept in a history. A closed lane's file moves to `~/.toodo/state/lanes-archive/`, so `lanes/` holds only the open ones.

`dori sync` compares that against the panes that are actually running and tells you what drifted: a pane that went away, a session id that changed, a lane with no way to prove it's finished. It never deletes anything. Add `--write` and it saves the session ids it found.

## The 5-minute done flow

A lane says it's finished:

```sh
dori claim-done fix-login --evidence "merged acme/app#412 (a1b2c3d)"
```

The Dori sees `LANE_DONE_CLAIMED`, and the lane is told it closes in five minutes. You can push back in that window:

```sh
dori object-done fix-login --reason "the changelog entry is missing"
```

The reason goes straight to the lane, which keeps working and claims again later. If nobody objects, `dori watch` closes the lane once the window is up. Before it does, it reads every `Done =` signal live again, and it refuses if a worktree still has commits that never reached a remote, uncommitted changes or untracked files. Either one turns the claim back into not-done, with the reason. Restarting the watcher doesn't reset the clock.

### What counts as done

A lane's `Done =` line lists signals the watcher can check for itself:
- a PR merged;
- an issue closed;
- a package version published;
- for work that never ends in a PR (a local setup, a QA pass, a running service): a command that exits 0, a file with the expected hash or JSON field, or a URL that answers with the expected status and body.

```
Done = command ["bun","test"] stdout~" 0 fail"; file qa/report.json json:.passed=true; url http://localhost:3000/health body~"ready"
```

The watcher runs each check itself when it closes the lane, with no shell, and never takes the lane's word for it. A signal it can't parse is refused when the lane is launched. The full syntax is in [`references/sessions.md`](skills/dori-mode/references/sessions.md).

## Commands

| Command | What it does |
|---|---|
| `dori launch <key> ...` | write the lane footer into the brief, open a tab, start the agent, check for startup errors |
| `dori adopt <key> --pane ID ...` | register a lane that's already running |
| `dori sync [--write]` | registry against live panes, plus drift |
| `dori claim-done` / `object-done` / `close` | the done flow |
| `dori pause` / `resume` | the owner said wait: goal paused, running turn stopped; and back |
| `dori watch` | the auto-close watcher; run it as a persistent monitor |
| `dori freshness [--loop MIN]` | escalate to the lead an idle lane that stopped without claiming done and stays silent; never types into a lane |
| `dori dead-panes [--loop MIN]` | report agent panes that stopped |
| `dori guard [--loop MIN]` | alert on load, memory, disk and pane count, per runner machine too (from its samples, shown in `dori status`) |
| `dori heavy <label> -- <cmd>` | run a build, test suite or emulator only when a slot is free and load is low (one per machine) |

Text sent to a pane always goes as one argument, never through a shell string, and the CLI reports each send as delivered or unconfirmed.

## Utilities

The CLI also carries the messenger pieces a Dori needs. You can import them as typed modules from `scripts/src/messenger/`.

| Command | What it does |
|---|---|
| `dori send --to REF\|alerts --text X [--file PATH ...]` | post on the Toodo chat (`--to alerts` is its default room); the text is posted as written, with secrets masked |
| `dori typing REF [--off]` | show or clear the typing dots in a Toodo chat channel or thread |
| `dori transcribe <file>` | turn a voice note into text through your `hooks.transcribe` command |
| `dori can-launch` | tell whether there's room for another lane |

The modules also cover a few things that have no command:
- `typingWhile`, which shows the typing indicator while a piece of work runs.

## Tests

CI runs only the typecheck. Run the tests locally:

```sh
cd skills/dori-mode/scripts
bun install
bun test           # behaviour tests against fake hc, git and a fake GitHub API
bunx tsgo --noEmit # typecheck
```

The tests never touch a real pane, repo or GitHub.

## Sponsoring

If Dori mode is useful to you, you can support its development through
[GitHub Sponsors](https://github.com/sponsors/dev-bokdong).

## License

Dori mode is part of Toodo and shares its license, the [MIT License](../LICENSE) (`MIT`).
Contributions are accepted under the same license; see
[`CONTRIBUTING.md`](../CONTRIBUTING.md). Code published in the archived
[Dubusoft/dori-mode](https://github.com/Dubusoft/dori-mode) repository is also under the MIT
License.

## Migrate from OmOMeow

If you set up the older OmOMeow mode from the gist, your bot keeps working. Four changes turn it into a Dori.

1. **Pick a Dori name.** "Dori" on its own, or one that ends in Dori, like ShipDori or WorkDori. Tell your agent: "From now on your name is ShipDori and this is ShipDori mode." From then on, "ShipDori mode" is the keyword that turns it on, in place of "OmOMeow mode".
2. **Move the conversation to the Toodo chat.** Dori talks only there; your old bot and server stay as they are, and Dori no longer reads them.
3. **Install this repo** with the one-line install above, and tell your agent "ShipDori mode". It picks up the skill and the `dori` CLI in place of the old pasted prompt.
4. **Run onboarding** if your OmOMeow never did. Just say "run onboarding".

Your existing threads, topics and memory stay as they are.
