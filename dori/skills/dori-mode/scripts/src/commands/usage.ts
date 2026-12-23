/** The lead's `dori` usage: printed for an unknown command, and sliced per command for `dori <command> --help`. */
export const USAGE = `dori <command> [options]

  doctor                                                         read-only health check: OK/WARN/FAIL with the exact fix; exit 1 on any FAIL
  status [--json | --page N]                                     one-screen summary: services, lead, lanes, waits, repos, supervisor heartbeat; --page N lists more lanes, --json every lane with its latest report
  setup  [--yes] [--advanced] [--autostart] [--set KEY=VALUE ...] [--unset KEY ...] [--migrate]
                                       interactive install: issue auto-start and autostart; --set/--unset set or delete config.json
                                       keys as given without asking; keys config.json no longer reads are warned about once, then removed (backup config.json.<time>.bak, newest 3 kept);
                                       --migrate only removes those and asks keys never shown before (dori setup --help)
  quota [--json]                                                 Claude 5h/7d usage of every account with reset times
  launch <key> --task ID [--title T] [--done "merged o/r#N; closed o/r#M"] [--thread REF] [--model M] [--cwd DIR]
                --task ID   required: the Toodo task the lane works on; its brief is rendered from the task (title, description, criteria,
                                       dependencies, workspace guidelines, contract refs) and written to briefs/<key>.md once the key is reserved;
                                       without it LAUNCH_TASK_REQUIRED (an autopilot lane gets its reservation's task); a done task is
                                       LAUNCH_TASK_CLOSED, a missing one LAUNCH_TASK_NOT_FOUND, an unreachable Toodo LAUNCH_TASK_UNREADABLE, bad refs
                                       LAUNCH_TASK_REF_INVALID, a lead file the task names that does not exist LAUNCH_FILE_MISSING; a Done repo or --worktree
                                       other than the task workspace's repository is LAUNCH_TASK_REPO_MISMATCH (not bypassed by --allow-repo-mismatch)
                [--title T] [--done D]   override the task's title and the Done derived from its refs (done:, else pr <repo> <branch>[; closed <issue:>], else its report file)
                [--mode ulw|mass-ulw]   override the mode (mode: ref, else judged from the task): ulw for clear, contained work; mass-ulw for wide or vague work
                --brief, --workspace   removed: LAUNCH_BRIEF_REMOVED / LAUNCH_WORKSPACE_REMOVED (exit 1); write the work into a Toodo task instead
                [--share-thread] [--allow-repo-mismatch]   refused when another open lane has the thread or the git checkout, or cwd's repo is not in Done
                [--force]   start a task that waits until a future time (LAUNCH_TASK_WAITING) or is marked autopilot while autopilot.executor is on (LAUNCH_TASK_AUTOPILOT)
                [--grant NAME]   repeatable: a named path grant from the lane's runner's runner-config.json grants table (write/read paths the sandbox opens
                                       for this lane only; the hide list still wins); an unknown name, an unsandboxed lane or an older runner refuses the launch
                [--sandbox]   every lane runs in the sandbox (--sandbox is accepted and changes nothing): a local one in laneSandbox.command after a --check preflight, a --machine one under its runner's sandboxed profile; a missing or broken sandbox refuses the launch (SANDBOX_MISSING / SANDBOX_BROKEN / SANDBOX_UNAVAILABLE) and posts a sandbox notice (the lane's Toodo task thread, else its thread through hooks.threadReply, else the Toodo chat's default room); only Windows runners (no lane sandbox exists there) and machines opted in with runners.<label>.allowUnsandboxed run unsandboxed, with SANDBOX_SKIPPED and a sandbox notice each time
                HOLD (exit 4) on host limits queues the launch in launch-hold.json until it launches or is dropped
                [--machine LABEL]   target a saved machine
                [--worktree REPO [--base REMOTE/BRANCH]]   instead of --cwd: create <worktree root>/<repo name>-<key> on the placed machine, detached at the
                                       fetched base (default origin/dev, or the repo's default branch when it has no dev), from the checkout of REPO (owner/repo or name) its runner declares or detects;
                                       an existing path refuses the launch (LAUNCH_WORKTREE_EXISTS); removed again when the launch registers no lane
  adopt  <key> --pane ID --task ID [--title T] [--done "..."] [--thread REF] [--cwd DIR] [--machine LABEL] [--share-thread] [--allow-repo-mismatch]   with --machine, --cwd is the remote directory;
                                       records the task and starts it; --task is required (LAUNCH_TASK_REQUIRED), --brief removed (LAUNCH_BRIEF_REMOVED)
  hold list | hold drop <key>          the launches waiting after a HOLD (JSON), or drop one
  autopilot candidates [--tasks 12,13] [--json]
                                       lead-only, read-only: judge every planned toodo task marked for autopilot, plus --tasks
                                       (LAUNCH/HOLD/REFUSE with reasons, LAUNCH capped by the host's free slots); the supervisor
                                       runs the same every autopilot.tickSec (autopilot is always on; pause is the only stop)
  autopilot launch <taskId> [--launched <laneKey> | --failed | --ambiguous] [--note TEXT]
                                       lead-only, under a lock: re-judge the task and on LAUNCH reserve attempt <n> as lane
                                       ap-<taskId>-<n> (planned ledger row; exit 1 with the verdict otherwise); a settle flag closes
                                       the reservation as launched, failed or ambiguous (never retried by itself); a reserve
                                       refuses while autopilot is paused
  autopilot rearm <taskId> [--note TEXT]
                                       lead-only, on the owner's word: the task's attempts so far stop refusing it already-attempted,
                                       so it launches as attempt n+1 once it judges LAUNCH again (a pause and then a wait that
                                       ended do this without it); refused while an attempt runs;
                                       then judges the task: AUTOPILOT_REARM_CANDIDATE (LAUNCH) or AUTOPILOT_REARM_HELD (HOLD) on stdout,
                                       AUTOPILOT_REARM_NOT_CANDIDATE (REFUSE, with the fix) on stderr
  autopilot pause [--reason TEXT] | autopilot resume
                                       lead-only: stop new autopilot reservations and AUTOPILOT_READY wakes until resume (running
                                       lanes go on to claim); kept in <stateDir>/autopilot-pause.json
  merge pause --reason TEXT | merge resume | merge status
                                       lead-only rollback: the supervisor makes no gh pr merge (exempt PRs and merge lanes too)
                                       until resume; reviews go on, waiting lanes stay held, status lines show "merge paused: <reason>";
                                       after resume merges pass the full review gate again; kept in <stateDir>/review-merge-pause.json
  review audit [--json]                read-only audit of the stored review history (jobs, exemptions, merges): exit 1 when a violation exists; --json prints it
  sync   [--write] [--full]            registry vs live panes: summary and drift (--full adds the table); read-only unless --write
  recover [key]                        recover missing or wrong-model working lane panes
  attach <key> <path> [<path> ...]    add lead files or directories under the attachment roots to a running lane's briefs/<key>.files
                                       (local or remote, launch caps and checks); prints the path the lane reads each at; tell the lane
  claim-done <key> --evidence TEXT    inside a lane: its own key only, as a done report through its runner; the lead names any lane
  object-done <key> --reason TEXT [--reason TEXT ...]
  lane status [<key>]                  a lane's status, its last objection's reasons and its done claim (JSON); inside a lane its own (from its runner), the lead names the lane
  lane send <key> --text TEXT          (--text - <<'EOF' reads TEXT from stdin, backticks, quotes, $ and line breaks as written) types TEXT into the lane once through its runner (local or remote) as a lead message it acks; refused while the lane shows a question prompt; prints LANE_SEND_DELIVERED, LANE_SEND_UNCONFIRMED, or LANE_SEND_REFUSED/LANE_SEND_FAILED (exit 1, nothing typed, not retried)
  ops [list] [--lane KEY] [--all] [--json]   operation rows: open, failed and ambiguous ones; --all adds verified
  ops resolve <id> --as verified|retry  the lead's answer for an ambiguous or failed operation after checking the world by hand
  close  <key> [--note TEXT] [--force] close now (Done signals must read back live; unpushed, uncommitted or untracked work refuses unless --force;
                                       an autopilot lane whose Toodo task is not concluded refuses CLOSE_TASK_OPEN: conclude the task first)
  close  <key> --cancelled --reason TEXT [--force]   lead-only: close a lane whose work was cancelled or whose Done can never hold;
                                       Done signals and the task's state are not checked, the lane is recorded closed as cancelled with the reason
                                       inside a lane (DORI_LANE_KEY, or a pane its runner knows) dori takes only report, claim-done, report ack,
                                       lane status, heavy, secret names, secret env (names only), secret exec and secret run (alias host <op>) (anything else: DORI_CLI_LANE_ONLY, exit 2); lane commands of the lead need the
                                       supervisor (RUNNER_UNAVAILABLE, exit 2, while it is down)
  pause  <key> [--note TEXT]           the owner said wait: goal paused (read back), running turn stopped, no nudges; exit 3 if unconfirmed
  resume <key> [--note TEXT]           undo pause: goal resumed (read back), lane back to its earlier status; an agent that exited is relaunched
  resume --blocker TEXT [--note TEXT]  resume every open lane whose newest report is a blocked report containing TEXT (case-insensitive): paused lanes resume, idle ones are sent the lead's message
  watch                                long-running: emits LANE_* lines every 30 s
  supervise                            own inbound/sweeps and restart a cold idle lead
  runner serve [--label LABEL] [--enroll] [--listen HOST:PORT] [--relay WSS_ORIGIN]
                                       a worker listens on its private address; the local runner connects over
                                       ~/.toodo/runner/sock/control; signed handshake, heartbeats, reports lane
                                       observations; commands are checked against ~/.toodo/runner/runner-config.json;
                                       --enroll reads code= and fingerprint= lines on stdin first; --enroll-only enrolls and exits
  runner migrate-home [--rollback]     move an idle remote runner from ~/.dori to ~/.toodo, or undo its journaled move
  runner install (TARGET [--label LABEL] | --machine LABEL) [--set KEY=VALUE ...] [--unset KEY ...] [--yes]
                                       install or upgrade the runner on a Linux worker over ssh (bundle, unit, linger, enrollment
                                       through ssh stdin/stdout); listens on the worker's private IP, port 7411.
                                       TARGET is user@ip, ip or user@host; LABEL defaults to a slug of the host (100.64.1.2 -> 100-64-1-2)
                                       and the machine is remembered in <stateDir>/runner-machines.json;
                                       then runs runner setup --new for it with --set/--unset (--yes: ask nothing)
  runner setup [--machine LABEL] [--set KEY=VALUE ...] [--unset KEY ...] [--yes] [--new]
                                       edit runner-config.json (the local runner's, or LABEL's over ssh): --set/--unset are applied
                                       as given (an empty VALUE unsets), every other key is asked with [required]/[optional] and its
                                       current value (Enter keeps it; required keys with a value are not asked again); keys the file no longer reads are removed (backup in
                                       runner-config.json.bak); --new asks only keys never shown before; --yes asks nothing
  runner remove LABEL                  stop and delete the runner on that worker over ssh, revoke its key and forget its endpoint (RUNNER_REMOVED)
  runner probe [--json]                on a runner host: alive/stalled/dead from ~/.toodo/runner/health; exit 0 only when healthy
  runner enroll --machine LABEL        a one-time enrollment code (10 min) and the supervisor key fingerprint, on stdout only
  runner revoke LABEL                  delete the runner's key, close its connection, refuse its hellos (RUNNER_REVOKED)
  runner rotate LABEL                  have the connected runner switch to a new key; prints the new key fingerprint
  runner reset-gen LABEL               forget the runner's highest gen (after restoring its state from a backup)
  lead-restart [--model ID] [--thinking LEVEL]   request a cold start at the next idle moment
  update [--dev] [--force]             fast-forward this install's checkout to origin/main (--dev: origin/dev), keep local changes,
                                       bun install on a lockfile change, restart dori-supervisor when HEAD moved (--force: always);
                                       also runs dori setup --migrate, and runner setup --new for every runner (RUNNER_POLICY_MISSING);
                                       ends with UPDATE_SUMMARY (changed, failed); exit 2 when a step failed (migrate degraded)
  wait <key> --until SIGNAL --note TEXT [--thread REF] [--every SEC] [--timeout MIN] [--on-success wake|digest|silent] [--machine M --cwd DIR]
  wait --list | --cancel <key>          durable supervisor-owned follow-ups
  emit <KIND> --text T [--id ID]       journal one event (dedupe by --id); its class comes from eventPolicy
  source list [--json]                 event sources: built-ins and registered ones, with their last event and error
  source add <name> --type poll --command CMD --every SEC --match RE --kind KIND [--cwd DIR] [--machine M]
                                       CMD is a shell line, or a JSON argv array; each stdout line matching RE is one event
  source add <name> --type webhook --port P --kind KIND [--secret S]   POST to 127.0.0.1:P with X-Dori-Secret (secret printed once when generated)
  source add <name> --type file --path FILE --match RE --kind KIND     each new line of FILE matching RE is one event
  source remove <name>                 stop and forget a registered source
  schedule add <name> (--cron EXPR | --every SEC) (--text T | --command CMD [--cwd DIR] [--machine M] [--heavy] [--timeout SEC]) --kind KIND
               [--description D] [--tz ZONE] [--catch-up once|skip]   a scheduled job: emit <KIND> T, or run CMD and emit its result;
                                       cron in ZONE (default Asia/Seoul); a missed slot runs once after downtime (or is skipped)
  schedule list [--json] | schedule remove <name> | schedule run-now <name>   jobs with their next and last run; run one now
  schedule edit <name> [(--cron EXPR | --every SEC) [--tz ZONE]] [--description D]   change a job's schedule or description
  repos add/remove <owner/repo>        manage this machine's GitHub watched repos
  repos list                          print this machine's watched repos as JSON
  secret add NAME | secret update NAME   store a secret shared with every lane at launch; the value is read from stdin only (hidden prompt on a terminal), never argv
  secret list [--json]                 stored secret names and backend (cred or plain); values are never printed
  secret delete NAME                   remove a stored secret
  secret names                        inside a lane: prints every stored secret name, one per line, and no value
  secret env                          inside a lane: lists the stored names; only the launch line (DORI_SECRET_ENV_LOAD=1) gets values, and only GH_TOKEN/GITHUB_TOKEN, as POSIX export lines
  secret exec -- <command>            inside a lane: dori secret exec -- <command> runs it with fresh secrets in the child environment and redacts its output
  secret run <op> | host <op>          inside a lane: the supervisor host runs config secretCommands.<op> (a worker runs its runner-config hostCommands.<op> itself) and prints its redacted output
  freshness [--loop MIN]               nudge silent idle lanes
  dead-panes [--loop MIN]              print DEAD_PANE <id> for stopped agent panes
  guard [--loop MIN]                   host load, memory, disk and pane-count alerts
  heavy <label> -- <command ...>       run a heavy command when a slot is free and load is low
  placement [--repo owner/repo] [--cwd D] [--done "..."] [--json]
                                       without flags: the repos each runner declares (WORKSPACE, one per runner; a repo several
                                       runners declare launches on one of them), the repos only detected under its allowedRoots
                                       (DETECTED, information) and the default machine; with flags: where a launch would go
                                       (PLACEMENT line, PLACEMENT_CANDIDATES when several runners declare the repo)
  can-launch [--machine M] [--cwd D] [--done "..."] [--all]
                                       exit 0 if the machine a launch with these flags is placed on (none: placement.defaultMachine)
                                       has room for a new lane, else print why and exit 4; --all checks local and every listed machine
  memory check                         read-only: the lead's human.md size and system/ tokens vs memoryLimits, and Open items naming closed lanes
                                       or merged PRs; exit 1 when action is needed, 2 when it cannot check
  report <key> <progress|blocked|milestone|done> --text T [--evidence E]
                                       inside a lane: its structured report (own key only), sent through its runner to the supervisor;
                                       owner questions go through omo's question tool ask_user_question; requests ask for a reply in the
                                       lane's task thread
  report ack <id>                      inside a lane: confirm a supervisor message to this lane by its ID (CI follow-up, done-claim notice, objection)
  inbox take [--max-bytes N] [--peek]  the lead's read path: delivered events past the take cursor as id<TAB>line, whole lines
                                       up to N bytes; the last line is INBOX_MORE <lines> <bytes> take-<hex> when more wait, INBOX_END take-<hex>
                                       when none do, INBOX_EMPTY when nothing is new (--peek: no token). Run dori confirm take-<hex> after handling
                                       the printed events: only that writes the take receipt; an unconfirmed take is printed again by the next take.
                                       A take (not --peek) acks the owner chat messages it prints, as dori ack does (ACKED <ref> <id> lines first)
  confirm <token>                      skill-<hex>: this lead session read the whole dori-mode SKILL.md (the token on its last line); until then,
                                       and again after the skill changes, send and launch are refused with SKILL_UNREAD (exit 3).
                                       take-<hex>: the events of that inbox take were handled; publishes its take receipt
  reported <key> --text SUBJECT --owner TEXT|none --next TEXT|none [--next-by lead|lane|auto] [--reason TEXT] [--follow-up "WHAT | WHY"]...|none [--link URL]... [--title] [--note TEXT]
                                       post a lane's outcome to the owner in its Toodo task thread as one checked post: SUBJECT first with the
                                       state read from the lane's records (PR, merge, task), then the conclusion, what and how as one paragraph
                                       of sentences (from the lane's summary.md when it passes),
                                       then the owner's and next step as plain sentences only when present; follow-ups have an intro sentence
                                       and numbered list, and links appear on the last line
                                       (none: nothing); a text with commands, paths, commits, event names or a deployment claim is refused
                                       (REPORT_REFUSED, nothing posted); a duplicate fact is REPORT_DUPLICATE_FACT; a result or done claim
                                       writes a receipt (REPORTED_RECORDED). An already written receipt is REPORTED_ALREADY_RECORDED;
                                       a post with no receipt is REPORTED_POSTED_NO_RECEIPT. An open obligation sends urgent UNREPORTED
                                       <key> after reportTimeoutMin; --follow-up lists up to 3 suggested follow-up tasks (none: no
                                       suggestions; default: the lane's summary.md follow-up: lines) and prints FOLLOW_UPS_OFFERED <key> <n>
  summary [--workspace ID] [--days N] [--json]
                                       lead-only, read-only: one block per project of tasks in progress, in review, done in the last N days
                                       (default 7), blocked, and the owner's open decisions; send each block as its own message
  resolved <eventId> [...] [--note TEXT] the lead's receipt that it decided a decision event (a lane question or blocked report, LANE_NOT_DONE,
                                       WAIT_*, DEAD_PANE; config resolveKinds); without it urgent UNRESOLVED <eventId> after resolveTimeoutMin;
                                       inbox take marks such lines [resolve]; a known event that opens none prints
                                       RESOLVED_NOT_NEEDED and records nothing
  decision open --nonblocking [--follow-up] --question TEXT --option TEXT --option TEXT [...] --recommend N --reason TEXT
                --waiting TEXT --kind 2fa|cost|product|irreversible [--task N] [--thread REF | --no-origin]
                [--remind-at WHEN] [--from-event EVENT_ID]
                                       lead-only: a nonblocking Toodo form with 2-9 numbered options, a recommendation and its
                                       reason in the task's thread (else the asking Toodo thread or --thread, else the Toodo
                                       chat's default room); work goes ahead on the recommendation; with no task and no
                                       --thread it is refused (DECISION_REFUSED no origin) unless --no-origin says the question
                                       came from no thread; a question the work waits on goes to the owner through omo's
                                       question tool ask_user_question (waitForAnswer true, 2-9 options, one decision per
                                       question), so one without --nonblocking exits 2 DECISION_REFUSED; a running lane asks
                                       its own question with that tool (tell it to with dori lane send), and --lane, --relay-to
                                       and --secret exit 2 DECISION_REFUSED;
                                       --follow-up: the exception: nothing goes ahead and no task is created until the
                                       owner answers; the supervisor never closes the form as stale (its task or lane
                                       ending); --remind-at: no owner reminder before WHEN; --from-event resolves that
                                       decision event (DECISION_SOURCE_RESOLVED);
                                       --kind is required; another kind, or a question asking the owner to log in (except 2fa),
                                       retry, run QA or change an account or console setting exits 2 DECISION_REFUSED;
                                       a bad or missing field exits 2 DECISION_REFUSED
  decision open --request --question "<what is needed>" --reason TEXT --waiting TEXT
                --kind 2fa|cost|product|irreversible [--file PATH] [...]
                                       lead-only: ask the owner for input only they can give (a one-time 2FA, login or device code,
                                       or with --file PATH a non-secret file) as a [요청] card, answered and closed like a
                                       decision; a request naming a long-lived secret (password, API key, token) exits 2
                                       DECISION_REFUSED: lanes use only secrets the owner stored (Toodo Settings > Dori >
                                       Details > Work secret keys, or dori secret add) through dori secret exec
  decision close <id> --text TEXT [--choice N] [--from REF/MESSAGE] [--cancel] [--tasks N] [--owner-text TEXT]
                                       lead-only, the first call on the owner's answer: ack the answer messages, post the outcome
                                       where the decision was posted (the reply; no separate dori send there), resolve its
                                       OWNER_DECISION_ANSWERED event and record each answer handled (DECISION_CLOSED);
                                       --tasks N: the answer asks for N tasks; --from names an answer given elsewhere;
                                       a closed one exits 2 DECISION_ALREADY_CLOSED; a lane's own question or request, or a
                                       decision opened earlier with --relay-to, gets --text typed into the lane (DECISION_RELAYED,
                                       DECISION_RELAY_SKIPPED, or DECISION_RELAY_RETRYING: the supervisor retries; hand it over
                                       yourself only on DECISION_RELAY_FAILED); pass an owner's text on stdin, never in
                                       shell quotes: --text - <<'EOF' then the text, then EOF alone on a line (backticks,
                                       quotes, $ and line breaks arrive as written; --owner-text - likewise, not both)
  decision list [--all] [--json]       lead-only: decisions not closed, oldest first (DECISION_NONE when none); --all adds those
                                       closed in the last 7 days
  ack REF ID [REF ID ...]              the lead's read receipt on owner messages of the Toodo chat (one REF ID pair per message);
                                       REF is toodo:channel/<id>, toodo:thread/<id> or toodo
  handled REF ID (--reply ID | --task ID)
                                       link the reply message or the Toodo task that handled an owner message
  send [toodo] --to REF|alerts --text TEXT [--handles ID,...] [--file PATH ...] [--force]
                                       post on the Toodo chat; --to alerts is its default room; --handles marks those owner
                                       messages handled by this post; --file attaches a file (repeatable). Refused with
                                       SEND_STALE <n> (the unseen owner messages follow as UNREAD lines, exit 3) when REF got
                                       owner messages you have not taken, acked or been shown; merge them and resend.
                                       --force skips the check
  typing REF [--off]                   show (or clear with --off) Dori's typing indicator in a Toodo chat channel or thread
  transcribe <audio-file>              run hooks.transcribe and print the text`;

/**
 * `dori <command> ... --help` (or `-h`): that command's USAGE entry (`runner <sub>` first), or undefined when the command
 * has none or prints its own help (setup).
 */
export const commandHelp = (argv: readonly string[]): string | undefined => {
  const helpCommand = argv[0] ?? "";
  if (helpCommand === "setup" || !argv.slice(1).some((arg) => arg === "--help" || arg === "-h")) return undefined;
  const lines = USAGE.split("\n");
  const entry = (prefix: string): number =>
    lines.findIndex((line) => helpCommand !== "" && line.startsWith(prefix) && /\s/.test(line[prefix.length] ?? ""));
  const sub = argv[1] ?? "";
  const subStart = helpCommand === "runner" && sub && !sub.startsWith("-") ? entry(`  runner ${sub}`) : -1;
  const start = subStart >= 0 ? subStart : entry(`  ${helpCommand}`);
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !/^  \S/.test(lines[end] ?? "")) end++;
  return lines.slice(start, end).join("\n").trimEnd();
};
