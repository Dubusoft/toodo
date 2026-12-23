# Owner Host: One Service

This page describes a host that runs Toodo from a checkout of this repository, the setup for
contributors and lanes. To install Toodo as a user, run the toodo.dev install script instead
(see [server.md](server.md)).

On the owner's host, Toodo and Dori run as one systemd user service, `toodo.service`, from
one checkout of this repository: `~/.toodo/src` on the `dev` branch, the checkout `dori`
itself runs from.

The core is the TypeScript server (see [server.md](server.md)). It migrates the database
forward from the schema the Rust server last migrated it to (version 56), and creates one
in a new data directory.

## What Runs

`toodo.service` runs `bun host/src/main.ts` in the checkout:

- The main thread serves the core on `TOODO_LISTEN` (default `127.0.0.1:47616`): the web
  app from the checkout's `dist-web`, `/api`, and events. `GET /api/host` answers with the
  supervisor's state without a token only to a direct loopback caller; a remote or
  reverse-proxied request (one carrying `X-Forwarded-For`, `Forwarded`, or
  `CF-Connecting-IP`) needs the web token. While remote access is on, the requests the relay uplink forwards reach
  the core on a second loopback port, where none counts as local; there the core answers
  `GET /api/host` with the same state behind the web token, like the rest of `/api`.
- A Worker runs the Dori supervisor. The host restarts it when it fails or stops sending
  its heartbeat, with a backoff and a breaker; the core keeps serving meanwhile.
- `systemctl --user reload toodo.service` (`SIGHUP`) replaces only the Worker with the code
  on disk. `TOODO_SUPERVISOR=off` in the unit runs the core alone (safe mode).
- Every minute the host pings healthchecks.io (see [Health Checks](#health-checks)).
- The checkout reports the version of its branch (Settings > General, `toodo --version`): on
  `main` the version in `package.json`; on any other branch the dev channel's next patch
  with the commit, e.g. `2.0.1-dev+2dc7be1`. npm publishes no such build, so the update
  check says the checkout updates with `toodo update` instead of comparing it with the GitHub releases.
- With remote access on (Settings > Account & devices, or `toodo remote connect` in a
  terminal on the host), the host keeps its uplink to
  `relay.toodo.dev`, and the app of its channel opens the web app built for the relay at it:
  `https://dev.toodo.dev/#host=<hostId>` on `dev`, `https://app.toodo.dev` on `main` (see [Remote Access through toodo.dev](server.md#remote-access-through-toododev) and
  [`relay.md`](relay.md)). The journal shows `REMOTE_ACCESS_CONNECTING`,
  `REMOTE_ACCESS_ONLINE` (with the app link), and `REMOTE_ACCESS_FAILED` lines. A
  start that toodo.dev or the network fails (an outage, a `5xx`) logs `REMOTE_ACCESS_RETRY`
  and is tried again, from 5 s up to every 5 minutes, until toodo.dev answers; once it is
  back on, the relay uplink dials again at once.
- While the machine is signed in to toodo.dev (remote access on or off) and the supervisor
  is not off, the host reads the account's GitHub event queue there every 30 seconds
  (`host/src/github-feed.ts`) and hands each page to the supervisor Worker as signals of
  which pull request, commit, or branch to read again; it acks a page once the Worker took
  it. The supervisor still reads GitHub itself before acting, so a lost event only delays a
  reaction. A machine that is not the account's server gets `403` and reads again after 30
  minutes; the journal shows one `HOST_GITHUB_EVENTS` line per change of state.
- The supervisor Worker sends `github-token` requests to the host for one repository and
  purpose. The host authenticates to toodo.dev with the machine token and returns only
  the short-lived GitHub App installation token and its metadata to the requesting Worker.
  It caches only `observe` tokens in memory until five minutes before expiry and clears
  them on sign-out or account change. Each write gets a fresh token.

The journal (`journalctl --user -u toodo.service`) shows `HOST_LISTENING`, the core's
`toodo-server ... listening on` line, `SUPERVISOR_ENV <n> entries from ~/.toodo/env`,
`HOST_SUPERVISOR_READY`, and `HOST_HEALTHCHECK` lines.

## Secrets

The unit has no `EnvironmentFile` and no secret in its environment. The supervisor Worker
reads `~/.toodo/env` (`GH_TOKEN` and the rest `dori setup` writes) into
its own `process.env` when it starts. That is a copy the main thread never sees, so the
thread that serves HTTP holds no Dori secret. Commands the supervisor starts get the values
because Dori spawns them with its environment.

Edit `~/.toodo/env` as before, then `systemctl --user reload toodo.service` so a new Worker
reads it. `toodo doctor` fails when the unit's environment holds a name from
`~/.toodo/env` or loads the file.

## Health Checks

The host reads two ping URLs from `~/.config/host-healthcheck.env` (mode 600;
`TOODO_HEALTHCHECK_FILE` moves it) and checks every minute:

| Variable | Healthy | Failing |
| --- | --- | --- |
| `HC_TOODO_URL` | the core answers on loopback with a status below 500 | no answer within 5 seconds, or a 5xx |
| `HC_DORI_URL` | `~/.toodo/state/gateway-status.json` was written at most `DORI_MAX_AGE_MS` (default 120000) ago | the file is missing or older |

A healthy check pings its URL, a failing one pings `<URL>/fail` with the reason as the
body. Each ping is tried four times with a 10 second timeout. The URLs never appear in the
log: a check logs `HOST_HEALTHCHECK <name> ok` or `HOST_HEALTHCHECK <name> failing:
<reason>` when its state changes, and `HOST_HEALTHCHECK_SEND_FAILED <name>: <status or
error>` when a ping cannot be sent. Without the file the host logs `HOST_HEALTHCHECK_OFF`.

The pings belong to the owner's own server, so the host pings only when its data directory
is a default one: the directory the Toodo root holds without `TOODO_DATA_DIR`, or the one
`toodo init` recorded in `~/.config/toodo/data-dir`. Paths are compared with symlinks
resolved, so a unit that sets `TOODO_DATA_DIR` to the default path still pings. Any other
data directory logs `HOST_HEALTHCHECK_OFF (non-default data dir <dir>; TOODO_HEALTHCHECK=on
turns it on)` and reads no ping file. `TOODO_HEALTHCHECK=on` or `off` overrides this;
anything else is refused at startup.

To start a temporary server (QA, experiments), give it its own data directory; the health
check stays off on its own:

```sh
TOODO_DATA_DIR=/tmp/toodo-qa TOODO_LISTEN=127.0.0.1:0 TOODO_SUPERVISOR=off TOODO_RELAY=off TOODO_DIRECT=off bun host/src/main.ts
```

Such a server runs no supervisor, so its Dori screens show Dori off and supervisor-backed
requests answer "the Dori supervisor does not run in this server"; label any screenshot
from it as a scratch-server screen.

When `toodo.service` stops, nothing pings, and healthchecks.io alerts the owner after the
checks' grace time, without the Toodo chat.

## Toodo Chat

Dori talks to the owner only on the Toodo chat: owner messages, decisions and requests,
lane reports, and the supervisor's own notices all go there. `dori doctor` fails
`toodo chat` when the chat cannot be reached, since the owner then has no other way to
reach Dori. The supervisor writes `gateway-status.json` (`{pid, at}`) on every loop, which
the `HC_DORI_URL` check reads.

The Discord server and bot this host once used are left in place; Dori no longer reads
them. `dori update` runs `dori setup --migrate`, which drops the old Discord keys from
`~/.toodo/config.json`, and a `DORI_DISCORD_TOKEN` line left in `~/.toodo/env` is unused.

## The `toodo` Command

`bun link` in the checkout's root puts `toodo` on `PATH` (in `~/.bun/bin`), next to `dori`.
`toodo` is the one command a person runs on this host. `dori` is the internal command of
the Dori lead, its lanes, and runners; it keeps every command it has, so nothing that
calls it changes. Where a person needs something `dori` already does, `toodo` runs `dori`'s
CLI from the same checkout (`dori/skills/dori-mode/scripts/src/cli.ts`) instead of a copy,
so the two never drift:

- `toodo update [--dev | --main] [--force]`: `dori update`, which updates the checkout and
  the host as [Updates](#updates) describes. Without `--dev` or `--main` it stays on the
  checkout's channel: `dev` unless the checkout is on `main`. This host's checkout is on
  `dev`, so a plain `toodo update` is `dori update --dev`, the same update the supervisor
  runs after a merge; plain `dori update` would switch the checkout to `main`.
- `toodo status [--json | --page N]`: `dori status`, Dori's one-screen state (services,
  lead, lanes, waits, repos, gateway).
- `toodo quota [--json]`: `dori quota`, the Claude usage of every account.
- `toodo logs [--follow] [--lines N]`: the journal of `toodo.service`
  (`journalctl --user -u toodo.service`, the last 100 lines unless `--lines` says).
- `toodo restart`: `systemctl --user restart toodo.service`, the core and the supervisor.
  `systemctl --user reload toodo.service` replaces only the supervisor Worker.
- `toodo review [--period ...] [--format markdown|csv]`: the review of a period, with the
  options of the Rust command, read from the database directly.
- `toodo doctor`: `toodo.service` is active and runs this checkout with no secret in its
  environment, the supervisor runs, the server's version matches the checkout, the database opens
  at the baseline schema and passes `quick_check`, the tokens exist, and both ping URLs are
  set; then it runs `dori doctor`. Exits 1 on a FAIL in either.
- `toodo service install`: writes `~/.config/systemd/user/toodo.service` for this checkout
  and runs `systemctl --user daemon-reload`. It sets `TOODO_WEB_DIR` to the checkout's
  `dist-web` and `PATH` to the one it runs with, and nothing else. It enables and starts
  nothing; `systemctl --user enable --now toodo.service` starts it.

The data directory is `--data-dir`, else `TOODO_DATA_DIR`, else the one `toodo.service`
sets, else the one `toodo init` recorded in `~/.config/toodo/data-dir`.
[`data-directory.md`](data-directory.md) maps every entry of the Toodo root, what writes
it, and what removes it.

`dori doctor` and `dori status` check `toodo.service` in place of `dori-supervisor.service`
while it is active, and `dori doctor` fails when `dori-supervisor.service` still runs or is
enabled beside it.

## Updates

`toodo update` (`dori update --dev` on this host, and the supervisor's automatic update
after a merge, which runs it outside the service) fast-forwards `~/.toodo/src` and, while
`toodo.service` is active:

1. runs `npm ci` when `package.json` or `package-lock.json` changed;
2. builds the web app (`npx vite build` into `dist-web`) when `src/`, `public/`,
   `index.html`, `vite.config.ts`, or the manifests changed;
3. restarts `toodo.service` when `server/`, `host/`, or the manifests changed, or with
   `--force`;
4. otherwise reloads it when `dori/` changed, which replaces only the
   supervisor Worker, and leaves it running after a web-only change.

A failed `npm ci` or web build stops the update before the restart, with the checkout
already moved; fix the cause and run `toodo update` again.

### Moving a Checkout Host to a Release

To move a checkout host onto a release install:

1. Stop and remove the checkout's `toodo.service`
   (`systemctl --user disable --now toodo.service`, then delete the unit file). `toodo init`
   refuses to touch a unit it didn't write.
2. Run the install script: `curl -fsSL https://toodo.dev/install.sh | bash`.
3. Keep `~/.toodo/src` in place. It's your rollback until the release install has proven
   itself.
4. Remove any global npm copy with `npm rm -g @dubusoft/toodo`, so the `toodo` on your PATH
   is the release one.

## The Baseline Schema

The core migrates a database from `BASELINE_SCHEMA_VERSION` (56, the last schema of the
Rust server; see `AGENTS.md`) and refuses an older one. A host still on an older Rust
release has an older schema, and the core refuses to start on it. Check the live database:

```sh
sqlite3 ~/.local/share/toodo-server/toodo.sqlite3 'PRAGMA user_version'
```

Below 56, bring it there with a Rust server at the frozen schema before anything else.
Stable releases up to v1.11.0 predate the freeze; every dev pre-release built after it
(`vX.Y.Z-dev.N` on the releases page, such as the newest) carries schema 56 and a Linux
build, so no Rust toolchain is needed:

1. Take a backup (Settings, Backups in the web app). The migration is the first change
   the old server cannot undo.
2. Install that build in place of the old one; the service restarts on it and migrates
   the database when it opens it:
   ```sh
   curl -fsSL https://raw.githubusercontent.com/Dubusoft/toodo/v1.11.1-dev.215/scripts/install-server.sh \
     | bash -s -- --release v1.11.1-dev.215
   ```
   A drop-in that sets `ExecStart=` (such as `toodo-server.service.d/npm.conf`, which runs
   the server from the npm package) keeps the service on the old binary: move it out of
   `toodo-server.service.d/` and run `systemctl --user daemon-reload` first.
3. `PRAGMA user_version` prints `56`, and the web app works as before.
