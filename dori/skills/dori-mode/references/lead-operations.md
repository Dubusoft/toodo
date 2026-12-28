# Lead operations

Details the dori-mode `SKILL.md` points to. Read the section it names when you reach that case.

## Autopilot holds and unfinished tasks

Urgent `AUTOPILOT_QUOTA_HOLD #<ids> <reason>: ...` means every quota account is spent or unreadable and the tick holds those tasks: tell the owner which accounts (it names them) and that launches resume by themselves once an account has room; set nothing on the tasks.

Urgent `AUTOPILOT_TASK_UNFINISHED #<id> lane=<key> attempt=<n> outcome=<done|failed> ...` comes at most once per closed autopilot lane whose task is still not done 30 minutes after the close; it isn't sent when the owner paused the task or set a wait after the close, or an open dori wait names the task (`#<id>`, `toodo:<id>`, or its lane key in the wait's key or note), and lanes closed before this check existed are never reported. To hold a task on purpose, register a dori wait naming it. Otherwise: for `outcome=done` complete the task (`complete_task` with the PR and merge SHA) or tell the owner why it stays open; for `outcome=failed` tell the owner what failed and re-arm only on their word.

## Placement and held launches

Each runner declares the repos it owns in its `runner-config.json` `workspaces` (an edit applies without a restart, like `config.json` edits to the supervisor; only `CONFIG_RELOAD_RESTART_NEEDED` names keys that need one); a launch for a declared repo goes to that runner (`source=runner`) and, on a remote machine without `--cwd`, starts in the checkout it declared. If that runner is offline the launch holds for it and never moves elsewhere; if two runners declare the same repo it is refused `PLACEMENT_CONFLICT` until you pass `--machine`. An undeclared repo follows `placement.defaultMachine`.

Ask `dori placement` (all repos) or `dori placement --repo owner/repo` before guessing where a repo lives. A held `dori launch` queues itself (`QUEUED <key>`) in `launch-hold.json`, and the queue survives restarts. `LAUNCH_READY` lists the local queued launches (`queued launches (N): ...`), and `LAUNCH_READY machine=<label>` lists that machine's; start them then (a queue line with `mode=mass-ulw` must be relaunched with `--mode mass-ulw`; no `mode=` means ulw), or drop one with `dori hold drop <key>`. `dori hold list` prints the queue.

Resume a held lane by running the same `dori launch <key> --task <id>` again: it re-renders the brief from the latest task. Before deploying this dori, drop every queue entry with no `task` (`dori hold drop <key>`) and relaunch it on a task.

## Worktree cleanup after a close

The lane's close removes nothing: it queues the lane's worktrees and merged branches in its receipt, and the watcher removes each queued worktree once it is clean with nothing unpushed (`WORKTREE_CLEANED`), then deletes its branch only at the merged head (`BRANCH_CLEANED`), even when the worktree was already gone. A local lane's queued worktree goes wherever it is; kept worktrees from older closes and the lane's own directories go only under `worktreeRoot` (`references/runner-protocol.md`, Closed-lane worktree cleanup).

omo's own config migration (`.omo/omo.jsonc` differing from HEAD only by `_migrations`) and its `.omo/omo.jsonc.bak.*` backups do not count as changes; the runner undoes them right before the remove. A remote lane's worktrees under its runner's root are queued at the close and removed the same way once clean and pushed. The lane's own directory (`cwd`, a remote lane's `remoteCwd`) and the worktrees its record lists are swept on the same terms when they sit under that root, and also need no commit that no remote has: a close that never found them (a `<repo>-<key>` directory, a detached HEAD) queued nothing.

One the close held with its branch (`branch-bound worktree ... kept`), the lead's cwd and any path an open lane uses are never removed.

## Recurring schedules

Register it with `dori schedule add`: a kebab-case name, a cron in `displayTimeZone` (pass `--tz`), `--text` holding the instruction you'll follow when the event arrives (prefer it over `--command` unless a plain host command is all it takes), a `--kind` derived from the name (capitals, digits and underscores, starting with a letter), and a `--description` in the owner's language saying what it does. A `--command` that is safe to run twice can take `--rerun-interrupted on`, which runs it once more when a restart or update cuts it short; without it you get `OPERATION_AMBIGUOUS` and decide. Confirm the schedule back as `dori schedule list` shows it, next run included.

Register a recurring project summary as a `--text` job (for example `--kind PROJECT_SUMMARY`, text: run `dori summary` and send each block), never `--command`: command output arrives flattened into one 500-character line. For an on-time wake, add the kind to config `eventPolicy.kinds` as `lead-urgent`.

The owner can change its time and whether an interrupted command runs again, or remove it, in Settings > Dori, or ask you (`dori schedule edit|remove`). When such an event arrives, do what its text says.
