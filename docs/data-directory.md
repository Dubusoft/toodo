# The Toodo root data directory

The Toodo root is the one directory that holds Dori's config and state, the runner, the
lead's working directory, the clones and worktrees, and the server's data. It's
`~/.toodo` by default; `server/src/home/root.ts` (`resolveToodoHome`) resolves it from
`TOODO_HOME`, then `DORI_HOME`, then `~/.toodo` when it holds the `.layout` marker, then a
legacy `~/.dori`. A root without the marker keeps the old names (`lead/`, `worktrees/`)
and has no `repos/` or `data/`.

This page maps each top-level entry: what writes it, its class (written by code, left by
people or agents, or an archive), what removes it, and whether it holds secrets. Paths
are relative to the root. Code paths under `dori/` are shortened: `scripts/` means
`dori/skills/dori-mode/scripts/`.

## Entries

| Entry | Written by | Class | Retention | Secrets |
| --- | --- | --- | --- | --- |
| `.layout` | Layout marker, `server/src/home/root.ts` (`LAYOUT_MARKER`); created by the home migration `scripts/src/runner/migrate-home.ts` | code | Never removed automatically | No |
| `bin/` | Installer, `host/src/install.ts` and `host/src/dori-install.ts` (the `dori` and `toodo` links) | code | Replaced on install or update; removed by `host/src/machine-uninstall.ts` | No |
| `config.json` | Dori setup, `scripts/src/setup.ts` (`saveConfig`), read by `scripts/src/config.ts` (`loadConfig`) | code | Never removed automatically | No (secrets live in `secrets/`) |
| `config.json.<UTC stamp>.bak` | `scripts/src/setup.ts` (`configBackupPath`) on each config save | code | Newest 3 kept (`CONFIG_BACKUP_KEEP`); older ones deleted by `pruneConfigBackups` | No |
| `config.json.bak-*` and other copies | Left by a person or agent | people | Never removed automatically; `unmanagedConfigBackups` lists them | Possibly |
| `data/` | The server's data directory (`TOODO_DATA_DIR`, else this one, in `server/src/home/root.ts`): the SQLite database, push keys, attachments | code | Never removed automatically; the server prunes its own rows | Yes (push and gateway keys) |
| `backup/` | Home migration snapshots, `host/src/migrate-home.ts` (`backup/pre-migrate-<ts>`) and `scripts/src/runner/migrate-artifacts.ts` (`backup/pre-runner-migrate-<ts>`) | archive | Never removed automatically | Yes (copies of `env` and `secrets`) |
| `migrate-journal.json` | `scripts/src/runner/migrate-journal.ts` and `host/src/migrate-home.ts` | code | Kept after a migration completes or rolls back | No |
| `state/` | Dori's `stateDir` (`root.state`, `scripts/src/config.ts`): lane registry, briefs, schedules, `data-usage.json` | code | Lane entries go with the closed-lane cleanup; never removed as a whole | Yes (tokens in lane state) |
| `runner/` | The runner, `scripts/src/runner/fs-safety.ts` (`RUNNER_PATHS`: `runner.json`, `state.sqlite`, `outbox.sqlite`, `bodies`, `briefs`, `keys`, `sock`, `logs`, `bin`, `bun`, `lanes`, `relay`) and `runner-config.json` (`scripts/src/runner/migrate-config.ts`) | code | Empty dirs under `runner/evidence/` go after 1 day in the daily sweep (`scripts/src/runner/cleanup.ts`); the rest is never removed automatically | Yes (`keys/`, `relay/`, lane tokens in `briefs/`; hidden from lanes with the sockets, state and outbox, `RUNNER_DENY` in `scripts/src/lane-sandbox-install.ts`) |
| `env` | Host environment written at install, `host/src/dori-install.ts`; hidden from lanes (`ROOT_DENY` in `scripts/src/lane-sandbox-install.ts`) | code | Removed by `host/src/machine-uninstall.ts` | Yes |
| `secrets/` | `scripts/src/secret-store.ts` (`secretsDir`), `dori secret` | code | Never removed; the daily sweep skips it | Yes |
| `gateway-locks/` | Gateway lock files; readable by lanes | code | Never removed automatically | No |
| `heavy/` | Heavy-command slots for scheduled jobs, `scripts/src/schedule.ts` (heavy slots) | code | Slots are released when the job ends | No |
| `lane-attachments/` | Attachment pins per lane, `scripts/src/lane-files.ts` (`attachmentPinPath`) | code | Never removed automatically | No |
| `lane-sandbox-hide/` | Lane sandbox install, `scripts/src/lane-sandbox-install.ts`; moved by `scripts/src/runner/migrate-artifacts.ts` | code | Rewritten on each sandbox install | No |
| `memory/` | Left by the lead and agents (the home migration copies omo memory, `host/src/migrate-home.ts`) | people | Never removed automatically | Possibly |
| `ops/` | Left by a person or agent; `scripts/src/doctor.ts` lists it as a known entry | people | Never removed automatically | Possibly |
| `research/` | Lane reports, `scripts/src/lane-files.ts` (`dirname(stateDir)/research`, `research/<key>/report.md`) | archive | Never removed automatically | No |
| `repos/` | Repository clones (`root.repos`); moved in by `scripts/src/runner/migrate-home.ts` | code | Never removed automatically | No |
| `worktree/` | Lane worktrees `worktree/<repo>-<key>` (`root.worktree`, `worktreeRoot` in `scripts/src/config.ts`) | code | Removed by the closed-lane cleanup (`scripts/src/closed-cleanup.ts`, then `git worktree prune`); the daily sweep removes only `node_modules` and build output of closed lanes (3 to 14 days) and never a checkout | No |
| `src/` | Left by a person or agent; `scripts/src/doctor.ts` lists it as a known entry | people | Never removed automatically | No |
| `dori/` | The lead's working directory (`root.lead`) | see below | see below | see below |

### Inside `dori/`

`dori/` is the lead agent's cwd. Little in it is written by Dori's code; most of it is
what the lead and its lanes left there.

| Entry | Written by | Class | Retention | Secrets |
| --- | --- | --- | --- | --- |
| `dori/state/` | Left by the lead (notes and scratch state; Dori's own state is the root's `state/`) | people | Never removed automatically | Possibly |
| `dori/briefs/`, `dori/briefs-src/` | Left by the lead (lane briefs and their sources) | people | Never removed automatically | No |
| `dori/archive/` | Left by the lead; `scripts/src/data-usage.ts` measures it apart | archive | Never removed automatically | Possibly |
| `dori/research/` | Left by the lead and lanes; measured apart by `scripts/src/data-usage.ts` | archive | Never removed automatically | No |
| `dori/evidence/`, `dori/plans/`, `dori/notes/`, `dori/docs/` | Left by the lead and agents | people | Never removed automatically | No |
| `dori/private/` | Left by the owner or lead | people | Never removed automatically | Possibly |
| `dori/blog-writer/`, `dori/bench/` | Left by agents (tools and benchmark runs) | people | Never removed automatically | No |

## Checking and reclaiming space

`dori doctor` (`scripts/src/doctor.ts`, `scripts/src/data-usage.ts`) checks the root
without changing it. It lists git worktrees and prints fixes, but never runs them:

- **worktree records**: each `prunable` record of a repository under `repos/` is judged.
  A checkout that was moved without repair (its `.git` file still names the record) gets
  `git -C <repo> worktree repair <new path>`; pruning it would orphan the checkout. A
  record whose checkout is really gone gets `git -C <repo> worktree prune`.
- **unregistered worktrees**: directories under `worktree/` that look like worktrees but
  have no record, or whose record points elsewhere. Standalone clones and directories
  without git are only counted.
- **data usage**: `du -sk` per top-level entry, with `dori/` measured as its children so
  `archive` and `research` show apart. It runs 4 at a time within a 60 second budget; an
  entry that runs out of time shows as unknown. The result is saved to
  `state/data-usage.json`, with the count of config backups.
- **config backups**: copies beside `config.json` named outside the rotated
  `config.json.<UTC stamp>.bak` scheme, which `dori setup` never removes and which may
  hold `secretCommands`, are listed for the owner to clear.

`dori status` (`scripts/src/status.ts`) never runs `du`. It reads the saved snapshot and
shows one line with the root's total, its largest entries, and when it was measured, or a
hint to run `dori doctor` when there's no snapshot.

Bulk deletion of `dori/archive/`, `dori/research/`, `research/`, and `backup/` is the
owner's decision. No sweep removes them, and an agent shouldn't either without being
asked.
