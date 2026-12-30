# Linux Server

`toodo-server` is Toodo: it runs headless on a Linux machine for one user, and is used from a browser. It serves:

- the commands of the app as an HTTP API with a server-sent event stream (see [API](#api)),
- the frontend, an installable web app (PWA) that uses them (see [Web App](#web-app)),
- the MCP server for coding agents on the machine (`http://127.0.0.1:47616/mcp`),
- the background work: automatic backups and Web Push notifications,

and keeps its data in SQLite in the server's data directory. Everything is served on one
port, `127.0.0.1:47616` by default (`TOODO_LISTEN`); `toodo init` installs it on
`0.0.0.0:47616`, every interface.

Toodo tracks tasks and keeps their history; it runs no work itself. The server starts no
git, gh, herdr, ssh, tmux, `claude`, or `codex`, and needs no other program on `PATH`. The
agent or person doing a task creates branches and worktrees, runs agents, opens pull
requests, and writes the results into Toodo through MCP or the web app. The one outside
call the server makes is an HTTP `GET` for a task's `url` criteria.

Data of the Windows desktop app that earlier releases shipped can be moved into a server
with `toodo-server import`; see [migrate-desktop-data.md](migrate-desktop-data.md).

## Versions and Releases

Every GitHub release `vX.Y.Z` from 2.0.0 on carries `toodo-vX.Y.Z-<platform>.tar.gz` with
its `.sha256` for `linux-x86_64`, `linux-aarch64` (glibc), `linux-x86_64-musl`,
`linux-aarch64-musl` (Alpine and other musl distributions), `darwin-x86_64`, and
`darwin-aarch64`, and `toodo-vX.Y.Z-windows-x86_64.zip` with its `.sha256`, plus
`install.sh` and `install.ps1`. Each archive holds the one `toodo` binary (`bin/toodo`,
compiled with Bun from `host/src/bin.ts`), the web app (`web/`), `LICENSE`, and Dori's
`NOTICE.md`. `toodo --version` prints the version. The release notes are
`docs/releases/vX.Y.Z.md`; see [v2.0.0](releases/v2.0.0.md) for the changes from 1.x and how
to move a 1.x install over.

The `npm` workflow builds them (`scripts/build-binary.sh`, `scripts/package-release.sh`):

- On every push to `dev`, a prerelease `X.Y.Z-dev.N` (the next patch version of
  `package.json`, `N` the run number): the GitHub prerelease and the npm dist-tag `dev`. The
  dev prereleases before the newest 10 are deleted, except those of 1.x.
- On `main`, the release version: the `Release` workflow starts the run after a push to
  `main`. The release stays a draft until every asset is uploaded, then is published as the
  latest release, and the npm dist-tag `latest` follows.

### npm

`@dubusoft/toodo` is a launcher, not a second build: on install (or on first use, when npm
skips install scripts) it downloads the release asset of its platform from the GitHub
release of its version, checks it against the SHA-256 it was published with
(`checksums.json`, staged by `scripts/package-npm.mjs`), and unpacks it into its own
`vendor/`. It publishes with the `NPM_TOKEN` secret when that is set, else through npm
trusted publishing (OIDC) for `@dubusoft/toodo` (repository Dubusoft/toodo, workflow
`npm.yml`); with neither, the release assets are uploaded and the publish is skipped with a
notice. `node scripts/smoke-npm.mjs <staged dir> --assets <assets dir>` installs a staged
package against the staged assets in a scratch HOME and checks that `toodo init` brings up
a working server.

## Install and Update

```sh
curl -fsSL https://toodo.dev/install.sh | bash
```

To read the script before running it:

```sh
curl -fsSLO https://toodo.dev/install.sh
less install.sh
bash install.sh
```

`https://toodo.dev/install.sh` runs the script of the newest Toodo 2 release. For a
reproducible install, pin a version with the release's own script:
`curl -fsSL https://github.com/Dubusoft/toodo/releases/download/<tag>/install.sh | bash -s -- --version <tag>`.
A 1.x release has no `install.sh` there. The v2.0.0 notes cover moving a
[1.x server](releases/v2.0.0.md#upgrading-from-1x) and a
[standalone dori-mode](releases/v2.0.0.md#from-standalone-dori-mode) over.

`install.sh` (`scripts/install.sh`) picks the asset of the machine, downloads it with its
`.sha256`, refuses it when the checksum does not match, and runs `toodo init` from it.
`toodo init` copies the release to `~/.local/lib/toodo`, records the data directory, and
starts `toodo serve` as the systemd user service `toodo.service` on Linux, or as the launchd
agent `dev.toodo.server` on macOS (log in `<data dir>/server.log`); where neither is
available, or with `--no-service`, it starts a background process with `server.pid` in the
data directory. It waits until the server answers, then prints the web app URL, the addresses
other devices on the network open, the setup code while the server is fresh (see
[Devices](#devices)), the file holding the web access token, and the commands that connect
Claude Code and Codex over MCP.
`~/.local/bin/toodo` links to the installed binary.

Options after the script's own `--version vX.Y.Z` go to `toodo init`: `--port N` or
`--listen HOST:PORT` (default `0.0.0.0:47616` for a new install; running it again keeps the
address the install has, and `--port` changes only its port), `--data-dir DIR` (default
`~/.local/share/toodo-server`), `--no-service`, `--no-mcp`, and `--no-dori` (the server
alone, without Dori and its supervisor; see [Windows](#windows)).

`toodo status` prints whether the server runs and answers (exit `0`, else `3`), and
`toodo start`, `toodo stop`, and `toodo restart` control it. `toodo update` is the update
command of every install: it updates it to the newest version of its channel (prereleases
when it runs a `-dev` version), and the data directory stays. How it does that depends on
how Toodo was installed. With Dori set up, it runs `dori update` (below): installed with npm, that
runs `npm install -g @dubusoft/toodo@<version>` and that version's `toodo init` when npm has a
newer version; installed with `install.sh`, it runs the new release's `install.sh`. Then, newer or not,
`dori update` migrates Dori's config and upgrades its runners. Without Dori, an npm install runs
only the `npm install -g` and `toodo init`, and an `install.sh` install must run `install.sh` again.
`--force` reinstalls the newest version.
Running `install.sh` again, or `toodo init` of a newer npm package, updates it too. `toodo init`
refuses a `toodo.service` it did not write (a checkout's, see [host.md](host.md)), a 1.x
`toodo-server.service` or `toodo-server` agent that is still installed, and an address a
server already answers on.

### npm (existing installs)

Servers installed with `npx @dubusoft/toodo init` or `npm i -g @dubusoft/toodo` keep
working, and `toodo update` keeps updating them. To move one onto the install script, run
the script, then `npm rm -g @dubusoft/toodo` so the npm command can't shadow the release on
`PATH`. The layout and the data directory stay the same.

`toodo uninstall` takes out what `toodo init` and `install.sh` installed: it stops the
server and removes its service (`toodo.service` with its `toodo.service.d` drop-ins, or the
launchd agent `dev.toodo.server`, or the background process), the release in
`~/.local/lib/toodo`, the bun in `~/.local/lib/toodo-bun`, the `dori` command and the
`dori-mode` skill link that init wrote, the `~/.local/bin/toodo` link, omo's MCP server
`toodo` when it points at this server, and `~/.config/toodo/install.json`. It takes the
machine's registrations off with it:

- **toodo.dev.** It signs the machine out of toodo.dev, so the account page no longer lists
  it. The sign-out uses the machine token saved in the data directory, so it works whether
  or not the server was running. When toodo.dev cannot be reached, the token stays, the
  command names the account page to remove the machine on, and it exits `1`; running it
  again tries once more. A later `toodo init` needs `toodo remote connect` (one approval)
  to turn remote access on again.
- **A Dori runner installed on this machine.** This is a runner that a supervisor added
  with Settings > Dori or `dori runner install`. It runs as the systemd user
  unit `dori-runner.service`, the launchd agent `com.dori.runner`, or a process in an hc
  terminal. The command stops it and removes the unit or agent, signs the runner's link out
  of toodo.dev, and deletes the runner dir (`~/.toodo/runner`). The supervisor that added this machine still
  lists it until it is removed there.
- **Dori's runners on other machines.** Each is removed there too, as
  [Runners on other machines](#runners-on-other-machines) describes.
- **Processes.** Any process of the release or of that runner still running after the
  service stopped is stopped too, and Dori's update job is taken out: the launchd job
  `dori-auto-update` on macOS, a `\toodo\toodo-update` task left behind on Windows. A process that does not stop is named, with its pid, and the command exits `1`.

The local runner of a Toodo install runs inside its service and stops with it. The data
directory, its record in `~/.config/toodo/data-dir`, and Dori's settings and state in
the Toodo root `~/.toodo` (with the local runner's keys and the records of runners on other machines) stay,
so a later `toodo init` picks them up again. hc, its autostart, and omo stay too, as other
programs may use them. Installed with npm, the `toodo` command itself stays: `npm uninstall
-g @dubusoft/toodo` removes it.

`toodo uninstall --purge` also deletes the data directory (only when it holds a Toodo
database), its record, the Toodo root (its real directory when the root is a link) plus `~/.dori` when it
is a link into the root or a legacy directory left beside it, and Dori's `dori-failure-notify@.service`. It asks first, or takes `--yes` instead (without a
terminal it refuses unless given `--yes`), and saves a copy of the database in the
temporary directory before it deletes anything, printing its path; move the copy to keep
it. When no copy can be written, the data stays and it exits `1`.

#### Runners on other machines

`toodo uninstall` also removes the runners this machine's Dori installed on other machines,
before Dori itself goes. For each one it runs `dori runner remove --force <label>`: over ssh
for a runner installed over ssh (the systemd unit, the launchd agent, or the Windows logon
task), or over this machine's hc for one installed over hc (it closes the hc terminal
`<label>/dori-runner`). Either way it stops any runner process left there, signs the
runner's toodo.dev link out, and deletes the runner dir resolved there (`~/.toodo/runner`, or `~/.toodo/runner` on a runner still
on the legacy root). Lanes still open on that
runner do not stop it.

A machine that cannot be reached (offline, or a runner added with a pasted command or over
toodo.dev, which leaves no ssh or hc machine to reach it by) is named with what is left on
it, the rest of the uninstall goes on, and the command exits `1`. To take such a runner
off later, run the following on that machine:

- **Linux:** `systemctl --user disable --now dori-runner.service && rm
  ~/.config/systemd/user/dori-runner.service`
- **macOS:** `launchctl bootout gui/$(id -u)/com.dori.runner && rm
  ~/Library/LaunchAgents/com.dori.runner.plist`
- **Windows (PowerShell):** `Unregister-ScheduledTask -TaskPath '\dori\' -TaskName
  'dori-runner' -Confirm:$false; Remove-Item -Recurse -Force "$env:USERPROFILE\.toodo\runner"`
- **Added over hc:** `hc kill <label>/dori-runner` on this machine (hc stays installed), or
  stop its `.toodo/runner/bin/dori.js runner serve` process there, then `rm -rf ~/.toodo/runner`
  there (`~/.dori/runner` on a runner still on the legacy root).

On this machine, `hc machine rm <label>` forgets a machine that was added over hc (`dori runner
remove` does it for a runner installed over ssh, which install adds to hc for the web live view). A runner
linked to toodo.dev stays on the account page until it is removed there.

On Linux a systemd user service stops when its user logs out unless lingering is on;
`toodo init` prints `loginctl enable-linger $USER` when it is off.

### Windows

On Windows 10 1809 or later and Windows 11 (x64), `scripts/install.ps1` is the counterpart of
`install.sh`, for Windows PowerShell 5.1 and PowerShell 7. It installs Toodo with Dori, as
on the other systems:

```powershell
irm https://toodo.dev/install.ps1 | iex
```

`irm ... | iex` passes no parameters, so parameters need the script-block form, such as
`& ([scriptblock]::Create((irm <same URL>))) -ServerOnly` for the server alone. It takes
`-Version`, `-Link CODE`, `-FromFile ZIP` (a `toodo-vX.Y.Z-windows-x86_64.zip` with its
`.sha256` beside it), and the `toodo init` options `-Listen`, `-Port`, `-DataDir`,
`-ServerOnly` (`--no-dori`), `-NoService`, and `-NoMcp`. It never calls `exit`, so a
failure does not close the window it runs in; it ends in an error instead.
`https://toodo.dev/install.ps1` runs the script of the newest Toodo 2 release; the Windows
command of a toodo.dev account page is
`& ([scriptblock]::Create((irm https://toodo.dev/install.ps1))) -Link CODE`. The release is
not code-signed, so antivirus or Windows Defender SmartScreen may warn about `toodo.exe`.

`toodo init` on Windows copies the release to `%LOCALAPPDATA%\Programs\toodo`, keeps
`install.json` and `data-dir` in `%APPDATA%\toodo`, and keeps the data in
`%LOCALAPPDATA%\toodo-server` unless `--data-dir` says otherwise. A new install listens on
`127.0.0.1:47616`. Before the server writes its tokens, the data directory gets a protected
ACL (the user, SYSTEM, and Administrators). The server runs as the scheduled task
`\toodo\toodo-server-<user>`, one per Windows user, so each user of a PC can install Toodo
(`<user>` is the Windows user name with any character outside `A-Z`, `a-z`, `0-9`, `.`, `_`,
and `-` replaced by `_`). A `\toodo\toodo-server` task of an earlier release that is
registered for the same user is ended and unregistered by `toodo init`, `toodo stop`
(ended only), and `toodo uninstall`; one of another user is left alone. The task starts at
each sign-in of the user, runs only while that user is
signed in at the desktop (a sign-in over ssh is not one, so `toodo init` run over ssh
registers the task but exits `1` because the server does not answer; `-NoService` runs it as
a background process instead), and runs
`%APPDATA%\toodo\toodo-task.ps1` under `conhost --headless`, so no console window opens. The
wrapper starts `toodo serve` again 5 s after it exits, appends its output to
`<data dir>\server.log` (rotated at 10 MB), and records its own pid in `task-wrapper.pid`
and the server's in `server.pid`; `toodo stop` ends both trees. `install.ps1` puts the
release's `bin\` on the user's `PATH`, and `toodo uninstall` unregisters the task, deletes
the release and the wrapper, and takes `bin\` off the `PATH` again (Windows deletes no running
program, so the `toodo.exe` running it is moved to the temporary directory, and the command
prints the line that deletes it); a Dori runner installed
for the same user is removed with its own `uninstall.ps1`.

Windows has no SIGHUP, so the supervisor reloads through `POST /admin/reload-supervisor`
on the server's own address, with the token in `<data dir>/admin-token` as
`Authorization: Bearer`. Only a caller on the same machine reaches it: a request through a
reverse proxy or the relay is refused whatever token it carries.

### Dori

Dori is part of every Toodo install. A release carries Dori's source in `dori-src/`, and
`toodo init` (which install.sh and npx run) sets Dori up from it with no option to leave it
out. Setting Dori up needs git and the steps below. For GitHub work, the Toodo host also needs the
`gh` CLI signed in (`gh auth login`, `gh auth setup-git`), and each other machine that runs lanes needs
git and gh sign-ins for GitHub; the toodo.dev GitHub App only delivers webhooks. The setup:

- installs bun of the version the `toodo` binary embeds into `~/.local/lib/toodo-bun`,
  checked against the `SHASUMS256.txt` of bun's release: Dori's CLI runs on it;
- installs hc and omo into `~/.local/bin` with their own installers, at the versions
  `host/src/dori-install.ts` pins, unless that version or a newer one is there;
- installs Dori's dependencies in `~/.local/lib/toodo/dori-src`, writes the `dori`
  command into `~/.local/bin`, links the skill into `~/.agents/skills/dori-mode`, and runs
  `dori setup --yes` (`~/.toodo/config.json`);
- adds this server's `/mcp` with its MCP token to omo's `~/.omo/agent/mcp.json` as
  `toodo`, so the Dori lead and its lanes reach Toodo with no setup of their own;
- runs the service with `DORI_BUN` and a `PATH` that has those tools, and the host starts
  the supervisor from `dori-src/`.

On Windows (x64 only) `~` is `%USERPROFILE%`, the commands are `bun.exe`, `omo.exe`, and
`dori.cmd`, and hc goes to `%LOCALAPPDATA%\Programs\herdr-core`. The lead and the lanes it
opens on the same machine run in PowerShell hc terminals; Windows has no lane sandbox, so
those lanes run without one and each launch says `SANDBOX_SKIPPED`.

Dori talks to the server on `127.0.0.1:47616` with the tokens of the default data directory,
so keep both. Sign in an AI account in Settings > Dori, then write to Dori
in the chat. If Dori cannot be set up, init still starts Toodo, prints why, and exits 1;
until `toodo init` runs again and finishes it, the binary runs Toodo, its web app, and
remote access with the supervisor off, and Settings > Set up Dori shows how to finish.
`dori update` is the internal command that `toodo update` and auto-update run. On a release install it installs the newest release with its install.sh, or on
Windows its install.ps1 in Windows PowerShell (`--dev` takes prereleases too); installed with npm (the global `@dubusoft/toodo` is the
version the release runs), it runs `npm install -g @dubusoft/toodo@<version>` of the
`latest` dist-tag (`--dev`: `dev`) and that version's `toodo init` instead, and never
moves to an older version. The supervisor updates a release by itself: every 5 minutes
it reads the newest published GitHub release of the release's channel (any version for a
`-dev` version, else the latest stable release; drafts don't count; installed with npm, npm's dist-tag of
that channel), and when it is newer runs that `dori update` outside the service (the
systemd user unit `dori-auto-update` on Linux, the launchd job of that label on macOS,
the one-shot task `\toodo\toodo-update` on Windows, which deletes itself once it ran; the
last two log to `~/.toodo/state/auto-update.log`), whatever lanes are open. It starts at most
one such update an hour: a version published sooner after the last update waits,
and the next update installs the newest one, so merges landing minutes apart restart the
server once instead of once each. On Windows the
new release's `toodo init` runs from the copy install.ps1 unpacks in the temp directory: it
ends the logon task and the old `toodo.exe`, replaces the release, and starts the task again
with the address and data directory it had. The lead gets
`AUTO_UPDATE_DONE` or `AUTO_UPDATE_FAILED`; a version that failed is not tried again
until a newer one is published.

A source checkout of this repository runs Dori too (see
[dori/README.md](../dori/README.md)), and Toodo with it ([host.md](host.md)).

### From a Checkout

A checkout runs the TypeScript server with Bun (installed from https://bun.sh); there is
nothing to build for it, only the web app:

```sh
git pull
npm ci && npm run build
TOODO_WEB_DIR=dist-web bun server/src/main.ts
```

It takes the environment of [Run](#run), creates the database of a new data directory, and
migrates an existing one from the schema of the last Rust release. On the owner host the checkout runs as `toodo.service`
instead; see [host.md](host.md).

## Run

```sh
toodo serve              # a release install, as its service runs it
bun host/src/main.ts     # a checkout
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TOODO_LISTEN` | `127.0.0.1:47616` | Address to listen on |
| `TOODO_DATA_DIR` | `$XDG_DATA_HOME/toodo-server` or `~/.local/share/toodo-server` | Database, backups, and access tokens |
| `TOODO_WEB_DIR` | none | Web build to serve; without it only the API and MCP are served |
| `TOODO_PUBLIC_URL` | none | Public HTTPS origin, e.g. `https://toodo.example.com`; turns on OAuth for chat apps (see [Chat Apps over OAuth](#chat-apps-over-oauth)) |
| `TOODO_PUSH_SUBJECT` | `https://github.com/Dubusoft/toodo` | Contact sent to push services with every notification, a `mailto:` or `https:` URL (see [Notifications](#notifications)) |
| `TOODO_PUSH_GATEWAY` | `https://push.toodo.dev` | Push gateway origin for notifications to the iOS and Android app, or `off`; HTTP only for `localhost`, `127.0.0.1`, or `[::1]` (see [Push Gateway and Native Push](push-gateway.md)) |
| `TOODO_CHAT_AGENT_NAME` | `Dori` | Name the chat shows for the agent connected over MCP (see [Chat](#chat)) |
| `TOODO_CHAT_AGENT_AVATAR` | none | Avatar of that agent: an `https:` URL, or a path on the server such as `/avatar.png` |
| `TOODO_PASSWORD_OVER_HTTP` | `private` | Whether the server password is taken over plain HTTP from a private network: `private`, or `off` for HTTPS and this machine only (see [Devices](#devices)) |
| `TOODO_COPY_ATTACHMENTS` | `on` | Whether the text attachments of tasks are copied into documents on start: `on` or `off` (see [Chat](#chat), Task attachments) |

On first start the data directory gets two access tokens:

- `mcp-token`: agents send it to `/mcp` as `Authorization: Bearer <token>`.
- `web-token`: the shared web token. It never has to leave the machine: a browser signs
  in by running the command its sign-in screen shows on this machine, which reads the token
  here and approves the browser, and the browser is registered as a device with a token of
  its own (see [Devices](#devices)). `/api` accepts the shared token too, so local clients
  such as the Dori supervisor keep working.

The data directory is created readable by its owner only (`0700`) and the token files
`0600`; the server tightens an existing directory and token files on start. To replace a
token, delete its file and restart the server; for `mcp-token`, restart it with
`toodo stop` and `toodo start`, which give the new token to the agents `init`
registered. Replacing `web-token` does not sign out registered devices; revoke them one by one. The server logs every token file it creates,
and its start line names both token files and the server's instance id.

A request without a valid token gets `401` with `WWW-Authenticate: Bearer` and a
plain-text body that says why and what to do, never the token: no `Authorization`
header, a header that is not `Bearer <token>` (the scheme is case-insensitive), a token
the server does not accept, or the other surface's token (`web-token` at `/mcp`, the MCP
token at `/api`). At `/mcp` the body also names the server instance, which tells a reply
from another Toodo server, such as one an old configuration reached, apart from this one.
An expired device token gets `401` that says it expired.

Wrong tokens are rate limited per client address and per surface: after 20 wrong tokens
within a minute, every request from that address to that surface (`/api` or `/mcp`) gets
`429` with `Retry-After` until the minute since the first of them is over, even with the
right token. Missing headers and the other surface's token do not count. Behind a reverse
proxy on the same machine that sets `X-Forwarded-For`, each client is limited on its own
address; a proxy that sets none makes every client share the proxy's address, so one
client sending an old token locks out the others for that minute.
For requests through the [relay](relay.md), the host uses the forwarded client address,
so a client sending wrong tokens locks out only itself.

### Backups

The server writes backups of the database into its backup directory, `<data>/backups/`
unless *Settings > Backup & restore* names another absolute path, such as a directory on another
disk (saved as `directory` in `<data>/backup-settings.json`). Backups already in the old
directory stay there and are no longer listed. There are three kinds:

- `toodo-auto-<time>.sqlite3`: on the automatic schedule (every 24 hours by default,
  the newest 7 kept).
- `toodo-pre-restore-<time>.sqlite3`: right before a restore or an import replaces or
  adds data.
- `toodo-pre-migration-v<version>-<time>.sqlite3`: on start or import, right before a newer
  version migrates the database from schema `<version>` to its own. The newest 3 of each of the
  latest 3 schema versions are kept, so a migration that fails on every start neither fills
  the disk nor pushes out the state from before it. If this backup cannot be written, the
  server does not start and leaves the database unchanged; its error names the directory to
  fix. The migration is one-way: to go back to the older server, put this backup in place by
  hand, which loses what was written after it. When the
  database itself is damaged, restore a backup by hand; see
  [Troubleshooting](troubleshooting.md#the-server-does-not-start-restore-a-backup-by-hand).

Each backup is a `VACUUM INTO` snapshot that must pass `PRAGMA integrity_check` before it
takes its name; a damaged one is deleted. Until then its name ends in `.partial`, so one cut
short by a crash is never taken for a backup. Automatic backups and exports read the
database through a connection of their own, so requests keep being served while they
run. When an automatic backup fails, the account button and *Settings > Backup & restore* say so,
with the reason, until one succeeds again.

### Import

```sh
toodo-server import FILE
```

adds the data of another Toodo database, such as a Windows desktop app's (see
[migrate-desktop-data.md](migrate-desktop-data.md)), to the data in `TOODO_DATA_DIR`, then
exits. It imports workspaces, tasks (with dependencies, status history, commit records,
notes, related links, criteria, and pull request snapshots) in one
transaction, after writing a pre-restore backup into `<data>/backups/`. Devices, push
subscriptions, connected OAuth apps, settings, saved reviews, review summaries, and chat messages
are not imported. Records of the removed execution backend (herdr workspaces, runs, machine
settings) are not imported either. The import also leaves out the rows of the unused
`workspace_guidelines` table, while a full backup and restore keeps them. The file is checked and
migrated to the latest schema in memory first; a newer schema than the server's is refused, as is a file whose
live tasks have dependencies that loop, and the file itself is never modified.

Imported IDs go after every ID the server has used: task #N becomes #(N + offset), and the
command prints the offset. Into an empty server, tasks keep their numbers. Stop the
service first (`systemctl --user stop toodo-server`) and start it again afterwards.

### Devices

Each device has its own access token, so a lost phone is revoked alone instead of
rotating the token of every client. The database keeps a device's name, when it was
registered and last seen, when its token expires, what it may do, and when it was
revoked, but only a SHA-256 hash of its token; the token itself is shown to the device
once, when it registers. Revoking is final: the token never works again, and the device
signs in anew by command or with the server password. A device token cannot mint more
tokens or set the server password, and the shared token registers a device only by
approving a browser's sign-in. A device keeps its id after it is revoked, so data kept per
device can refer to it.

A registration under the name of a device that is not revoked reuses that device instead
of adding one: it takes the new token, access, and lifetime, its old token stops working,
and its notification subscription is dropped. A browser that loses its stored token, e.g.
because it clears site data on exit, signs in again and keeps one device; older devices
that share the name are revoked. Two browsers that should both stay signed in need
different names.

A device that went unused for 7 days after a newer device with the same name signed in is
revoked by the server, checked hourly; devices registered to never expire are kept. It signs
in again as usual.

A device token expires once it goes unused for its lifetime: 90 days unless the
registration picks another one (30 days, a year, or never in the web app). Each use moves
its expiry to that long after the use, so a device in use stays signed in, and one left
unused signs in again by command. Tokens registered before their lifetime was kept count
the days they had left after their last use, rounded up, as their lifetime, unless they
expire a whole number of days after they were added, which is then their lifetime. An
expired or revoked token never comes back by being used. A device registered read-only
may read everything the app shows, keep its own notifications, and revoke itself; every
other request gets `403`.
Read-only devices cannot see the MCP token, which can change data.

The last-seen time is checked on the database's read-only connection and written, with
the expiry it moves, at most once a minute per device, so requests do not wait for the
database's writer.

A browser without a token shows a **sign-in command** for Linux, macOS, and Windows
(PowerShell), the one for the server's own system first, with a one-time code in it
(`POST /api/sign-in`, the body of a registration, at most 4 KB, needs no token). Run it in
a terminal on the server's machine: it reads `web-token` from the data directory there
(named from `$HOME` when it lies below the home directory, so the screen shows no user
name) and approves the code over loopback (`POST /api/sign-in/approve/{code}` with the
shared token, which only that token may do: `403` for a device token). Its answer names
the device it signed in. Meanwhile the browser asks every two seconds
(`POST /api/sign-in/wait` with the secret it got with the code, which never leaves it) and,
once approved, gets its device token, once; Settings > Account & devices lists it. Running the command proves what reading
`web-token` proves, so nothing is pasted into the browser and the shared token stays on the
server. A code works once, for 5 minutes (an approved sign-in waits a minute
more for its browser); a wrong, used, or expired code is `404`, and a sign-in that expired
or was collected is `410`. At most 16 sign-ins wait at a time, and a restart drops them.
One address keeps at most 4 waiting; a fifth drops that address's oldest. When all 16 are
taken, the oldest is dropped only if its address holds more than one, so a new start never
evicts another client's only sign-in; otherwise it gets `503` with `Retry-After: 60`. An
address may start 20 sign-ins a minute, counting failed ones; the 21st gets `429` with
`Retry-After`, and so does an address locked out for wrong tokens.
The device name, access, and lifetime are chosen on the sign-in screen before the command
is shown.

A machine linked to a toodo.dev account also signs in the browsers of that account, with
no command: the sign-in on toodo.dev opens the app with a one-time grant for this machine,
and the app posts it with the device's fields (`POST /api/sign-in/account` with the body of
`POST /api/sign-in` and `"grant"`, which needs no token). The host has toodo.dev use the
grant up with its machine token before the device is registered, so a grant works once,
only here, and only for the account this machine is linked to: `403` otherwise, counted
toward the lockout of wrong tokens, and `404` on a server without remote access. The app
names such a device after the browser (`Chrome on macOS`) and sends a key of its own
(`"browserKey"`), kept in the browser: a sign-in with a key replaces only the device of that
key, so two browsers of one kind keep one name each without replacing each other, and the
devices list tells them apart by when each was last used and which one is this browser. See
[Signing In on Any Device](remote-access-service.md#signing-in-on-any-device). Pairing codes and signing in by pasting `web-token` are gone: `/api/pairing` and
`/api/pairing/redeem` answer `410`.

A server reached directly (LAN, VPN, a forwarded port, or your own domain) can also take a
**server password**, for a new browser or phone away from the server's machine. Set it on
that machine with `toodo password` (asked twice, at least 12 characters; without a
terminal, the first line of stdin); `toodo password off` turns it off and `toodo password
status` tells whether it is on. Only an argon2id hash is kept, in `web-password` in the data
directory, readable by the owner alone, and the server reads it on every attempt, so a
change needs no restart. After setup, nothing sets it over the network, so only someone who
can write the data directory changes it, as only someone who can read `web-token` runs the
sign-in command.

**First-run setup.** While the server is fresh, a browser that reaches it directly can claim
it once. A server is fresh while no server password is set, no device was ever registered
(revoked ones count), and remote access is off or absent. Requests the toodo.dev relay
forwards never see setup. Setup is open only on a connection that may send the server
password (the rule below), and every attempt counts toward the password attempt limits.
A browser on another machine (anything but a direct loopback request, a reverse-proxied one
included) must also send the setup code: twelve characters the server keeps in
`setup-code` in the data directory, readable by the owner alone, and prints in its log at
startup while it is fresh; `toodo init` prints it too. So a server listening on the network
is claimed only by someone who can read its machine, not by the first one to find it.
Opened that way, the web app offers two ways to finish:

- **Link to your toodo.dev account** (recommended) turns on remote access and sends the
  browser to toodo.dev to sign in and approve this machine. From then on you sign in to
  this server with that account.
- **Set a server password** instead, if you'd rather not use toodo.dev. It signs that
  browser in, and `toodo password` changes it later.

The routes need no token:

- `GET /api/setup` (and `HEAD`) answers `{ "needed": boolean, "password": boolean,
  "link": boolean, "code": boolean }`: whether the server is fresh, whether this
  connection may set the password, whether it may start linking to toodo.dev (remote
  access is available and the connection is allowed), and whether it must send the setup
  code. Through the relay every field is `false`.
- `POST /api/setup/password` takes the body of `POST /api/sign-in/password` plus
  `setupCode` (case, spaces, and dashes do not matter). It checks the attempt limits first
  (`429` with `Retry-After` when locked out), then answers `409` once the server is set
  up, `403` on a connection that may not send the password or with a wrong or missing setup
  code from another machine, and `400` when the password is too weak. Freshness is checked again right before the hash is
  written, so of two setups sent at once only one wins and the other gets `409`. On success
  it registers the browser as a right password does and answers the same `201` with the
  device and its token.
- `POST /api/setup/link` takes an empty body or `{ "setupCode"?: string }`. It answers
  `409` once set up, `403` on a connection that isn't allowed or without the right setup
  code from another machine, and `404` when the server has no remote access.
  Otherwise it starts the toodo.dev connect and answers `{ "signInUrl": string }`, the
  toodo.dev account page that signs the owner in (a browser already signed in skips that)
  and asks to approve this machine's code; once approved, that page opens this server in
  the app as soon as it is online. `502` when the connect fails.
The sign-in screen asks for it above the command when one is set
(`GET /api/sign-in/password` answers `{ "enabled": boolean, "available": boolean }`, whether
one is set and whether this request may send it, and needs no token), and a
right password registers the browser as an approved command does, with a token of its own
(`POST /api/sign-in/password` with the body of `POST /api/sign-in` and `"password"`):
`201` with the device and its token, `403` for a wrong password, `404` while none is set.

Password sign-in is refused with `403` unless the request came from this machine (a
loopback peer, e.g. through an SSH tunnel), over HTTPS through a reverse proxy on it,
which the proxy tells with `X-Forwarded-Proto: https` or `Forwarded: proto=https`, or over
plain HTTP from a private network: a client at a private IPv4 address (`10.0.0.0/8`,
`172.16.0.0/12`, `192.168.0.0/16`), a link-local one (`169.254.0.0/16`, `fe80::/10`), a
shared one (`100.64.0.0/10`, where Tailscale and carrier NAT live), or an IPv6 unique local
one (`fc00::/7`), as the socket or a proxy on this machine names it. That lets a server
reached at its LAN or VPN address, without a domain or certificate, sign browsers in with
its password, which then crosses that network in clear; the sign-in screen warns so beside
the field. `TOODO_PASSWORD_OVER_HTTP` set to `off` keeps the password off plain HTTP altogether.
Plain HTTP from a public address is always refused, where the password would cross the
internet in clear, and so is the relay, whose browsers sign in with their toodo.dev
account. Where the server would refuse it, the sign-in screen shows no password field,
only a note. Every
attempt counts before the password is checked, so guesses sent at once count too: an
address may make 5 in 15 minutes and all addresses together 20 an hour; beyond either,
`429` with `Retry-After`, as for an address locked out for wrong tokens. Reaching a limit
stops only password sign-in: the command and devices already signed in keep working.

The web app asks for the access and lifetime on the sign-in screen,
lists the devices under **Devices** in Settings with when they expire if unused and whether they are
read-only, marks the current one, and revokes them. Devices live in the database, so restoring a backup also restores the
devices of that backup: devices registered after it sign in again.

**Treat `web-token` like a password to the server account.** It opens every command of
the app, including ones that download or replace the whole database. `mcp-token` gives the MCP
tools only, but still lets an agent start, complete, and conclude tasks.

#### Reaching the Server from Other Devices

Without the [relay](#remote-access-through-toododev), other devices can reach the server
on the LAN, over a VPN, through a forwarded port, or at your own domain. What stays
protected: every `/api` route except sign-in needs a token, wrong tokens lock an address
out (see above), a sign-in command is approved only on the server's machine, the server
password is taken only over HTTPS, from this machine, or from a private network, under its own attempt limits, and `/mcp`
answers only over loopback unless `TOODO_PUBLIC_URL` is set.

The server speaks plain HTTP, so on a non-loopback `TOODO_LISTEN` tokens and data cross
the network unencrypted. It warns about that at startup (and `toodo init` does in its
summary), and the sign-in screen shows a notice on any page that isn't HTTPS or
loopback. Pick one of these instead of exposing the port:

- **VPN or SSH tunnel.** Keep the loopback address and reach it through WireGuard,
  Tailscale, or `ssh -L 47616:127.0.0.1:47616 server`.
- **HTTPS reverse proxy on the same machine.** Keep the loopback address and let the proxy
  terminate TLS. It must set `X-Forwarded-For`: a loopback request carrying
  `X-Forwarded-For`, `Forwarded`, or `CF-Connecting-IP` counts as that remote client, so
  each client is locked out on its own and none gets the rights of a local caller. For the
  server password it must also set `X-Forwarded-Proto` (or `Forwarded` with `proto`) to the
  scheme it took the request over, overwriting what the client sent. Caddy sets both
  headers by itself:

  ```
  toodo.example.com {
    reverse_proxy 127.0.0.1:47616
  }
  ```

Sign-in and the installable web app work at your own domain without `TOODO_PUBLIC_URL`;
that setting is only for [Chat Apps over OAuth](#chat-apps-over-oauth).

### Notifications

A device can get notifications while Toodo is closed, through the Web Push service of
its browser: Chrome and Edge on Android and desktop, Firefox, and Safari on iOS and
iPadOS 16.4 or later once Toodo is added to the Home Screen (Safari has no Web Push in
a plain tab). Web Push needs a secure context, so phones can use the HTTPS app
described in [Remote Access through toodo.dev](#remote-access-through-toododev);
on the server itself, `http://127.0.0.1` counts as secure.

Under **Notifications** in Settings, a device turns notifications on, picks which
ones it gets, and sends itself a test notification. The server applies the choices when
it sends, so a notification turned off is never pushed to that device. The settings
belong to the device, beside its subscription, so a phone and a laptop each choose their own.

| Section | Setting | Notifications | New devices |
| --- | --- | --- | --- |
| Chat | Important messages | The agent posted a message that waits on you: one with choices to pick from or a form, or one in a thread waiting for your answer; or a thread started waiting for your answer, such as a request without choices | On |
| Chat | All chat messages | The agent posted any message, important ones included | On |
| Tasks | Task started | A task moved to `in_progress` | Off |
| Tasks | Task awaiting completion | A task moved to `in_review`, so its work awaits review and completion | On |
| Tasks | Task finished | A task was completed or concluded (`done`) | Off |

Chat notifications come only from channels whose notifications are on, and opening one
opens the [chat](#chat) at that channel or thread; opening a task notification opens its
task. Task notifications come from changes agents make over MCP, not from your own changes
in the app. While notifications are off for a device, the app shows none there either. While
they are on, the open app shows on its own only the task changes the server never pushes, such
as a task paused, and only while its window is not focused; the server's pushes cover the rest,
so nothing arrives twice.

The desktop app gets no pushes, since its page cannot register a service worker. Its
notifications belong to the computer: Settings > Notifications keeps them in the app's storage,
with the same settings and defaults, and the app shows the task changes they allow while it
runs and its window is not focused.

While you use Toodo on one device, your other devices stay quiet for chat: the open app
tells the server (`PUT /api/push/activity`) whether it is shown, focused, and used in the
last three minutes, and repeats it every 30 seconds while it is. Meanwhile a chat
notification goes only to the device in use, and waits on the others. It goes to them once
no other device is in use (the app stops being used, is hidden, or stops reporting for 75
seconds), however long that takes, unless you read the message in the meantime. Task
notifications never wait. A browser signed in without a device of its own counts as another device for every
device. The server keeps this in memory: after a restart every device gets its
notifications until the apps report again, and stopping the server sends what still waits.

A notification of a question waiting on you leaves your devices once it is answered on any of them, cancelled, or
closed by the agent. The Android app removes it on a silent signal. The iOS app and browsers remove it while the app is
open, when it starts, comes back, or sees the change (`POST /api/push/settled`). The desktop app's notifications stay.
See [Clearing Finished Decisions](push-gateway.md#clearing-finished-decisions).

Subscriptions belong to devices. A browser still using the shared `web-token` must sign
out and sign in again by command before enabling notifications. Revoking a device ends its subscription, a device
whose token expired gets no notifications, and a subscription the push service reports
gone is dropped.

Push services are on the public internet, so the server posts only there. A
subscription whose endpoint carries credentials or a fragment, or whose host is or
resolves to a loopback, private, link-local, or otherwise reserved address, is refused;
the same check runs before every notification, on the address the server connects to.
The server follows no redirects from a push service and ignores proxy settings in its
environment.

A notification the push service cannot take for a while (it cannot be reached, or it
answers 429 or 5xx) is tried again after 1, 2, and 4 seconds; while a device's push
service stays unreachable, its other notifications of the same change are skipped. Any
other refusal is not retried. Up to eight devices get their notifications at once, and a
device's notifications of one change get 30 seconds, retries included; a push service
that has not taken them by then counts as unreachable, so one slow push service holds up
neither the other devices nor the next change. Changes that arrive while notifications
are being sent are read together once those are done. The settings show the last notification that did not
reach the device and why, until a notification (such as a test one) reaches it again.

The server signs its requests to push services with a P-256 key (VAPID) that it creates
in `push-key` in the data directory on first start (`0600`, like the tokens). Browsers
bind their subscriptions to that key: replacing or losing the file ends every
subscription, and each device turns notifications on again. Messages are encrypted for
the device (RFC 8291); the push service sees only where to deliver them and when.
Push services keep a message for an offline device for a day.

### Agents

An agent on the server uses the MCP server with this configuration (the token is the
contents of `mcp-token`):

```json
{
  "mcpServers": {
    "toodo": {
      "type": "http",
      "url": "http://127.0.0.1:47616/mcp",
      "headers": { "Authorization": "Bearer <mcp-token>" }
    }
  }
}
```

Claude Code and Codex take it on the command line; `toodo init` prints these with its own
address and token file:

```sh
claude mcp add --scope user --transport http toodo http://127.0.0.1:47616/mcp --header "Authorization: Bearer $(cat ~/.local/share/toodo-server/mcp-token)"
codex mcp add toodo --url http://127.0.0.1:47616/mcp --bearer-token-env-var TOODO_MCP_TOKEN
export TOODO_MCP_TOKEN=$(cat ~/.local/share/toodo-server/mcp-token)   # in the shell profile Codex starts from
```

Without `--scope user`, Claude Code sees Toodo only in the directory the command ran in.
`codex exec` refuses MCP tools that need an approval nobody can give; allow Toodo's with
`-c mcp_servers.toodo.default_tools_approval_mode="approve"`, or the same key under
`[mcp_servers.toodo]` in `~/.codex/config.toml`.

An agent on another machine reaches the server the way a browser does: over an SSH
tunnel to the loopback port (`ssh -L 47616:127.0.0.1:47616 <server>`). Don't point local
agents at a public hostname.

Settings > External AI connections in the web app copies these commands, this config, or the MCP token alone
("Copy MCP token for agents"; it is not the web sign-in token), checks with **Test
connection** that the server accepts the token it shows, and shows the server instance
and the last request `/mcp` turned away, with its
reason and how many it turned away since the server started. The MCP `initialize` reply
names the instance in `serverInfo.title`.

### Agent MCP Tools

The MCP server has 57 tools:

- Skill: `read_toodo_skill`.
- Workspaces: `list_workspaces`, `create_workspace`, `update_workspace`,
  `archive_workspace`.
- Reading tasks: `list_tasks`, `search_tasks`, `get_task`, `get_task_context`, `current_task`
  (finds a task by one of its refs, such as `lane:search`). `get_task_context` replies with
  [what still holds of a task](agents.md#following-progress) in at most `limit` characters of
  JSON (8,000 when omitted, 2,000 to 24,000); web clients, including read-only devices, call
  it with the same `id` and `limit`. `list_tasks` replies `{ "tasks": [...], "more" }`,
  at most `limit` tasks (50 when omitted), with `more` true when the limit left matching
  tasks out. Each task carries `ready`, `blockedBy`, `dependents`, `dependentCount` (the
  unfinished tasks waiting on it, directly or not), and `unblocksDue` (the nearest due
  date among them). `order` is `id` (the default: the newest matches by ascending ID),
  `unblocks` (what to start next: work due soonest freed first, then the most tasks
  freed), or `due` (the task's own due date, none last); `brief: true` lists only the
  fields needed to choose, with links as IDs. `search_tasks` replies
  `{ "tasks": [...], "omitted": [...] }` in at most 20,000 characters: each task carries an
  `excerpt` of its conclusion or of the text that matched, the `match` (`from` and `text`)
  that its title and excerpt do not show, and, when only a document of it has some of the
  words, that `document` (`id`, `name`, and the passage as `text`); `omitted` lists the IDs
  of the tasks that did not fit. `fields` limits the search to parts of a task, e.g.
  `["conclusion", "decisions"]`.
- Task outputs: `attach_to_task` for files, `put_task_document` and `get_task_document`
  for [long texts](agents.md#closing-out). MCP and web `get_task` include `documents`
  without bodies. Web clients, including read-only devices, can call `list_task_documents`
  with `taskId` and `get_task_document` with `id`, `offset` and `limit`. Only a new
  document or changed body triggers `tasks-changed`.
- Planning: `create_task`, `create_plan`, `update_task`, `move_task`, `add_dependency`,
  `remove_dependency`, `add_related`, `remove_related`, `add_criterion`,
  `remove_criterion`.
- Recording work: `start_task`, `add_progress_note`, `report_blocker`, `close_note`, `check_criterion`,
  `pause_task`, `resume_task`, `wait_task`, `end_wait`, `complete_task`, `conclude_task`,
  `reopen_task`, `delete_task`, `delete_done_tasks`.
- Review: `review_report`, `get_review_summary`, `save_review_summary`.
- Chat (see [Chat](#chat)): `peek_pending`, `take_pending`, `peek_deleted_chat`,
  `take_deleted_chat`, `ack_chat`, `reply_in_chat`, `close_chat_actions`,
  `set_form_notice`, `mark_chat_handled`, `list_chat`, `search_chat`, `set_typing`, `list_channels`,
  `create_channel`, `list_threads`, `create_thread`, `update_thread`.

Two of them help an agent wire a plan:

- **Create.** `create_task` takes `depends_on` and `related`, so a plan is wired in one
  call; an unknown task in either rejects the call and creates nothing.
- **Plan.** `create_plan` creates several tasks in one call and one transaction. Each
  task takes the fields of `create_task` and a `key` unique in the plan; it links to other
  tasks of the plan by key in `depends_on_keys` and `related_keys`, and to existing tasks
  by ID in `depends_on` and `related`. An unknown key or task, a repeated key, keys whose
  dependencies form a cycle, or a failure in any one task rejects the call and creates no
  task. The reply lists the created tasks with their keys, in the order given.

Tool replies that are JSON are written compactly, on one line. The tools that change a
task's fields, criteria, notes, or status reply with a small receipt rather than the whole
task: `{ "id", "status", "ready" }` of the task, `ready` computed as `list_tasks` computes
it, plus what the call changed:

- `add_progress_note`, `report_blocker`, `close_note`: `at` and `note` of the note added or
  closed, with `note` its `{ "id", "closedAt", "closedBy", "closedNote" }`. `close_note` and
  `supersedes` take `note.id`. `noteId` is only the note's position in the task's `notes` (from
  0, oldest first). A repeated `effect_key` adds nothing and replies with the stored note and
  `replayed: true`.
- `add_criterion`, `check_criterion`: `criterionId` and `state` of the new or checked
  criterion; `remove_criterion`: `criterionId` of the removed one.
- `update_task`, `start_task`, `pause_task`, `end_wait`, `resume_task`: nothing more;
  `wait_task` adds `wait`, and `complete_task` adds `resolution`.
- `update_task`, `add_criterion`, `remove_criterion` also add `notice`, a string, when the
  call changed the task's criteria but not its description. It tells the agent to reread the
  description and drop the instructions, comparisons, and output paths the new criteria no
  longer call for, since an executor's brief carries both.

Each of them takes `"verbose": true` to reply with the whole task instead, as before. The
other tools reply as they did, and `get_task` reads the whole task.

`start_task` only records the start: it moves a ready task to `in_progress` with an
optional reason and refs, and creates nothing else. The agent doing the work moves the
task to review with `update_task` (`status: "in_review"`) and finishes it with
`complete_task` or `conclude_task`. Toodo doesn't check whether a pull request merged;
the caller checks that before completing.

`wait_task` makes a `planned`, `in_progress`, or `in_review` task wait until a time, an
RFC 3339 time with an offset such as `2026-11-10T09:00:00+09:00`; an active task is
paused until then. A thread of the server returns each task whose time has passed to
the status it had, checking every few seconds and right after a start, so a wait that
ended while the server was stopped ends when it starts again. Calling `wait_task` again
moves the time, and `end_wait` returns the task now. The task's `wait` field
(`{ "until", "status" }`, `null` when it doesn't wait) tells until when it waits and the
status it returns to (see [workflow.md](workflow.md#task-states)). `wait_task` takes one
task: there is no bulk wait, and an agent must not wait every task, or a batch of them, at
once.

`read_toodo_skill` returns the worker skill (`server/src/mcp/toodo-skill.md`); rules it
shares with the `initialize` instructions come from `server/src/mcp/shared/` (see
[docs/agents.md](agents.md)).

### Chat

The web app has a chat with the agent connected over MCP: the round button at the bottom
right opens it, and shows how many of the agent's messages are unread in its channels.
A thread that follows no task and that the agent marked as waiting on an answer (a decision
or request) is louder than an unread count: the button rings in amber with a flag and the
number of such threads, the conversation's header shows a Decision mark with that number
that opens the longest waiting one, and the sidebar's Needs attention lists it first,
opening it in the chat (a task's thread opens in the task's details). The chat never opens
by itself.
The chat's agent is Dori by default: the chat shows it under the name and avatar of
`TOODO_CHAT_AGENT_NAME` (default `Dori`) and `TOODO_CHAT_AGENT_AVATAR`. The server does not
run the agent itself; Dori, or any other agent with the `mcp-token`, takes the chat's
messages and answers them.

**Channels and threads.** The chat has channels, starting with `#general` (channel 1,
which holds the messages of versions before channels), and threads that follow tasks.
People add, rename, and delete channels in the web app, and the agent adds them too. The
default room can be renamed but not deleted; deleting another channel deletes its threads
and messages with it, attachments included, for good.
Threads are opened by the agent for a task (Dori opens one per task it works on) and, for a
listed task without one, by opening the task in the chat; the web app has no form to start
one, and a thread always opens in the default room. The task's details show its thread and
its conversation. A task has one thread: opening a second one
for it, or linking it to another thread, is refused. The chat's list shows the channels
alone, in the order people set by dragging them: a topic gets a channel of its own, which
people delete once it is over. The chat lists no threads. A task's thread shows in the
task's details; a thread that follows no task (one from an earlier version) opens in the
chat only from where it is asked about: the Decision mark, Needs attention, a notification, a link, or a search hit. Each channel and
thread keeps how far people read it. A channel counts its own messages, which opening it
reaches; the round button adds up the channels' counts only, so a thread the chat does not
list never keeps it up.
A channel's bell turns its notifications on or off for every device. A thread is `open`, or
`closed` when its conversation is over; a closed thread takes no messages until the agent
reopens it. The app has no button to close or reopen a thread.
A thread waiting on a person's answer (`awaitingAt` set) is always open: asking to close it
leaves it open, unless the same edit clears the wait, and marking a closed thread as waiting
reopens it.
Earlier versions could also archive a thread; such threads became closed, read up to
their latest message.

**Replies.** A message's menu (its "More" button, a right-click, or a long-press on a touch
screen) has Copy and, where a message can be sent, Reply, which quotes the message above the
input until the reply is sent or cancelled. The reply shows the quote above its own text, and
a press on it moves to the original. It carries `replyTo: { messageId, original }`, where
`original` is the `author` and `body` of the message it answers, or `null` once that message
was deleted; the reply itself stays and still reaches the agent. A reply goes to the channel
or thread its original is in.

An agent works through the chat tools:

1. `take_pending` returns the people's messages it has not received yet and marks them
   received; `peek_pending` returns them without marking them.
2. `ack_chat` with their `ids` tells the people it read them.
3. `reply_in_chat` posts its answer; `handles` lists the messages it answers, which are
   marked handled by it. It posts in `channel_id` or `thread_id` when given, else where the
   first answered message is, else in channel 1. `mark_chat_handled` marks a message
   handled by an earlier reply (`reply_id`) or by a task made for it (`task_id`).
4. `set_typing` shows that it is writing in `channel_id` or `thread_id` (channel 1 without
   them), only there, for 30 seconds unless sent again; a reply there ends it.

Each message carries its `channelId` and `threadId`. `list_chat` lists the latest messages
with their receipts, of every place or only of `channel_id` (the channel itself) or
`thread_id`, and `before` pages back. `list_channels` lists the channels with `push` and
`unread`, and `create_channel` adds one. `create_thread` opens the thread of `task_id` in
channel 1 (a task has one thread, so `list_threads` with `task_id` finds it first);
`list_threads` lists threads by `channel_id` or `task_id` with their `status`, `closedAt`,
`lastMessage`, `awaitingAt`, and `awaitingQuestion`; and `update_thread` changes a
thread's `title`, its task (`task_id`, or `unlink_task`), its `status`, or its waiting
state (`awaiting`). Set `awaiting: true` while the agent waits for an answer, such as a
decision or a request: the first waiting time is kept in `awaitingAt`, waiting threads
appear first, newest waiting time first, and the app lists the thread's task under Needs
answer. With it, `question` says on one line what the thread waits on, such as the
question of the decision asked there: `awaitingQuestion` keeps it, and the app shows it
under the thread in Needs attention and the chat list, so the wait stays named whatever is
posted after it. A later `question` replaces it, and `awaiting: true` without one keeps it.
Set `awaiting: false` once it is answered, which clears both.
**Actions.** `reply_in_chat` takes up to 10 `actions`, each `{ "key", "label", "style" }`
(`style` is `default`, `primary`, or `danger`), which the app shows as buttons under the
message: a question to decide, a request to approve, a thread to close, or any other
choice. A person may choose one; the message then takes no other choice. The choice
reaches the agent as a person's message in the same place, with the action's label as its
body and `choiceOf: { messageId, key }`, so `take_pending`, the receipts, and the overdue
note apply to it as to any message; the agent's message shows it in `chosen`
(`{ key, at, choiceId }`). Toodo stores the choice only: what it means stays with the agent.

With `changeable: true` on `reply_in_chat`, a person may change the choice: choosing a
different action stores a new choice message, delivered and announced like the first, and
choosing the current one again returns it unchanged. Every message lists its choices in
`choices` (oldest first; `chosen` is the newest) and says whether it is `changeable`. Once
the agent has acted on the answer it calls `close_chat_actions` with the message's `id`:
`actionsClosed` becomes `{ at }` (closing again keeps the first time), the app refreshes
on `chat-changed`, and any further choice on the message is refused with HTTP 409 and a
`chat_actions_closed` storage failure. Without `changeable` a second choice is refused as
before.

**Forms.** `reply_in_chat` also takes a `form`, `{ "title", "items" }`, with 1 to 30
items, each `{ "id", "question", "details", "options", "recommend", "allow_text" }`:
questions a person answers together in one dialog of the app, each by choosing an option
or, where `allow_text` is set, by writing an answer. The app saves the answers as a draft
every device shares (`save_chat_form_draft`, the message's `form.draft`) and submits them
all at once (`submit_chat_form`). A submission reaches the agent as a person's message in
the same place, one line per item as its body and `formOf: { messageId, answers }`, each
answer `{ item, choice, text }`; the agent's message shows it in `form.submitted`. Both
commands announce `chat-changed`. A later submission with other answers is a new message
that replaces it, until the agent calls `close_chat_actions` on the message, which closes
the form as it closes actions. An item without options may set `one_time`: it asks for a
one-time value such as a login code, never a password or key. That answer is left out of the
draft, reads `***` in the message's body, and stays in the submission's `answers` only until
the form closes, when its `text` becomes empty. A person may also close the form without answering
(`dismiss_chat_form`): that reaches the agent as a person's message whose `formOf` has no
answers, and it closes the form's actions at once.
While the form takes answers, the agent may set a notice on it with `set_form_notice`
(`id`, `notice`: 1 to 500 characters, or `null` to clear it), such as that it went on without
the answer: the message carries it in `form.notice`, and the app shows it as plain text above
the questions until the form closes. It announces `chat-changed` but sends no notification
and closes nothing; on a closed form it is refused like a late answer.

**Attachments.** People attach files in the app and the agent with
`POST /mcp/attachments?name=<file name>` (the file as the body, its `Content-Type`, and the
MCP token), each at most 25 MB. An upload returns `{ id, name, contentType, size }`, and a
message takes it by `id`: `attachments` of `reply_in_chat`, or of `send_chat_message` in the
app. A message with files may have an empty body, which then reads as the file names.
Each message lists its `attachments`; the agent reads one with `GET /mcp/attachments/{id}`
and the MCP token, and the app with `GET /api/chat/attachments/{id}`. An upload no message
takes within a day is dropped. The files are kept in `attachments/` of the data directory,
which backups of the database do not include.

**Task attachments.** A task keeps files too, such as the outputs of the work done on it.
They are uploaded the same way and a task takes them instead of a message: the agent's
`attach_to_task` (`task_id`, `attachments`), or `attach_to_task` in the app, whose task
details list, open, and remove them (`list_task_attachments`, `remove_task_attachment`).
`get_task` lists a task's `attachments`, and each is read back like a message's file. A
file is on a message or on a task, never both, and is not dropped as an unsent upload; a
purged task's files are.

Dori attaches a lane's report and also stores it as a document. `list_task_attachments` sets
`storedAsDocument` on a file the agent attached when a document of the task has its name and
exactly its text. The task details leave such a file out of the files and their count: its
document shows the whole text and downloads it. A file without such a document, and any file
a person attached, stays in the list.

On start the server copies the Markdown and plain text attachments of tasks (`.md`,
`.markdown`, `.txt`, or a text type and no file extension) into
[documents](agents.md#closing-out), whose text can be searched. The attachments stay, and
each is copied once: its document has the source `attachment:<id>`, and later starts copy
only those that have none. It skips a file that is over 256 KiB, missing, empty, not
UTF-8 text, or holding what looks like a credential, one whose name is over 200
characters, and one whose task is archived, has 20 documents, or already has a document
with the same text from elsewhere. One log line has both counts:

```
toodo: copied 12 task attachments to documents, skipped 3 (2 credential, 1 too large)
```

To undo it, restart the server with `TOODO_COPY_ATTACHMENTS=off` first, or the next start
copies them again. Then stop the server and run this on the database in the data directory:

```sql
DELETE FROM task_documents WHERE source LIKE 'attachment:%';
```

**Search.** `search_chat` (and the search in the app's chat) finds earlier messages: every
word of `query` must appear in a message, ignoring case; `channel_id` keeps to a channel and
its threads, `thread_id` to a thread. Each hit carries the message, `channelName`, and
`threadTitle`, the best match first.

**Composer.** The app's composer is one row, as in other messengers: a **+** button that
attaches files, the input, and the send button. On a touch keyboard Enter starts a new
line and only the send button sends; with a physical keyboard Enter sends and Shift+Enter
starts a new line.

**Voice input.** Where the browser offers speech recognition (Chrome on desktop and
Android), the composer shows a microphone in the send button's place while there is
nothing to send, and keeps it while it listens: what the person says, recognized in the
browser's language, joins the draft, which they send like typed text. Once they stop
speaking, the draft sends itself: after 1.5 seconds of silence a two-second countdown
shows with a **Cancel** button. More speech starts the wait over; Cancel, typing, or
stopping the microphone by hand keeps the draft unsent for editing. **Send voice messages
automatically** in the chat turns this off on that device, leaving the send
button. The browser recognizes speech through its own service, so voice input needs a
connection; the server receives only the text.

**Unsent messages.** A message the app could not get to the server, because the server
was unreachable, waits in the browser under its client id, also across reloads, and goes
out when the server answers again. The server stores a message once per client id, so it
appears once however often it is sent. One the server refused shows why, with a retry.

Each person's message shows its receipt in the app: sent, then read once the agent
acknowledges it. One not handled within 10 minutes shows that it waits for an answer. A message the agent posts reaches the devices that turned on **Agent
messages in the chat** under [Notifications](#notifications). Chat apps connected over
OAuth do not get the chat tools.

### Task Resources

Tasks are MCP resources, so an agent can wait for a change instead of calling `get_task`
again and again:

- `toodo://tasks/{task_id}`: the task as `get_task` returns it, including `ready` and
  `blockedBy`, so a task's resource changes when a task it depends on is done.

`resources/list` lists the tasks that are not done, and `resources/templates/list` the
URI template. The endpoint is stateless, so notifications need a client of protocol
`2026-07-28`, which opens a `subscriptions/listen` stream with `resourceSubscriptions` (and
optionally `resourcesListChanged`). The stream gets `notifications/resources/updated` for
each watched resource whose content changed, and `notifications/resources/list_changed`
when a task is added, is done, or comes back. The server reads the watched resources again
after every change the app announces, and at least every 5 seconds. Clients of earlier
protocols, which start with `initialize`, can read the resources, but the server does not
offer them `resources/subscribe`: their notifications would need a session.

### Chat Apps over OAuth

The ChatGPT and Claude apps can plan in Toodo as a remote MCP server. They can't hold the
static `mcp-token`, so they sign in with OAuth instead, and the server owner approves each
one. This is public mode, and it's off by default.

**Turning it on.** Put the server behind your own HTTPS reverse proxy and set
`TOODO_PUBLIC_URL` to the origin the apps reach it at. The proxy must forward `/mcp`,
`/oauth/`, and `/.well-known/` to the server, preserving the public `Host` header.
The toodo.dev relay app does not serve these endpoints.
For example, set `Environment=TOODO_PUBLIC_URL=https://toodo.example.com` in the
[systemd](#systemd) unit. It must be `https://` with no path, query, or fragment (a
trailing `/` is fine); `http://` is accepted only for `localhost`, `127.0.0.1`, and
`[::1]`. Anything else stops the server at start with a message naming the expected form.

Without `TOODO_PUBLIC_URL`, the OAuth and discovery paths answer `404`, and `/mcp` accepts
only the MCP token, only from loopback peers with a loopback `Host`. A request from another
address gets `403` saying to connect through loopback or set `TOODO_PUBLIC_URL`.
In public mode, `/mcp` also accepts the public host, and requests may come from
any peer. Local agents keep using `mcp-token`
on loopback as before and still see every tool.

**What a chat app can do.** An app gets one or both scopes:

- `toodo.read`: `read_toodo_skill`, `list_workspaces`, `list_tasks`, `search_tasks`,
  `get_task`, `get_task_context`, `get_task_document`, `review_report`,
  `get_review_summary`, and the
  [task resources](#task-resources).
- `toodo.write`: the read tools, plus `create_workspace`, `create_task`, `create_plan`,
  `update_task`, `move_task`, `add_dependency`, `remove_dependency`, `add_related`,
  `remove_related`, `add_criterion`, `remove_criterion`, `check_criterion`, `add_progress_note`,
  `put_task_document`, `report_blocker`, `close_note`, `pause_task`, `wait_task`, and `save_review_summary`.

The other tools stay local: `current_task`, `start_task`, `resume_task`, `end_wait`,
`complete_task`, `conclude_task`, `delete_task`, `delete_done_tasks`, `reopen_task`,
`update_workspace`, and `archive_workspace` never appear in an app's tool list, and calling one is refused even
with `toodo.write`. So a chat app plans tasks and adds notes to them, and the person or
agent doing the work starts and completes them. `check_criterion` checks a stored manual
criterion. An app's `initialize` (or `server/discover`) reply and `read_toodo_skill` carry
planning instructions for a chat.

**Connecting.** In ChatGPT or Claude, add a custom (remote) MCP connector with the URL
`https://toodo.example.com/mcp` (the chat apps card
under **External AI connections** copies it) and OAuth authentication; leave client ID and secret empty,
since the app registers itself. The app finds the authorization server from the `401`
at `/mcp`, which points at `/.well-known/oauth-protected-resource/mcp`. It then opens the
consent page at `/oauth/authorize` in the browser: it names the app and where it returns
to, lists the scopes (read is always granted; untick write for a read-only app), and asks
for `web-token`. Approve, and the browser returns to the app. After 5 wrong tokens within
a minute from one address, on any consent request, the consent page answers that address
`429` with `Retry-After` until the minute since the first of them is over, even with the
right token; wait, then go back and approve again.

**Tokens and revoking.** An access token lasts an hour and a refresh token 30 days. Each
refresh replaces both, and a refresh token presented twice revokes the whole grant, so a
copied token stops working once either side uses it. Only SHA-256 hashes of tokens and
client secrets are stored. To disconnect an app, revoke it in the chat apps card under
**External AI connections** in Settings, which also shows the public MCP URL, or disconnect it in the app itself; either
ends its access and refresh tokens at once, and the app connects again through the consent
page. The card shows only in public mode, or while apps approved in an earlier public setup
still hold a grant; a server without either shows none, since no chat app can connect to it.

The endpoints, all under the public URL:

- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`:
  protected resource metadata (RFC 9728).
- `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`:
  authorization server metadata (RFC 8414).
- `POST /oauth/register`: dynamic client registration (RFC 7591). Client ID metadata
  documents (an `https://` URL as `client_id`) work too.
- `GET` and `POST /oauth/authorize`: the consent page; PKCE with `S256` is required.
- `POST /oauth/token` and `POST /oauth/revoke`.

### systemd

On the owner's host, Toodo and Dori run as the one service `toodo.service` from a checkout
instead; see [host.md](host.md). A release install's `toodo init` writes
`~/.config/systemd/user/toodo.service` like this (the first line marks it as its own, so it
never replaces a checkout's unit):

```ini
# Written by toodo init; run toodo init again to change it.
[Unit]
Description=Toodo
Wants=network-online.target
After=network-online.target

[Service]
Environment=TOODO_DATA_DIR=/home/me/.local/share/toodo-server
Environment=TOODO_LISTEN=0.0.0.0:47616
Environment=TOODO_WEB_DIR=/home/me/.local/lib/toodo/web
ExecStart=/home/me/.local/lib/toodo/bin/toodo serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Run `toodo init` again to change the address or data directory; it rewrites the unit and
restarts the service. Settings such as `TOODO_PUBLIC_URL` go in a drop-in,
`~/.config/systemd/user/toodo.service.d/override.conf`, which `toodo init` leaves alone.
`loginctl enable-linger $USER` keeps the service running without a login session.

## Web App

The web build of the frontend uses the server from a browser. A release install serves the copy it
carries (`~/.local/lib/toodo/web`); from a checkout, build it with
`npm ci && npm run build` into `dist-web/` and point `TOODO_WEB_DIR` at it. The
browser signs in once by command (see [Devices](#devices)), registers itself as a device, and
keeps its device token in local storage.

It is an installable web app (PWA): browsers offer to install it from the server URL, and
it then opens in its own window. The app offers it as well: a banner installs it in
browsers that can (Chrome, Edge), and on iPhone and iPad it explains *Share > Add to Home
Screen*; dismissing the banner hides it on that browser for good. Browsers install web apps only from a secure origin:
`https://`, or `http://127.0.0.1` and `http://localhost`. The build carries a web app
manifest (`/manifest.webmanifest`, icons under `/pwa/`) and a service worker (`/sw.js`)
that caches the app shell, the built HTML, scripts, styles, and icons, so the app starts
without the network. It never caches or answers `/api` or `/mcp`: everything the app
shows comes from the server. Each build has its own cache, which replaces the previous
one once no window uses it any more.

Each build names itself in `/version.json` (a hash of its `index.html`). An open window
asks for it when it starts, when it reconnects to the server (as after an update
restarts it), and when it is shown again; when the server serves another build than the
window runs, a banner offers to reload. *Reload* lets the new build's service worker take
over and loads the new build; *Later* hides the banner until the server serves yet
another build.

For reading offline, the app keeps the last loaded workspaces, task list, and what task
details showed (notes, history, related links, and criteria) in the browser's IndexedDB, and shows them when it starts without the server.
They are kept for the build that saved them and forgotten when the browser's access token
is (sign-in again or a revoked device).

When the server does not answer (it is down, the device is offline, or a proxy in front of
it answers with its own 502-504 or 520-530 error page), the app shows an offline banner
over itself instead of a broken page, and the service worker starts the cached app instead
of showing such an error page. What was loaded stays readable: the banner tells when the
tasks shown were loaded, and buttons that change data are disabled until the server
answers. The app checks again after 2 s, doubling up to 30 s, at
once when the device comes back online or the app is shown again, and on *Try again*;
once the server answers, the screen goes away and everything is loaded again.

Reports are downloaded in the browser, and database backups are downloaded and uploaded (see
[API](#api)). Reach the loopback port through an SSH tunnel
(`ssh -L 47616:127.0.0.1:47616 <server>`, then `http://127.0.0.1:47616`); anything that
puts it on a network needs its own authentication in front, since the web token opens the
whole server account. To open it from a phone, see
[Remote Access through toodo.dev](#remote-access-through-toododev).

The event stream (`/api/events`) is a long-lived server-sent event response with a
keep-alive comment every 15 seconds; a proxy in front must not buffer it. When the stream
drops, or sends nothing for 45 seconds (a connection a network change left half open), the
web app reconnects with the id of the last event it got and the server replays
what it missed; when those events are no longer kept, the web app refetches everything.

Browsers open at most six HTTP/1.1 connections to a server for all their tabs, so on a page
served over plain HTTP the tabs of a browser share one connection for each of the long-lived
streams (`/api/events`, `/api/supervisor/status`, `/api/machines/jobs`), held by a SharedWorker
(`src/web/stream-hub.ts`). A browser without SharedWorker opens them in each tab.

### Task Events for Other Clients

A program on the server's machine, such as an executor's supervisor, can follow task
status without polling: open `GET /api/events` with the web token or a device token and
read the `task-status-changed` and `task-ready` events. They report every change,
whether it came from the web app or an MCP tool; `toodo` CLI commands
only read.

```sh
curl -N -H "Authorization: Bearer $(cat ~/.local/share/toodo-server/web-token)" \
  http://127.0.0.1:47616/api/events
```

- `task-status-changed`: `{ "taskId", "workspaceId", "from", "to", "at" }`. `from` and
  `to` are `planned`, `in_progress`, `in_review`, or `done`; a new task reports
  `"from": null, "to": "planned"`. `at` is when the change was recorded, in Unix seconds.
  A move to `done` covers completion and conclusion alike; `get_task` tells them apart.
  A wait shows as two changes: the pause (`in_progress` or `in_review` to `planned`) when
  it begins, and the return to that status when its time passes or it ends early. A
  waiting task that was `planned` sends neither, since its status does not change.
- `task-ready`: `{ "taskId", "workspaceId", "unblockedBy", "at" }`, sent after the
  `task-status-changed` of `unblockedBy` when that move to `done` finished the last
  unfinished dependency of the planned task `taskId`, whatever its resolution: a
  dependency concluded as not adopted releases its dependents like a completed one.
  Correcting an outcome later between `not_adopted` and `completed` (Set outcome, or
  `conclude_task` with `shipped_with`) changes no readiness, so it sends no `task-ready`.

```text
id: 3f9a01c2-41
event: task-status-changed
data: {"taskId":12,"workspaceId":2,"from":"in_review","to":"done","at":1794190000}

id: 3f9a01c2-42
event: task-ready
data: {"taskId":13,"workspaceId":2,"unblockedBy":12,"at":1794190000}
```

The stream also carries the events the web app uses (`tasks-changed`,
`workspaces-changed`); skip the names you do not handle. A `tasks-changed` or
`workspaces-changed` event with a `client` field tells of a change made in an app: the id that
app sent in the `x-toodo-client` request header, or `null` when it sent none. To resume
after a disconnect, send the id of the last event you handled as `Last-Event-ID`: the
server replays the events after it. A `resync` event instead means some were lost (the
server restarted or more than 256 events went by); read the current state with
`list_tasks` and go on from the id of the `resync` event. A stream opened without
`Last-Event-ID` starts with a `ready` event (not to be confused with `task-ready`)
carrying the id to resume from.

### Remote Access through toodo.dev

The host can connect to the [Toodo relay](relay.md) to let your browser reach this server
outside its local network without opening an inbound port.

The quickest way is the install command on your account page on toodo.dev,
`curl -fsSL https://toodo.dev/install.sh | bash -s -- --link <code>`: it installs Toodo where
it is missing and links the machine to your account (`toodo remote connect --link <code>`),
with no code to approve; where Toodo is already installed it only links it. From then on,
signing in to your account on toodo.dev opens this machine on any device, with no sign-in
command to run here (see [Devices](#devices)). The relay stays on by itself while the
machine is signed in to toodo.dev; there's no switch for it in Settings. Otherwise:

1. Sign the machine in to toodo.dev. On a server whose web app you can't open yet (no
   screen, no inbound port), run this in a terminal on the server:
   ```sh
   toodo remote connect
   ```
   It prints the approval link and code, then waits until the relay is online.
2. Follow the link to toodo.dev on any device and sign in with your Toodo account. Check
   that the approval page shows the same code as the host, then approve this machine.
3. Once the relay is online, sign in with the same toodo.dev account on the new device:
   in the mobile or desktop app, choose **Sign in with your toodo.dev account**; in a
   browser, sign in on toodo.dev, which opens this machine. You can also open the app link
   that `toodo remote connect` and `toodo remote status` print. Or follow the [sign-in command](#devices) shown
   in the app and run it on the server so the shared web token stays there.

`toodo remote status` prints what the relay is doing and exits 0 when it's online, 3 when
it isn't. `toodo remote disconnect` turns it off but keeps the machine signed in, so
`toodo remote connect` turns it back on. `toodo remote forget` turns it off and signs the
machine out of toodo.dev.

The link opens the relay web app and identifies this host. The app sends its
requests, including its event stream, over an end-to-end encrypted relay session. Web Push
notifications go directly from the host to the browser's push service. On an iPhone or
iPad, add the app to the Home Screen after signing in to receive notifications.

Turn off remote access in Settings, or run `toodo remote disconnect`, to disconnect the
relay; `toodo remote status` shows what remote access is doing (exit 0 while it is on), and
`toodo remote forget` also signs the machine out of toodo.dev. These commands ask the
running server on loopback with the web token of its data directory (`--data-dir DIR` in a
checkout). You can still open the web app at the server's local address and sign in by
command without a toodo.dev account.

`GET /api/github`, behind the sign-in (a read-only device may read it), shows the GitHub App installations of the
toodo.dev account this machine is signed in to: the host reads them from toodo.dev's
`GET /api/v1/github/installations` with the machine token, whether the relay is on or off, and answers
`{"state": "connected", "installUrl", "installations"}`, or `{"state": "signed-out"}` while the machine is not
signed in. A failure of toodo.dev answers 502; a server without the host answers 404, as `/api/remote` does.
Settings > Account & devices shows them under GitHub, with the button that installs the App on GitHub.

## Development

`npm run dev` starts the Vite dev server and forwards `/api` and
`/mcp` to a running `toodo-server` (`TOODO_SERVER`, default
`http://127.0.0.1:47616`).

## API

- `POST /api/rpc/<command>`: runs a command by its name in `src/lib/bindings.ts` (e.g. `list_tasks`) with
  its arguments as a JSON object with camelCase keys. A result is `200` with the JSON
  result; a command error is `{ "kind", "code", "message" }` with `422` (invalidInput),
  `404` (notFound), `409` (rejected), `502` (external), or `500` (internal). `code` is one
  of `CommandErrorCode` in `src/lib/bindings.ts`, e.g. `taskNotFound` or
  `dependencyCycle`, shared with the MCP tools. An unknown command is `404` with code
  `unknownCommand` and malformed arguments `400` with code `invalidArguments`. A command
  that panics is `500` with code `commandPanicked`; the panic text goes only to the
  server log.
  `list_guidelines` and `list_effective_guidelines` answer an empty list, for older Dori and app versions that
  still call them.
- `GET /api/events`: server-sent events `tasks-changed`, `workspaces-changed`,
  `task-status-changed`, `task-ready`, `chat-changed`,
  `chat-typing`, `app-language-changed`, and `review-summary-changed`
  with the payloads of the events in
  `src/lib/bindings.ts` (see [Task Events for Other
  Clients](#task-events-for-other-clients)). Every event has an id `<epoch>-<sequence>`; `epoch`
  changes with each server start. A request without `Last-Event-ID` starts with a
  `ready` event carrying the current id. With `Last-Event-ID`, the stream first replays
  the events after it (the server keeps the last 256); when some are gone, the id is of
  another server start, or a reader falls behind, the stream sends a `resync` event
  instead, after which the client refetches everything.
- `GET /api/supervisor/status`: the Dori status panel (Settings > Dori, in full under its Details), as
  server-sent `status` events carrying the supervisor's latest snapshot (the `/status`
  pages, the `/quota` text with the same read per account, which Settings > Dori draws as one card per account, every open lane with its status, its thread and pull request
  links (`https` only), and the working lanes' recent screens, and the runner machines with
  their last reading, typed in `src/lib/supervisor-status.ts`), then each new one; before the
  supervisor's first snapshot the stream starts with `ready`. The navigation's workspace list,
  grouped by machine, the machine picker of the workspace forms, and a task's details follow it
  with `?watch=0`, which is not counted as an
  open panel; a lane opened from the navigation (the Lane tab of its task's details, or the lane
  alone without a task) follows it without, as a panel, while it is shown. Every view on a page
  shares one stream, and over plain HTTP so do all tabs of a browser, because browsers open at most
  six HTTP/1.1 connections to a server and long-lived streams use them up; it opens with
  `?watch=0` unless some view follows it as a panel.
  The server keeps only the latest snapshot, in memory. The supervisor pushes it with
  `PUT /mcp/supervisor-status` and asks how many panels are open with `GET /mcp/supervisor-status` (`{ "watchers": n }`): both take the
  MCP token from loopback only, even in public mode, and a push is refused with `400`
  when it is not a snapshot or `413` above 2 MB. Lane screens and the quota are read only
  while a panel is open. The supervisor pushes every 30 seconds (10 while a panel is open), and on its next pass, within
  5 seconds, once a runner joins or leaves or the set of lanes waiting on a terminal prompt changes.
  A closed lane the owner opened carries the tasks its work was recorded on (`recordedTasks`): the app names the lane by
  the first and opens the others from its screen, while its `task` stays empty, so the lane never moves those tasks.
  Even with `?watch=0`, `asking` follows the runner's last observation unless a successful screen read supersedes it.
  A machine removed through `POST /api/machines` leaves the kept snapshot
  and every stream at once. A screen from a runner at protocol 12 or later also carries `styled`, the same
  lines with their SGR colors, read as a watch-only viewer that never types into or resizes the lane's
  terminal; the lane view draws them in the terminal's colors, scaled down to the panel's width instead
  of scrolling sideways.
- `POST /api/workspaces/{id}/lanes` (`server/src/http/manual-lane.ts`): opens a lane in a workspace for the owner to work
  in without a task (Open lane in the workspace or on the Agents page). Its folder is prepared as a started task's is: a
  new worktree of the workspace's repository from its base branch with the dependencies installed, or the runner's
  default folder for a workspace without a repository. The body is `{ "requestId", "machine"? }`, whose `requestId` a
  retry repeats, and the answer `started` with the `laneKey` (`ws-<workspace>-<hex10>`), `held` when no machine has
  room, or `unconfirmed`. With `machine`, a machine's label, the lane opens there or not at all; without it Dori places
  the lane, on the workspace's machine first.
  When it does not start, no agent runs anywhere: a `502` carries a `message` and, for a worktree that could not be made
  or dependencies that could not be installed, `code` `worktree-failed` or `install-failed`. No task is created. The
  lane is web-manual: Dori sends it nothing by itself and never closes it while its agent runs, and its questions go to
  its owner alone. Unlike a lane started for a task, it takes the owner's messages, answers, and files in its
  conversation. Its record keeps the workspace and the omo session after it ends.
- `GET /api/lane-machines`: for each open workspace, `{ "workspace", "machine", "machines" }`: the machine a lane
  without a task opens on when none is picked, by the placement that opens it, and every machine as
  `{ "label", "blocked" }`. `blocked` is `null` or `{ "code", "detail" }`, the code `disconnected`, `no-repository`,
  `no-worktree-root`, or `no-room`. It starts nothing.
- `POST /api/supervisor/lanes/{key}/files?name=<file name>`: puts a file of at most 256 KB, sent as the body, on the
  machine of an open lane and answers `{ "ok": true, "path" }`, its path there, which the app writes into the message to
  a lane without a task, or into the answer to a lane's question that has no options. A lane started for a task that its
  owner drives in the web terminal takes none. The app makes larger images smaller first. A read-only device is refused.
- `POST /api/tasks/{id}/manual-start`, `POST /api/lanes/{key}/end`, and `/api/lanes/{key}/terminal`
  (`server/src/http/lane-terminal.ts`): lanes' web terminals. Start in the web app opens a lane whose agent waits for
  the owner (web-manual, `wm-<task>-<hex10>`), in its own worktree of the workspace's repository when the workspace
  names one (the start fails when the placed machine has no checkout of it). End lane in a lane's view ends any open
  lane with one confirmation, whatever opened it and whether or not its agent still runs, and without Dori's lead: the
  supervisor closes it (`dori/skills/dori-mode/scripts/src/lane-end.ts`), keeping its worktree, branch, and output
  directory, and leaves its open pull requests open and unmerged. The task linked to it, unless it is done or another
  open lane works on it, is paused and taken off autopilot, so no executor starts it again by itself. Turning autopilot
  on again for that task starts a new lane once it is ready. A lane that claimed done and whose pull requests are merged
  already has its task finished as usual instead. The confirmation says which of these applies. `{ "outcome": "ended" }`
  answers a closed lane, `unconfirmed` or `failed` with a `detail` one that is still open. `POST .../terminal` reserves a
  lane's one writer, whose single-use ticket opens the terminal's output as server-sent events (`GET .../terminal` with the
  ticket in `x-toodo-terminal-ticket`), and `POST .../terminal/{lease}/actions` takes its input, resizes, credit, and
  close; `POST .../terminal/watch` reserves a watch-only viewer of any open lane instead, for any signed-in device,
  read-only included. Only the owner writes: the shared web token from this machine, or a device with full access. A
  web-manual lane takes a writer while its task is in progress on it, or, opened without a task, until it ends. Any other lane's writer is the owner taking over
  an autopilot lane (Take over in its lane view, confirmed first): while it stays attached, Dori treats the lane as a
  web-manual one, sending it no CI or rebase messages, decision answers, or resume commands and holding any
  done claim, and the status lists the lane with `takeover` (another browser shows Owner in control); once it detaches
  (Release control, the view closing, the connection dropping), the lane goes back to its automatic flow. The
  supervisor decides whether a lane can be taken over, refusing one it cannot with `404`; a lane that has a writer
  refuses another with `409`.
- `GET /api/supervisor/schedules` and `POST /api/supervisor/schedules`: the scheduled jobs
  panel (Settings > Dori), the supervisor's `dori schedule` jobs. `GET` answers
  `{ "ok": true, "jobs": [...], "timeZone": { "name", "label" } }`, each job with its
  description (`null` when it has none), schedule, next and last run, and last result, and Dori's `displayTimeZone`, in which the
  panel says schedules ("Every day at 4:00 AM (KST)", in Korean on a Korean browser) and picks them by repeat
  and time; a cron expression the pickers cannot show is listed and edited as it is. The list shows each job's description in place of
  its command (its kind when it has none); the command shows in its edit form. `POST` takes one change (`list`, `add`, `remove`, `run-now`, `pause`, `resume`,
  or `edit` of a job's cron expression or interval, its description (an empty one removes it), `rerunInterrupted` (a
  command a restart cut short runs once more; off by default), or several of them, typed in
  `src/lib/supervisor-schedules.ts`) and answers the same way with every job after it. The
  server keeps none of it: the host hands each request to the supervisor Worker, which
  edits its own `sources.json` and reads it again on its next pass, so a change takes
  effect without a restart. Resuming a job or editing its schedule counts its slots from that moment, so
  the ones it passed are not caught up. A change the supervisor refuses (an unknown job, a
  cron expression that never fires) is `400` with its `error`, a body that is no request
  `400`, and `503` when no supervisor runs beside the server (`toodo-server`, or the host
  in safe mode) or it does not answer within 10 seconds. A read-only device may list the
  jobs but not change them.
- `GET /api/supervisor/review-summary` and `POST /api/supervisor/review-summary`: asking Dori's lead for the
  [summary](architecture.md#review-summaries) of a period (typed in `src/lib/review-summary-request.ts`). `GET` takes
  the query parameters `period`, `from`, `to` (custom periods only), and `workspace_id` (left out for all workspaces);
  `POST` takes a JSON `ReviewSummaryRequest` of `src/lib/api.ts`. Both answer
  `{ "ok": true, "status": { "connected", "pending" } }`: whether the supervisor runs, and the open request with its
  `requestedAt`, `state` (`writing`, or `failed` once 600 seconds passed without a summary), and `secondsLeft`, or
  `null`. A `POST` for a summary that is still `writing` asks for nothing more and answers with that request. The
  server keeps the open requests in its `review_summary_requests` setting for up to a day, and a saved summary ends its
  request; `review-summary-changed` announces both. A body or query that names no period, or an unknown workspace, is
  `400`, as is an order the supervisor refuses; `503` when no supervisor runs beside the server or it does not answer
  within 10 seconds. An order that was not taken leaves no new request. A read-only device may read but not ask.
- `GET /api/machines`, `GET /api/machines/{label}/config`, `POST /api/machines` and
  `GET /api/machines/jobs`: Settings > Dori's work computers (typed in `src/lib/machines.ts`).
  `GET /api/machines` answers `{ "ok": true, "machines": [...], "jobs": [...] }`: the server
  host (runner `local`) and every runner the supervisor knows, each with its state, runner
  version, OS and hc's and omo's versions (a worker's through its runner, `null` with the
  reason while it cannot be asked), why jobs cannot run there (`jobsUnavailable`:
  `runner-outdated` for a runner that cannot run tool jobs, including older Windows runners;
  `null` when they can; older servers may also send `unsupported-os`), the
  providers omo signs in there (`accounts`: omo's own list from `get_auth_providers` over
  `omo --mode rpc`, each with its id, name, `authType` (`oauth` or `api_key`), whether it is
  signed in and from where (`configured`, `source`, `envName`), its accounts read with
  `omo auth check` without credentials (their count `accounts`, and `signedIn`: each one's `name`,
  `displayName`, `email`, subscription (`plan`), `state` (`ready`, `needs-sign-in`, `limited`),
  whether an `environment` variable sets it, and when the sign-in ends (`endsAt`, epoch ms, only
  where that machine can tell); omo gives no `email` for a ChatGPT account, so
  it is read on that machine from the account's stored token, of which nothing else is sent, and
  is `null` when it cannot be read; a runner older than that list only counts them,
  and the panel then shows the count), the accounts omo says must sign in again (`needsSignIn`:
  a sign-in that expired and could not be refreshed, or one the provider rejected), whether one
  more account can be added (`canAdd`; absent while its accounts are not known and from a runner
  that cannot add one), and `blocked` when it cannot be signed in from the web
  app; `null` when omo cannot be asked or the runner predates it), and the latest jobs. `GET .../config` answers a runner's
  `runner-config.json` as config entries: the host's own file, or a worker's over ssh when the
  host has its target. `POST` takes one request: `config-set` of a key (only the placement keys
  `workspaces`, `detectWorkspaces`, `reposRoot` and `worktreeRoot`; every other key runs a
  command or moves the sandbox and is changed on that machine), `install` of `hc` or `omo` on
  a `machine` (an update when it is installed), `login` of an omo `provider` id with its
  `authType` on a `machine` (with `account`, that account alone again; with `add: true`, never
  beside `account`, one more account, leaving the others as they are), `account-remove` of one
  `account` of a `provider` on a `machine` (its other accounts stay), `login-answer` of a running sign-in's `job` with the `value` it
  asked for, `cancel` of a running job, or adding another computer as a
  runner: `precheck` of an ssh `target` and `label` (whether the target resolves to a private
  address, ssh reaches it, and bun is there (the install brings hc and omo itself); it answers the problems found),
  `add-ssh` (a job that runs `dori runner install <target> --label <label>`), or
  `enroll-code` of a `label` and, optionally, the computer's private `address` (a one-time
  code valid for 10 minutes, for the command pasted on the new computer; without an
  `address` the computer finds its own; see `/runner-enroll/` below). `GET /api/machines/addresses`,
  answered by the server itself with or without the supervisor, lists the addresses that command may download from
  (`{ok, addresses}`, each `http://<ip>:<port>`): the private IPv4 addresses the server listens on, LAN (10.x,
  172.16-31.x, 192.168.x) before Tailscale (100.64-127.x). Listening on every interface (`TOODO_LISTEN=0.0.0.0:<port>`)
  those are its network interfaces' private addresses; on one private address, that one; on loopback or a public
  address, none. Add a computer shows only the name and the commands, made again by themselves when the name changes
  or the code expires, and asks for no address. While the server keeps a relay uplink (remote access on, `relayHost`
  of `GET /api/remote`), the commands download toodo.dev's bootstrap (`https://toodo.dev/runner-enroll.sh` or
  `.ps1`) with the server's relay host id in `DORI_HOST`, so a computer on any network joins: the bootstrap gets bun
  (the pinned build on Windows), runs toodo.dev's relay client (`runner-relay.js`, built from
  `host/src/relay/enroll-proxy.ts` when the site deploys), which opens an end-to-end encrypted session to that host id
  and serves only the `/runner-enroll/` routes below on loopback through it, and runs this server's own bootstrap
  against that. Without a relay uplink the commands download from the page's own address, or, opened on the server's
  loopback, from the first of these addresses; with neither the dialog asks for remote access to be turned on. The
  dialog closes by itself once the computer its command names connects (a machine already connected when the command
  was made does not count). The
  runner applies a saved key itself, without a restart. `GET /api/machines/jobs` streams `job` events, each a job's
  latest state with the last 32 KB of its output (credentials masked) and, for a sign-in,
  `signIn`: the provider's sign-in page and the question it waits on (`options` for a choice,
  `secret` for an API key); a new stream first gets the updates kept in memory. A sign-in
  signs the account in inside omo, which has no sign-in command for it: the Worker drives
  `omo --mode rpc` as omo's own clients do. An OAuth sign-in runs `login_start`, with an
  `account` as its `slotId` (Claude's is named in answer to omo's account question instead):
  Claude takes its copy-code login (with no `account`, its first one signed in again, or a first one;
  with `add`, a new one under the first free `account-N` name) and ChatGPT its
  legacy browser login with its paste field (its device-code login loses the user code over
  RPC, and Continue with ChatGPT needs an OmO-registered device); any other choice omo asks,
  such as Kimi's region, goes to the owner. The owner opens the page on any device and pastes
  back what it gives (a code, or the localhost address it ends on) or approves the sign-in
  there for a provider omo finishes by itself. GitHub Copilot and Radius are listed as
  `blocked` (`device-code-hidden`, `browser-only`) and not started: omo passes on their
  device-code page without the code, and Radius's browser login returns only to that
  machine. An API key is asked for in a hidden field and goes to `verify_api_key`, then
  `login_api_key` (a key over a provider's OAuth sign-in replaces it; omo backs it up). omo only adds
  keys, so `add` stores one more, and replacing an `account`'s key stores the new one, then removes the old one.
  An `add` is refused where `canAdd` is not true; on a runner that cannot add one, the error asks to update it. A removal
  runs `account_remove`; an account the environment sets is refused both. A lane working with a
  removed account goes on with another account of the provider from its next request, and fails
  there when none is left. Every
  answer goes to omo and is neither kept nor logged. OmO's own account (`omo login`) is not needed for lanes and is
  not offered here. The server runs none of these commands: the host hands each request to the
  supervisor Worker, which runs it and sends each job's state back. An install or sign-in on
  a runner's machine runs there: the Worker asks that runner over its link (`tool.job`, and
  `tool.answer` for a sign-in's answer) and reads the job's state and log from it while it
  runs. A refused request is
  `400` with its `error`, a body that is no request `400`, and `503` when no supervisor runs
  beside the server or it does not answer within 60 seconds. A read-only device may read
  but not change anything.
- `GET /runner-enroll/install.sh`, `GET /runner-enroll/install.ps1`,
  `GET /runner-enroll/script?label=&shell=posix|windows&address=`,
  `POST /runner-enroll/exchange?label=&relay=` and `GET /runner-enroll/status?label=`: what a computer enrolled by a pasted command
  downloads and sends. These are outside the `/api` gate, since that computer has no token:
  the two bootstrap scripts hold no secret, and the installer and the enrollment exchange
  need the download token in `X-Dori-Enroll` (hex sha256 of a tag, the label and the
  one-time code), which the supervisor matches against its live codes. A missing token is
  `401`, one that matches no live code `403`. The bootstrap finds the computer's private
  address (`DORI_ADDRESS` when set; else the address it reaches the server from when the server
  is on a private network too, else its Tailscale address, else its first private one) and
  sends it with the installer download; for a code made without an address the first one sent
  becomes the runner's endpoint, and a public one is refused (`400`). The bootstrap checks that the installer pins
  the supervisor key fingerprint from the command, runs it, posts its enrollment request to
  `exchange` (which uses up the code and records the runner's private endpoint), and runs
  the installer again with the supervisor's reply. It says Done only once `status` reports that the
  supervisor admitted the runner's hello (`{connected, endpoint}`, asked for up to 3 minutes), and
  stops when the address answers with a web page (the app through toodo.dev), which is not this server.
  While this server is signed in to toodo.dev, `POST /api/machines` `enroll-code` also asks toodo.dev
  for a link code (`POST /api/v1/relay/link-code` with the machine token) and hands it to the supervisor,
  never to the browser: the installer's first pass prints the relay host id the runner will uplink under,
  the bootstrap sends it as `relay` with the exchange, the supervisor records it after the private
  endpoint (`[host:port, relay:<hostId>]`), and the second pass links the runner with the code. The
  supervisor then dials the private address first and the relay when that does not answer. A link code
  toodo.dev refused or could not give leaves the command working on the private address only, and the
  page says why. The server runs nothing here either: the
  host hands each request to the supervisor Worker.
- `GET /api/backups/export`: a consistent snapshot of the database, as an
  `application/vnd.sqlite3` attachment named `toodo-backup-<date>.sqlite3`.
- `GET /api/backups/{name}`: the backup named `name` from the backup directory, by the
  file name `list_backups` reports; `404` for any other name.
- `POST /api/backups/restore`: replaces all data with the Toodo database sent as the
  request body (`application/octet-stream`, at most 256 MB, else `413`). The current data
  is saved as a pre-restore backup first, which is the JSON result, like `restore_backup`.
  A file that is not a Toodo database, or whose live tasks have dependencies that loop,
  is `422` and changes nothing. An upload that stops arriving for 30 seconds is `408`
  and changes nothing.
- `POST /api/chat/attachments?name=<file name>`: uploads a file for a person's chat
  message, the request body with its `Content-Type`, at most 25 MB (else `413`); `201` with
  the attachment. `GET /api/chat/attachments/{id}` sends the file back: PNG, JPEG, GIF, and
  WebP images inline, other files as downloads, all with `nosniff` and a sandboxing
  `Content-Security-Policy`. The agent's side is `/mcp/attachments` with the MCP token
  (see [Chat](#chat)).
- `GET /api/devices`: every device as `{ id, label, createdAt, lastSeenAt, revokedAt,
  current }` (Unix seconds; `current` marks the device whose token the request bears),
  active ones first.
- `POST /api/sign-in`, `POST /api/sign-in/approve/{code}`, and `POST /api/sign-in/wait`:
  sign-in by command (see [Devices](#devices)).
- `GET /api/sign-in/password` and `POST /api/sign-in/password`: whether a server password
  is set, and sign-in with it (see [Devices](#devices)).
- `GET /api/sign-in/account` (and `HEAD`) needs no token and answers `{ "host": string |
  null }`: this server's relay host id while it is linked to toodo.dev and online, else
  `null`. A browser that opened the server directly uses it to offer "Sign in with your
  toodo.dev account", which goes through toodo.dev and lands on app.toodo.dev.
- `GET /api/setup`, `POST /api/setup/password`, and `POST /api/setup/link`: first-run
  setup of a fresh server (see [Devices](#devices)).
- `POST /api/devices/{id}/revoke`: revokes the device for good and returns it; `404` for
  an unknown id. Revoking it again keeps the first revocation time.
- `GET /api/push`, `PUT /api/push/settings`, and `POST /api/push/test`: the notification
  state, settings, and test notification of the device (see [Notifications](#notifications)).
  `GET /api/push` also tells whether the caller is a device (`device`); the shared token
  gets `403` from the routes that change a subscription.
- `POST /api/push/settled`: of the notification tags sent in `{ "tags": [...] }`, those whose decision is over (see
  [Notifications](#notifications)). Any signed-in caller may ask.

Reports are downloaded in the browser, and backups go over the endpoints above and the
`restore_backup { name }` command.

Except for starting and collecting a sign-in, first-run setup, and signing in with the
server password or a toodo.dev grant, API routes require `Authorization: Bearer <token>`
with the shared web token or an active device token. Approving a sign-in requires the shared
token. Local `/mcp` requires the MCP token. The
generated bindings in `src/lib/bindings.ts` call the API through `src/web/core.ts` and
`src/web/event.ts`; a test checks that the server routes every command they invoke.
