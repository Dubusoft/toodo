# Troubleshooting

The problems new setups run into most, by what you see. Every error Toodo shows names the
next step that works; this page adds the background. Paths assume the default data
directory, `~/.local/share/toodo-server`; `toodo status` prints the one in use.

## The Server

### The web app does not load

Check whether the server runs:

```sh
toodo status          # exits 0 when it runs, 3 when it is stopped
toodo doctor          # versions, health, and data files, with the fix of each problem
toodo start
```

Read the server log with `journalctl --user -u toodo.service` for the systemd user service (`-f` keeps printing new
lines), or in `server.log` in the data directory for a server started by `toodo start`. `toodo restart` starts a
server that `toodo init` installed again; on a host that runs a checkout ([host.md](host.md)) use
`systemctl --user restart toodo.service`. `toodo start` and `toodo init` stop with
`127.0.0.1:47616 is already in use by another program; pick another port with: toodo init --port <port>`
when another program has the port; run the command it prints.

`toodo init` installs the server on every interface (`0.0.0.0:47616`), so
`http://127.0.0.1:47616` works on the server itself and `http://<its LAN address>:47616`
on other devices of the network; an install made with `--listen 127.0.0.1:<port>`, or from
before this default, answers on the server itself only (run `toodo init --listen
0.0.0.0:47616` to open it). To reach it over the internet from another device, see
[Remote Access through toodo.dev](server.md#remote-access-through-toododev).

### The server does not start: restore a backup by hand

When the database is damaged, the server stops at start and the web app and
`POST /api/backups/restore` cannot restore a backup. `toodo start` then ends with
`toodo-server exited (exit status: 1) before it accepted connections`, and the server log
shows the cause, e.g. `toodo-server: file is not a database`. An error that starts with
`cannot back up .../toodo.sqlite3 before migrating it` usually means that the backup directory
it names cannot be written or its disk is full: fix that and start again, since the database
was not changed. Restore a backup only when the error says the database is malformed.
Put a backup in its place by hand:

```sh
toodo stop
toodo status                  # must say stopped and exit 3 before you touch the files
cd ~/.local/share/toodo-server  # or the Data directory toodo status prints
damaged=damaged-$(date +%Y%m%d-%H%M%S)
mkdir "$damaged"
mv toodo.sqlite3* "$damaged"/  # the database with its -wal and -shm files
ls backups/                   # toodo-auto-*, toodo-pre-restore-*, toodo-pre-migration-*
cp backups/toodo-auto-20261123-080310.sqlite3 toodo.sqlite3
toodo start
toodo doctor                  # ends with "No problems found." and exits 0
```

Move the `-wal` and `-shm` files together with `toodo.sqlite3`: they hold changes of the
damaged file, which SQLite would otherwise apply to the backup. Pick the newest backup
from before the trouble; the time in its name is UTC, and anything changed after it is
lost. When *Settings > Backup & restore* names another directory, the backups are there (the
`directory` in `backup-settings.json`). A backup of an older version is migrated on
start, after a pre-migration backup of it. To go back to an older Toodo after an update,
install that version before `toodo start` and use the `toodo-pre-migration-v<version>-*` backup
from right before the update: an older version refuses a newer schema. The damaged files stay
in `damaged-<time>/`; delete them once the restored data looks right.

### The sign-in command does not sign the browser in

Run the command on the server's own machine, as the user the server runs as: it reads
`web-token` from the data directory there and talks to the server over loopback. Its answer
says what happened:

- `No such file` from `cat` or `Get-Content`: the data directory is not the default one.
  Put the path of `web-token` in the data directory (`toodo init` prints the directory)
  in place of the one in the command.
- `no sign-in waits for this code`: the code was used or is older than 5 minutes. Show a
  new command on the sign-in screen and run that.
- `Connection refused`: the server does not listen there; check `toodo status`.

After 20 wrong tokens within a minute, the server answers `429` to that address for the
rest of the minute, even with the right token; wait for it. A device token that expired
asks you to sign in again by command.

### `toodo init` refuses to start

`toodo init` stops before it changes anything when the service it would write is in the
way: a `toodo.service` it did not write (a checkout's; run Toodo from that checkout
instead), a 1.x `toodo-server.service` or `toodo-server` launchd agent (move it over as
[the 2.0.0 release notes](releases/v2.0.0.md#upgrading-from-1x) describe), or a server that
already answers on the address (stop it, or pass `--port`). When the server it started does
not answer within 30 s, it exits `1` and names the log: `journalctl --user -u toodo.service`
on Linux, `server.log` in the data directory on macOS or without a service.

## Tasks

### A task stays in review

Toodo no longer watches pull requests, so a merge doesn't complete a task. A task stays
`in_review` until the agent or person doing the work calls `complete_task` (or
`conclude_task`), or someone completes it in the web app. Check that its manual criteria
are checked and its `url` criteria answer with a 2xx first; `complete_task` refuses
otherwise and names what is missing.

## Agents and MCP

### The agent gets 401 from Toodo's MCP server

The token `toodo init` gave the agent was replaced, or the agent reaches another Toodo
server. The `401` body names the server's instance. Run `toodo stop` and `toodo start`:
they register the endpoint and the current token again with Claude Code and Codex where
`toodo init` registered them. For other clients, copy the configuration from Settings >
External AI connections again.

### The agent cannot reach Toodo from another machine

The endpoint for coding agents is local to the server. From another machine, use SSH port forwarding
(`ssh -L 47616:127.0.0.1:47616 <server>`), then use `http://127.0.0.1:47616/mcp` with the
MCP token. See [Agents](server.md#agents). For OAuth clients, see
[Chat Apps over OAuth](server.md#chat-apps-over-oauth).
