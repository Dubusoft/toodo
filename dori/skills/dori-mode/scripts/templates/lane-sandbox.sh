#!/usr/bin/env bash
# lane-sandbox: run a dori lane agent command inside a bubblewrap sandbox.
# Usage: lane-sandbox <cmd> [args...] | lane-sandbox --check | lane-sandbox --explain
# --explain prints the mount table a lane in the current directory would get (same environment, DORI_LANE_KEY defaulting
# to "explain") instead of running anything. A later line wins at and below its path. Landlock limits deletes and
# renames away to explicit writable work areas, caches and DELETABLE_HOME (rw). Other writable home entries (w)
# allow writes, including truncation, but not deletion. Without Landlock every writable bind is rw and launch warns.
# Other modes: ro, hide (an empty read-only tmpfs or empty read-only file, /dev/null over a socket) and empty (a tmpfs:
# none of the host's entries there show). A -try bind whose source is missing is left out, as bwrap skips it.
# A command runs only with DORI_LANE_KEY set (dori launch and the runner set it; the lead never runs behind this wrapper):
# without it the command is refused (exit 2), never run unsandboxed.
# Host paths come from the environment, colon-separated:
#   LANE_SANDBOX_RW      extra read-write directories (e.g. your worktree root, a scratch dir; the runner's grants)
#   LANE_SANDBOX_RO      extra read-only directories (the runner's grants)
#   LANE_SANDBOX_NO_CWD  directories too broad to bind read-write as the cwd (e.g. the parents of the worktree root)
#   LANE_SANDBOX_WORKTREES the runner's lane worktree root, bound read-write (the runner sets it from its policy)
#   LANE_SANDBOX_REPOS   the runner's repos root: the .git directory of each repo directly under it is bound read-write
#                        (hooks excluded), so a lane can fetch there and `git worktree add` into the worktree root
#   LANE_SANDBOX_PROFILE empty (the default above) or "review"; any other value exits 2. A review lane reads a locked
#                        snapshot worktree and writes only its findings: the cwd, its git common dir, the worktree root
#                        and each repo's .git are bound read-only, LANE_SANDBOX_RW is ignored (LANE_SANDBOX_RO kept), and
#                        the only writable host paths are briefs/<key>.out, the private TMPDIR, ~/.omo and ~/.cache (/tmp
#                        is a private tmpfs). No git or gh credentials reach it: ~/.gitconfig, ~/.config/gh, ~/.config/git
#                        and an ssh agent socket under $HOME are hidden, GH_TOKEN/GITHUB_TOKEN (and the enterprise ones) are
#                        unset, git ignores global and system config and never prompts. Nothing under the cwd is
#                        writable, so omo cannot back up <cwd>/.omo/omo.jsonc there; omo tolerates that failure.
#   LANE_SANDBOX_INPUT   empty (the default: the lane's briefs/<key>.files input and briefs/<key>.out output directories must
#                        exist, else bwrap refuses to start) or "optional" (a missing one is skipped); any other value
#                        exits 2. The worktree dependency install runs behind this wrapper before the runner creates
#                        those directories, so it sets optional; lanes keep the strict binds.
# Each existing top-level entry of $HOME is bound read-write; $HOME itself stays read-only, so no new
# top-level entry (a missing shell startup file such as ~/.bash_profile) can be created there. What the host runs outside
# the sandbox stays read-only: the shell startup files, ~/.gitconfig, the Toodo root (T in the ROOT block below: ~/.toodo,
# TOODO_HOME, or ~/.dori before the move) with everything in it but its work dirs (ROOT_RW: research and heavy), and
# ~/.local/bin, ~/.bun/bin, ~/.cargo/bin, the systemd, autostart and environment.d user config and git's and gh's
# config (gh aliases can run a shell), each made on the host when missing (an empty directory there is harmless) and
# bound read-only right after the top-level binds; the read-write binds after it (caches,
# grants, the cwd, worktrees, repos' .git) sit outside that list and stay writable, and each writable
# .git's hooks are bound read-only again. A lane reads everything the host user can but secrets: what no lane may read
# is hidden after every read-write bind, so neither the cwd nor a grant can re-expose it: the root's runner and state
# dirs and ~/.ssh, each an empty read-only tmpfs with what is not secret bound back (in the runner dir every entry that
# exists at start but RUNNER_CREDENTIALS: its keys, relay key, sockets but the lane's, state, outbox, bodies and the
# lanes' tokens but the lane's own; in ~/.ssh known_hosts, config, *.pub and the ssh agent socket; in state
# review-inputs); herdr-core's (hc) runtime and state dirs and any other
# hc control socket (HC_SOCKET, the hc config's socket), as hc runs commands on the host for whoever reaches it; the credential stores below (the
# root's env, secrets, server data and backups, and gh's hosts.yml login among them: a lane gets GH_TOKEN only through its environment at launch
# (dori secret env)), each hidden file an empty read-only file, and every other host path listed one per line in
# lane-sandbox-hide in the root ('#' starts a comment), the root's own entries included; the lead owns that file, and a lane
# can neither read nor change it. An entry of either list may be a glob (* ? [...], dotfiles matched too): each existing
# path it matches when the lane starts is hidden, and one matching nothing is skipped.
set -eu

# Credential stores and secrets under $HOME no lane reads, files and directories alike (a lane gets a credential only
# through its environment at launch (dori secret env, GH_TOKEN and GITHUB_TOKEN only) or dori secret exec); the macOS template and `dori doctor` use the same list. Each one that exists (each match,
# for a glob) is hidden after every bind, like the hide list below.
# BEGIN CREDENTIALS (rendered from CREDENTIAL_DENY in src/lane-sandbox-install.ts; edit the list there)
CREDENTIALS=".secrets .aws .azure .oci .kube .config/gcloud .config/doctl .config/hcloud .config/flyctl .config/helm
  .config/cloudflare .cloudflared .terraform.d/credentials.tfrc.json .vault-token .docker/config.json
  .config/containers/auth.json .gnupg .password-store .local/share/keyrings .local/share/gnome-keyring
  .local/share/kwalletd .config/age .age .config/sops .config/Bitwarden .config/keepassxc .config/1Password
  .git-credentials .netrc .pypirc .cargo/credentials .cargo/credentials.toml .gem/credentials .m2/settings.xml
  .gradle/gradle.properties .config/composer/auth.json .yarnrc .yarnrc.yml .pnpmrc .npmrc .config/pnpm/auth.ini
  .config/glab-cli .nuget/NuGet .config/gh/hosts.yml .local/share/toodo-server .mozilla .config/google-chrome
  .config/chromium .config/BraveSoftware .config/microsoft-edge .config/discord .config/Slack .config/Signal
  .local/share/TelegramDesktop .config/Code/User/globalStorage .vscode .vscode-server .*_history .lesshst"
# END CREDENTIALS

# The Toodo root T as the runner resolves it (and R, its runner dir), what no lane reads in it (ROOT_CREDENTIALS, hidden
# like CREDENTIALS) and in R (RUNNER_CREDENTIALS, left out of R's tmpfs) and the directories holding the move's compatibility links, which no lane gets writable.
# BEGIN ROOT (rendered from ROOT_DENY, RUNNER_DENY and compatLinkParents in src/lane-sandbox-install.ts; edit them there)
T=${TOODO_HOME:-${DORI_HOME:-}}; [ -n "$T" ] || { [ -e "$HOME/.toodo/.layout" ] && T=$HOME/.toodo; }; [ -n "$T" ] || { if [ -d "$HOME/.dori" ]; then T=$HOME/.dori; else T=$HOME/.toodo; fi; }; R="$T/runner"
ROOT_CREDENTIALS="env secrets state data backup"
RUNNER_CREDENTIALS="keys relay secrets browser sock bodies state.sqlite* outbox.sqlite* briefs/*.token"
LINK_PARENTS=("/data" "$HOME/work")
# END ROOT

DELETABLE_HOME=".claude .codex .local/state/claude .gradle .android .swiftpm"

# The installer ships only this template. The wrapper writes the guard below to lane-landlock.ts beside its own
# resolved path (the runner's bin dir or ~/.local/bin, both read-only in every lane, so no lane can swap the guard
# other lanes run) and binds that file read-only at the same path. A file bwrap binds with --ro-bind-data would not
# do: bwrap has already unlinked it, so Bun would look for "<path> (deleted)" and fail every lane. The probe runs the
# file exactly as the lane does, `bun <file> --probe` against `bun <file> <grants> -- <cmd>`. Bun passes every
# argument after the file through verbatim but a `--` right after it, which never occurs here: the first argument is
# --probe or a grant (/tmp always is one). Only a failed host probe, or a guard file that cannot be written, permits
# starting without the guard.
read -r -d '' guard_source <<'LANDLOCK' || :
import { dlopen, ptr, read } from "bun:ffi";

function fail(operation, errno) {
  console.error(`lane-sandbox: ${operation} failed (errno ${errno})`);
  process.exit(126);
}

try {
  const args = process.argv.slice(2);
  const probe = args.length === 1 && args[0] === "--probe";
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) fail("Landlock platform", 38);
  const { symbols: libc } = dlopen("libc.so.6", {
    syscall: { args: ["i64", "i64", "i64", "i64", "i64"], returns: "i64" },
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    open: { args: ["ptr", "i32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
    execvp: { args: ["ptr", "ptr"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const errno = libc.__errno_location();
  function checked(operation, result) {
    if (result < 0) fail(operation, read.i32(errno));
    return result;
  }

  // ABI 2 lets us grant REFER everywhere so cross-directory links are not accidentally disabled.
  const abi = checked("Landlock ABI", libc.syscall(444n, 0n, 0n, 1n, 0n));
  if (abi < 2n) fail("Landlock ABI 2", 95);
  if (probe) process.exit(0);
  const split = args.indexOf("--");
  if (split < 0 || split + 1 === args.length) fail("guard arguments", 22);
  const refer = 1n << 13n;
  const access = refer | (1n << 4n) | (1n << 5n);
  const ruleset = new BigUint64Array([access]);
  const fd = checked("landlock_create_ruleset", libc.syscall(444n, BigInt(ptr(ruleset)), 8n, 0n, 0n));

  // The UAPI packs the directory descriptor immediately after the 64-bit access mask, without trailing padding.
  const rule = Buffer.alloc(12);
  function allow(path, rights) {
    // O_PATH | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW keeps a substituted link from granting its target.
    const parent = libc.open(Buffer.from(path + "\0"), 0x200000 | 0x80000 | 0x10000 | 0x20000);
    if (parent < 0 && path !== "/" && read.i32(errno) === 2) return;
    checked("open Landlock directory", parent);
    rule.writeBigUInt64LE(rights);
    rule.writeInt32LE(parent, 8);
    checked("landlock_add_rule", libc.syscall(445n, fd, 1n, BigInt(ptr(rule)), 0n));
    checked("close Landlock directory", libc.close(parent));
  }
  allow("/", refer);
  for (const path of args.slice(0, split)) allow(path, access);
  checked("PR_SET_NO_NEW_PRIVS", libc.prctl(38, 1n, 0n, 0n, 0n));
  checked("landlock_restrict_self", libc.syscall(446n, fd, 0n, 0n, 0n));

  // Replace this very thread so the command inherits the domain. Keep the argument bytes alive through execvp.
  const strings = Buffer.from(args.slice(split + 1).join("\0") + "\0");
  const argv = new BigUint64Array(args.length - split);
  let index = 0;
  for (let i = 0; i < strings.length; i++) {
    if (i === 0 || strings[i - 1] === 0) argv[index++] = BigInt(ptr(strings, i));
  }
  checked("execvp", libc.execvp(strings, argv));
} catch {
  fail("Landlock helper initialization", 22);
}
LANDLOCK

# write_guard: makes guard_file (beside this wrapper) hold exactly guard_source. It is written only when missing or
# different, into a temp file in the same directory renamed over it, so concurrent launches never run a half-written
# guard. Fails when that directory cannot be written.
write_guard() {
  local self tmp
  self=$(readlink -f "${BASH_SOURCE[0]}") || return 1
  guard_file="${self%/*}/lane-landlock.ts"
  if [ -f "$guard_file" ] && [ "$(<"$guard_file")" = "$guard_source" ]; then return 0; fi
  tmp="${self%/*}/.lane-landlock.ts.$$"
  if { printf '%s\n' "$guard_source" >"$tmp"; } 2>/dev/null && mv -f "$tmp" "$guard_file" 2>/dev/null; then return 0; fi
  rm -f "$tmp" 2>/dev/null || :
  return 1
}

probe_guard() {
  guard=0
  bun=$(command -v bun || :)
  if [ -z "$bun" ]; then
    for bun in "$R/bun/bun" "$HOME/.bun/bin/bun"; do [ ! -x "$bun" ] || break; done
  fi
  if [ -x "$bun" ] && write_guard && (cd / && "$bun" "$guard_file" --probe) >/dev/null 2>&1; then guard=1; fi
}

# --check: preflight for `dori doctor` and the runner. Runs before the usage and DORI_LANE_KEY refusal
# below so it also answers on the lead; exit 3 (not 2) keeps "no sandbox here" apart from a usage error.
if [ "${1:-}" = "--check" ]; then
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "lane-sandbox: bwrap not found on PATH" >&2
    exit 3
  fi
  if ! err=$(bwrap --ro-bind / / true 2>&1); then
    echo "lane-sandbox: bwrap cannot create a sandbox: ${err//$'\n'/ }" >&2
    exit 3
  fi
  probe_guard
  echo "DORI_LANE_FILES=1"
  echo "DORI_LANE_DELETE_GUARD=$guard"
  exit 0
fi

explain=0
if [ "${1:-}" = "--explain" ]; then
  explain=1
  shift
  : "${DORI_LANE_KEY:=explain}"
fi

if [ "$#" -eq 0 ] && [ "$explain" = 0 ]; then
  echo "usage: lane-sandbox <cmd> [args...] | --check | --explain" >&2
  exit 2
fi

# Fail closed: an unknown profile, or a review lane with no lane key (which would pass through unsandboxed), runs nothing.
profile=${LANE_SANDBOX_PROFILE:-}
case "$profile" in
  "") review=0 ;;
  review) review=1 ;;
  *)
    echo "lane-sandbox: unknown LANE_SANDBOX_PROFILE '$profile' (expected empty or review)" >&2
    exit 2
    ;;
esac
# The lane's input and output directories are bound strictly unless the caller says they may be missing (see
# LANE_SANDBOX_INPUT above).
case "${LANE_SANDBOX_INPUT:-}" in
  "") input_bind=--ro-bind output_bind=--bind ;;
  optional) input_bind=--ro-bind-try output_bind=--bind-try ;;
  *)
    echo "lane-sandbox: unknown LANE_SANDBOX_INPUT '$LANE_SANDBOX_INPUT' (expected empty or optional)" >&2
    exit 2
    ;;
esac
if [ "$review" = 1 ] && [ -z "${DORI_LANE_KEY:-}" ]; then
  echo "lane-sandbox: LANE_SANDBOX_PROFILE=review needs DORI_LANE_KEY; refusing to run unsandboxed" >&2
  exit 2
fi

if [ -z "${DORI_LANE_KEY:-}" ]; then
  echo "lane-sandbox: DORI_LANE_KEY is not set; refusing to run $1 unsandboxed (set DORI_LANE_KEY=<key>, or use --explain or --check)" >&2
  exit 2
fi

H="${HOME:?}"
probe_guard

# Per-lane private TMPDIR. The host dir lives under ~/.cache (which may be
# group-writable), so it is mounted inside at $H/.lane-tmp, whose ancestors are
# all namespace-owned 0755 dirs (omo's trust-ancestor check needs that).
key=${DORI_LANE_KEY//[^A-Za-z0-9._-]/_}
case "$key" in . | ..) key="_$key" ;; esac
LT="$H/.cache/omo-tmp/lane-sandbox/${key:?}"
mkdir -p "$LT"
chmod 700 "$LT"

# Root is a namespace-owned tmpfs (uid = us, 0755) instead of --ro-bind / /, so
# / and the parent of $HOME do not show up as nobody-owned. Host top-level
# entries are re-bound read-only (/data among them: a lane writes there only through the worktree root, a repo's .git or
# a grant bound below, so it cannot remove or repoint a symlink /data holds) and top-level symlinks recreated.
top=${H#/}
top=/${top%%/*}
# The root is bound read-only from the host, where bwrap cannot create a mount point: make the ones it needs there now,
# the work dirs a lane writes in (ROOT_RW) among them. Everything else in the root is read-only for a lane, the root
# itself included (no entry can be added, renamed away or replaced): what dori runs or trusts there (its runner dir,
# itself, its config and hooks, the scripts its secret commands run, the lead's cwd) and any entry made later; its
# credential stores (ROOT_CREDENTIALS) are hidden below. T and R are bound and compared by their real paths, as ~/.dori
# may be a link to the root.
ROOT_RW="research heavy"
for p in $ROOT_RW runner; do mkdir -p "$T/$p"; done
mkdir -p "$H/.lane-tmp"
T=$(readlink -f "$T")
R=$(readlink -f "$R")
# The root's lane worktrees: worktree/ under a root with the layout marker, worktrees/ in one from before the move.
if [ -e "$T/.layout" ]; then WT=worktree; else WT=worktrees; fi
# A ~/.dori left as a directory of its own beside a root elsewhere (TOODO_HOME) may still hold Dori's secrets: it stays
# read-only and its credential stores are hidden like the root's. A ~/.dori link is left as it is in the read-only $HOME.
OLD=
if [ -d "$H/.dori" ] && [ ! -L "$H/.dori" ] && [ "$(readlink -f "$H/.dori")" != "$T" ]; then OLD=$H/.dori; fi
# What the host runs outside the sandbox: top-level files (one missing cannot be created, as $HOME is read-only) and
# directories, made here when missing so a lane cannot create them under a writable parent.
host_run_files=(.bashrc .bash_profile .bash_login .bash_logout .profile .zshrc .zprofile .zshenv .zlogin .zlogout
  .gitconfig)
host_run_dirs=(.local/bin .bun/bin .cargo/bin .config/systemd .config/autostart .config/environment.d .config/git
  .config/gh .config/herdr-core)
if [ "$explain" = 0 ]; then for p in "${host_run_dirs[@]}"; do mkdir -p "$H/$p"; done; fi
opts=(--perms 0755 --tmpfs /)
shopt -s nullglob dotglob
for e in /*; do
  case "$e" in "$top" | /tmp | /proc | /dev) continue ;; esac
  if [ -L "$e" ]; then
    opts+=(--symlink "$(readlink "$e")" "$e")
  else
    opts+=(--ro-bind "$e" "$e")
  fi
done
shopt -u nullglob dotglob

opts+=(
  --dev /dev
  --proc /proc
  --unshare-pid
  --die-with-parent
  --perms 0755 --dir "$(dirname "$H")"
  --ro-bind "$H" "$H"
)
# The other entries of each directory on the way down to $HOME (other users' homes among them), read-only as the host's
# permissions allow: the sandbox owns only those directories themselves.
d=$top
rest=${H#"$top"}
shopt -s nullglob dotglob
while [ -n "$rest" ]; do
  next=${rest#/}
  next=${next%%/*}
  for e in "$d"/*; do
    [ "$e" = "$d/$next" ] && continue
    # -try: an entry removed since the listing (or one the host refuses) is skipped instead of failing the start.
    if [ -L "$e" ]; then opts+=(--symlink "$(readlink "$e")" "$e"); else opts+=(--ro-bind-try "$e" "$e"); fi
  done
  d=$d/$next
  rest=${rest#/"$next"}
done
shopt -u nullglob dotglob
if [ -n "$OLD" ]; then opts+=(--ro-bind "$OLD" "$OLD"); fi
if [ "$review" = 0 ]; then
# Each existing top-level entry of $HOME read-write, except the host-run files, ~/.ssh and ~/.dori (hidden or read-only
# below), the private TMPDIR's mount point and the dirs bound read-write below. A symlink is left as it is: binding it
# would bind its target. One that holds the root (~/.toodo, or ~/work for a TOODO_HOME under it) is made read-only
# again at the root below.
shopt -s nullglob dotglob
for e in "$H"/*; do
  n=${e##*/}
  [ -L "$e" ] && continue
  case " ${host_run_files[*]} .ssh .dori .lane-tmp .omo .cache .npm " in *" $n "*) continue ;; esac
  opts+=(--bind "$e" "$e")
done
shopt -u nullglob dotglob
# The host-run entries read-only, before every read-write bind below (so a cwd under one stays writable). A missing
# file is skipped; $HOME is read-only, so a lane cannot create it.
for p in "${host_run_files[@]}"; do opts+=(--ro-bind-try "$H/$p" "$H/$p"); done
for p in "${host_run_dirs[@]}"; do opts+=(--ro-bind "$H/$p" "$H/$p"); done
fi
# Only explicit work binds, not the blanket home binds above, grant deletion. Record their destinations because
# the rules are applied after mount setup. A review lane's private /tmp needs the same permission as a shared one.
deletable=(/tmp)
grant_delete() {
  local dir=${1%/} existing
  [ -d "$dir" ] && [ ! -L "$dir" ] || return 0
  for existing in "${deletable[@]}"; do [ "$dir" != "$existing" ] || return 0; done
  deletable+=("$dir")
}
work_bind() {
  opts+=("$1" "$2" "$2")
  grant_delete "$2"
}
if [ "$review" = 0 ]; then
  for p in $DELETABLE_HOME; do grant_delete "$H/$p"; done
fi
# A review lane gets a private /tmp: the host's is shared with every other process.
if [ "$review" = 1 ]; then opts+=(--tmpfs /tmp); else opts+=(--bind /tmp /tmp); fi
opts+=(--setenv LANE_SANDBOX_ACTIVE 1)
# A review lane carries no git or gh credentials: no global/system git config, no prompt, no token.
if [ "$review" = 1 ]; then
  opts+=(--setenv GIT_TERMINAL_PROMPT 0 --setenv GIT_CONFIG_GLOBAL /dev/null --setenv GIT_CONFIG_NOSYSTEM 1)
  opts+=(--unsetenv GH_TOKEN --unsetenv GITHUB_TOKEN --unsetenv GH_ENTERPRISE_TOKEN --unsetenv GITHUB_ENTERPRISE_TOKEN)
  opts+=(--unsetenv SSH_AUTH_SOCK)
fi
# No lane carries a GitHub token, from the launch or inherited: Dori reaches GitHub only through the toodo.dev GitHub
# App, and git push over https gets a short-lived token from dori git-credential, which the launch line configures.
if [ "$review" = 0 ]; then
  opts+=(--unsetenv GH_TOKEN --unsetenv GITHUB_TOKEN --unsetenv GH_ENTERPRISE_TOKEN --unsetenv GITHUB_ENTERPRISE_TOKEN)
fi

# The real BrowserSkill home (daemon.json and its daemon.sock), read-only: a lane drives bsk directly. A unix socket
# connect needs no write mount; a lane cannot rewrite daemon.json or bsk's state.
bsk_home=${BSK_HOME:-$H/.bsk}
opts+=(--ro-bind-try "$bsk_home" "$bsk_home")

# ssh rejects root-owned include files inside the user namespace (root shows as
# nobody): re-provide each /etc/ssh/ssh_config.d file as a user-owned ro copy.
for f in /etc/ssh/ssh_config.d/*; do
  [ -f "$f" ] || continue
  r=$(readlink -f "$f")
  exec {fd}<"$r"
  opts+=(--ro-bind-data "$fd" "$r")
done

# Granted read-only paths, before every read-write bind so a cwd or rw path under one stays writable.
if [ -n "${LANE_SANDBOX_RO:-}" ]; then
  IFS=: read -r -a extra_ro <<<"$LANE_SANDBOX_RO"
  for p in "${extra_ro[@]}"; do
    [ -n "$p" ] && opts+=(--ro-bind-try "$p" "$p")
  done
fi

# Read-write re-binds (after ro ones so nested rw paths win); briefs/<key>.out is bound with the runner dir below.
if [ "$review" = 1 ]; then
  # A review lane keeps only omo's own state and caches writable: no package caches, no heavy dir, no grants.
  for p in "$H/.omo" "$H/.cache"; do
    work_bind --bind-try "$p"
  done
else
  for p in "$H/.omo" "$H/.cache" "$H/.npm" "$H/.bun/install/cache" \
    "$H/.cargo/registry" "$H/.cargo/git"; do
    work_bind --bind-try "$p"
  done
fi
# The root read-only again after every read-write bind above that may hold it (a top-level entry of $HOME), then its
# work dirs read-write; the grants, the cwd, the worktree root and each repo's .git come after it, so the ones inside
# the root stay writable. A review lane writes none of them.
opts+=(--ro-bind "$T" "$T")
if [ "$review" = 0 ]; then for p in $ROOT_RW; do work_bind --bind "$T/$p"; done; fi

if [ "$review" = 0 ] && [ -n "${LANE_SANDBOX_RW:-}" ]; then
  IFS=: read -r -a extra <<<"$LANE_SANDBOX_RW"
  for p in "${extra[@]}"; do
    [ -n "$p" ] && work_bind --bind-try "$p"
  done
fi

# No ssh private key is ever bound, even when the agent holds no identities: lanes push over https with the GH_TOKEN
# their environment got at launch (dori secret env).

# Hide docker sockets (resolve symlinks such as /var/run -> /run, bind each real path once)
seen=""
for s in /run/docker.sock /var/run/docker.sock; do
  [ -e "$s" ] || continue
  r=$(readlink -f "$s")
  case " $seen " in *" $r "*) continue ;; esac
  seen="$seen $r"
  opts+=(--ro-bind /dev/null "$r")
done

# Hide the user's D-Bus session bus and systemd user manager sockets: through either a lane could ask the user manager
# to start a transient unit (systemd-run --user), which runs outside the sandbox.
U=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
for s in "$U/bus" "$U/at-spi/bus"; do
  if [ -S "$s" ]; then opts+=(--ro-bind /dev/null "$s"); fi
done
if [ -d "$U/systemd" ]; then opts+=(--tmpfs "$U/systemd" --remount-ro "$U/systemd"); fi
opts+=(--unsetenv DBUS_SESSION_BUS_ADDRESS)
# Nor does a lane learn where herdr-core's (hc) control socket is: its sockets are hidden below. A lane inside an hc
# terminal still reports its state over OSC 7501, which is terminal output, not the socket.
for v in HC_SOCKET HC_SESSION HC_TERMINAL_SOCKET HC_TERMINAL_ID HC_SCOPE; do opts+=(--unsetenv "$v"); done

# write_target_ok PATH (a real path): whether PATH may be bound read-write as the cwd's git common dir, which only the
# wrapper finds (the runner judges the cwd and the worktree root themselves). Never the root, a LINK_PARENTS entry or a
# directory above one; inside the root only a worktree, a repo's .git or this lane's runner dir.
write_target_ok() {
  local p=$1 l rest name
  for l in "$T" "${LINK_PARENTS[@]}"; do
    l=$(readlink -f "$l" 2>/dev/null || printf '%s' "$l")
    case "$l" in "$p" | "$p"/*) return 1 ;; esac
  done
  case "$p" in "$R/lanes/$key" | "$R/lanes/$key"/*) return 0 ;; "$T"/*) ;; *) return 0 ;; esac
  rest=${p#"$T"/}
  case "$rest" in "$WT"/?*) return 0 ;; repos/?*) ;; *) return 1 ;; esac
  name=${rest#repos/}
  name=${name%%/*}
  case "$rest" in "repos/$name/.git" | "repos/$name/.git"/*) return 0 ;; esac
  return 1
}

# Working directory
C=$(pwd -P)
broad=0
gits=()
case "$C" in / | /home | "$H") broad=1 ;; esac
# A cwd under the runner dir (a lane started without --cwd: <root>/runner/lanes/<key>) is bound with that dir below;
# both are real paths, so a root reached through the ~/.dori link is still recognized.
runner_cwd=0
if [ -n "${LANE_SANDBOX_NO_CWD:-}" ]; then
  IFS=: read -r -a nocwd <<<"$LANE_SANDBOX_NO_CWD"
  for p in "${nocwd[@]}"; do
    [ -n "$p" ] && [ "$C" = "$p" ] && broad=1
  done
fi
case "$broad" in
  1)
    echo "lane-sandbox: warning: cwd $C is too broad; not binding it rw" >&2
    ;;
  *)
    case "$C" in "$R" | "$R"/*) runner_cwd=1 ;; esac
    if [ "$review" = 1 ]; then
      # The review snapshot and its git common dir, read-only: git log/diff/show work, nothing can be written there.
      [ "$runner_cwd" = 1 ] || opts+=(--ro-bind "$C" "$C")
      if gcd=$(git -C "$C" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && [ -d "$gcd" ]; then
        opts+=(--ro-bind "$gcd" "$gcd")
      fi
    else
      [ "$runner_cwd" = 1 ] || work_bind --bind "$C"
      if gcd=$(git -C "$C" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && [ -d "$gcd" ]; then
        if write_target_ok "$(readlink -f "$gcd")"; then
          work_bind --bind "$gcd"
          gits+=("$gcd")
        else
          echo "lane-sandbox: warning: the cwd's git dir $gcd is the Toodo root's or holds a protected directory; not binding it rw" >&2
        fi
      fi
    fi
    ;;
esac
opts+=(--chdir "$C")

# A lane started without --cwd makes its worktree from a repo under the repos root into the worktree root: the worktree
# root and each repo's .git (refs, objects, FETCH_HEAD, worktrees/<name>) are writable; the repos root itself and each
# repo's working tree stay read-only.
# A review lane gets both read-only (it may read neighbor code, never write another worktree or a repo refs).
if [ -n "${LANE_SANDBOX_WORKTREES:-}" ]; then
  if [ "$review" = 1 ]; then
    opts+=(--ro-bind-try "$LANE_SANDBOX_WORKTREES" "$LANE_SANDBOX_WORKTREES")
  else
    work_bind --bind-try "$LANE_SANDBOX_WORKTREES"
  fi
fi
if [ -n "${LANE_SANDBOX_REPOS:-}" ]; then
  shopt -s nullglob
  for g in "${LANE_SANDBOX_REPOS%/}"/*/.git; do
    if [ -d "$g" ] && [ "$review" = 1 ]; then
      opts+=(--ro-bind "$g" "$g")
    elif [ -d "$g" ]; then
      work_bind --bind "$g"
      gits+=("$g")
    fi
  done
  shopt -u nullglob
fi
# A hook written by a lane would run outside the sandbox at the next git command on the host: each writable .git's
# hooks stay read-only, bound after every read-write .git so none of them re-exposes one.
for g in ${gits[@]+"${gits[@]}"}; do
  opts+=(--ro-bind-try "$g/hooks" "$g/hooks")
done

# Hidden host paths last among the binds, so neither the cwd nor LANE_SANDBOX_RW can re-expose one. First the hidden
# subtrees: each an empty tmpfs, made read-only once the entries a lane keeps are bound back into it.
trees=()
kept=()
# keep <bind option> <path>: binds <path> back at itself and records it (unless bwrap skips it), for hide_path below.
keep() {
  case "$1" in
    --bind | --bind-try) work_bind "$1" "$2" ;;
    *) opts+=("$1" "$2" "$2") ;;
  esac
  case "$1" in *-try) [ -e "$2" ] || return 0 ;; esac
  # GNU readlink -m first; the tests also run this template on macOS, whose readlink has only -f.
  kept+=("$(readlink -m "$2" 2>/dev/null || readlink -f "$2" 2>/dev/null || printf '%s' "$2")")
}
# The ssh agent socket may live in a hidden subtree (~/.ssh).
keep_agent() {
  [ "$review" = 0 ] || return 0
  case "${SSH_AUTH_SOCK:-}" in "$1"/*) keep --ro-bind-try "$SSH_AUTH_SOCK" ;; esac
}
# runner_secret REL: whether REL (relative to the runner dir) is one of RUNNER_CREDENTIALS, globs matched.
runner_secret() {
  local p
  set -f
  for p in $RUNNER_CREDENTIALS; do
    # shellcheck disable=SC2254 # p is a glob on purpose
    case "$1" in $p) set +f && return 0 ;; esac
  done
  set +f
  return 1
}
# The runner dir: every entry that exists at start (each brief entry one by one) read-only, but what RUNNER_CREDENTIALS
# names: the control and cli sockets (sock/control, sock/cli), the runner's keys, relay key, state, outbox and bodies,
# and the lanes' tokens. One the runner makes later stays hidden in the tmpfs, so a token issued to a lane started
# after this one never shows. The lane socket's own directory is bound, not the socket file: a restarted runner unlinks
# the socket and binds a new one at the same path, which a bind of the old file would never show (the lane would dial
# the dead inode). A worker runner host's dori (the lane's `dori report`) lives in bin.
opts+=(--tmpfs "$R" --dir "$R/sock" --dir "$R/briefs")
shopt -s nullglob dotglob
for e in "$R"/*; do
  n=${e##*/}
  case "$n" in sock | briefs) continue ;; esac
  runner_secret "$n" || keep --ro-bind-try "$e"
done
for e in "$R"/briefs/*; do
  n=${e##*/}
  case "$n" in "$key.files" | "$key.out") continue ;; esac
  runner_secret "briefs/$n" || keep --ro-bind-try "$e"
done
shopt -u nullglob dotglob
keep --ro-bind-try "$R/sock/lane.d"
keep "$input_bind" "$R/briefs/$key.files"
if [ -n "${DORI_LANE_TOKEN_FILE:-}" ]; then keep --ro-bind-try "$DORI_LANE_TOKEN_FILE"; fi
# Mount points for the read-write binds below (bwrap cannot mkdir one once the tmpfs is read-only); a cwd-less lane's
# <root>/runner/lanes/<key> is in the lanes dir bound above.
opts+=(--dir "$R/briefs/$key.out")
opts+=(--remount-ro "$R")
keep "$output_bind" "$R/briefs/$key.out"
if [ "$runner_cwd" = 1 ]; then
  if [ "$review" = 1 ]; then keep --ro-bind "$C"; else keep --bind "$C"; fi
fi
trees+=("$(readlink -f "$R")")
if [ -d "$H/.ssh" ]; then
  # No ssh private key is ever readable: lanes push over https with GH_TOKEN from their environment.
  opts+=(--tmpfs "$H/.ssh")
  keep --ro-bind-try "$H/.ssh/known_hosts"
  keep --ro-bind-try "$H/.ssh/config"
  for f in "$H"/.ssh/*.pub; do
    if [ -f "$f" ]; then keep --ro-bind-try "$f"; fi
  done
  keep_agent "$H/.ssh"
  opts+=(--remount-ro "$H/.ssh")
  trees+=("$(readlink -f "$H/.ssh")")
fi
if [ "$review" = 1 ] && [ -d "$H/.config" ]; then
  opts+=(--tmpfs "$H/.config" --remount-ro "$H/.config")
  trees+=("$(readlink -f "$H/.config")")
fi
if [ -d "$T/state" ]; then
  # The state dir may hold tokens; a lane reads only the review inputs the lead hands it.
  opts+=(--tmpfs "$T/state")
  keep --ro-bind-try "$T/state/review-inputs"
  opts+=(--remount-ro "$T/state")
  trees+=("$(readlink -f "$T/state")")
fi

# Then each credential store, the hide list and review credentials. A hidden file is an empty read-only file (read from /dev/null at setup):
# a /dev/null bind on a nodev mount fails every open() with EACCES instead of reading empty.
hidden=()
hide_path() {
  [ -n "$1" ] && [ -e "$1" ] || return 0
  local r t o covered=0
  r=$(readlink -f "$1")
  # In a hidden subtree only a path at, below or above an entry bound back has a mount point, and only such a path
  # shows; the rest is hidden with the subtree. A subtree itself is hidden already.
  for t in ${trees[@]+"${trees[@]}"}; do
    case "$r" in
      "$t") return 0 ;;
      "$t"/*) covered=1 ;;
    esac
  done
  if [ "$covered" = 1 ]; then
    for o in ${kept[@]+"${kept[@]}"}; do
      case "$r/" in "$o"/*) covered=0 ;; esac
      case "$o" in "$r"/*) covered=0 ;; esac
    done
  fi
  [ "$covered" = 0 ] || return 0
  if [ -d "$r" ]; then
    opts+=(--tmpfs "$r" --remount-ro "$r")
  else
    exec {fd}</dev/null
    opts+=(--ro-bind-data "$fd" "$r")
    hidden+=("$r")
  fi
}
# hide_glob <path or glob>: hides the path, or each existing path the glob (* ? [...]) matches, dotfiles included; a
# match ending in . or .. (a pattern such as dir/.*) is never one: it names the directory itself or its parent.
hide_glob() {
  local IFS= m
  local -a ms
  case "$1" in
    *[*?[]*) ;;
    *)
      hide_path "$1"
      return 0
      ;;
  esac
  shopt -s nullglob dotglob
  ms=($1)
  shopt -u nullglob dotglob
  for m in ${ms[@]+"${ms[@]}"}; do
    case "/$m" in */. | */..) continue ;; esac
    hide_path "$m"
  done
}
# Split without globbing: a glob entry is expanded under $H by hide_glob, never against the cwd here.
set -f
creds=($CREDENTIALS)
set +f
for p in "${creds[@]}"; do hide_glob "$H/$p"; done
for p in $ROOT_CREDENTIALS; do
  hide_glob "$T/$p"
  if [ -n "$OLD" ]; then hide_glob "$OLD/$p"; fi
done
if [ -f "$T/lane-sandbox-hide" ]; then
  while IFS= read -r p || [ -n "$p" ]; do
    p=${p%%#*}
    p=$(printf '%s' "$p" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
    hide_glob "$p"
  done <"$T/lane-sandbox-hide"
fi
# herdr-core (hc): whoever reaches its control socket runs any command on the host, outside the sandbox (hc exec, hc
# run), and its state dir holds every terminal's screen and the environment the core restarts terminals with. The runner
# opens lane terminals with hc from outside the sandbox. Hidden: the core's runtime dir under $XDG_RUNTIME_DIR (and
# /run/user/<uid>, which hc uses without it), where its sockets and holder sockets live, and its state dir, each made
# here when missing so a core started after the lane cannot put a socket where it shows; then each socket HC_SOCKET,
# HC_TERMINAL_SOCKET or the hc config's socket names, with its holder sockets. The config itself is read-only above.
hc_dirs=("${XDG_STATE_HOME:-$H/.local/state}/herdr-core")
if [ "$explain" = 0 ]; then mkdir -p -m 700 "${hc_dirs[0]}"; fi
for u in "$U" "/run/user/$(id -u)"; do
  [ -d "$u" ] || continue
  case " ${hc_dirs[*]} " in *" $u/herdr-core "*) continue ;; esac
  if [ "$explain" = 0 ] && [ -w "$u" ]; then mkdir -p -m 700 "$u/herdr-core"; fi
  hc_dirs+=("$u/herdr-core")
done
for d in "${hc_dirs[@]}"; do
  [ -d "$d" ] || continue
  hide_path "$d"
  trees+=("$(readlink -f "$d")")
done
hc_socks=("${HC_SOCKET:-}" "${HC_TERMINAL_SOCKET:-}")
hc_conf=${XDG_CONFIG_HOME:-$H/.config}/herdr-core/config.toml
if [ -f "$hc_conf" ]; then
  s=$(sed -n "s/^[[:space:]]*socket[[:space:]]*=[[:space:]]*[\"']\([^\"']*\)[\"'].*/\1/p" "$hc_conf" | head -n 1)
  case "$s" in "~/"*) s=$H/${s#"~/"} ;; esac
  hc_socks+=("$s")
fi
for s in "${hc_socks[@]}"; do
  [ -n "$s" ] || continue
  hide_path "$s"
  hide_glob "${s%.sock}.holder.*.sock"
done
if [ "$review" = 1 ]; then
  hide_path "$H/.gitconfig"
  case "${SSH_AUTH_SOCK:-}" in "$H"/*) hide_path "$SSH_AUTH_SOCK" ;; esac
fi

# Private TMPDIR last, so the broad ~/.cache rw bind cannot shadow it
opts+=(--bind "$LT" "$H/.lane-tmp" --setenv TMPDIR "$H/.lane-tmp")
grant_delete "$H/.lane-tmp"
if [ "$guard" = 0 ] && [ "$explain" = 0 ]; then
  echo "lane-sandbox: warning: deletion guard is off (requires Bun and Landlock ABI 2 or later)" >&2
fi
# The guard file at its own path, read-only and after every other bind, so neither a writable bind nor a hidden
# directory above can change or cover the guard the lane's command starts through.
if [ "$guard" = 1 ]; then opts+=(--ro-bind "$guard_file" "$guard_file"); fi
# Keep the root tmpfs read-only like the old --ro-bind / / (after all mountpoints exist)
opts+=(--remount-ro /)

# --explain: the table is read off the very argv bwrap would get, so it cannot drift from the mounts.
if [ "$explain" = 1 ]; then
  policy="deletion guard is off; rw allows writes and deletes"
  if [ "$guard" = 1 ]; then policy="deletion guard is on; w allows writes but refuses deletes and renames away; rw allows both"; fi
  echo "# lane-sandbox --explain (bwrap) for lane $key in $C${profile:+ (profile $profile)}: a later line wins at and below its path; $policy"
  i=0
  while [ "$i" -lt "${#opts[@]}" ]; do
    o=${opts[$i]}
    case "$o" in
      --bind | --bind-try | --ro-bind | --ro-bind-try | --ro-bind-data | --symlink | --setenv)
        a=${opts[$((i + 1))]}
        b=${opts[$((i + 2))]}
        i=$((i + 3))
        case "$o" in --bind-try | --ro-bind-try) [ -e "$a" ] || continue ;; esac
        case "$o" in
          --bind | --bind-try)
            m=rw
            if [ "$guard" = 1 ]; then
              m=w
              for p in "${deletable[@]}"; do
                case "$b/" in "$p"/*) m=rw; break ;; esac
              done
            fi
            echo "$m $b"
            # Nested home exceptions have no bind of their own. Show them before any later read-only or hidden rows.
            if [ "$m" = w ] && [ "$b" = "$H/.local" ]; then
              for p in "${deletable[@]}"; do
                if [ "$p" = "$H/.local/state/claude" ]; then echo "rw $p"; fi
              done
            fi
            ;;
          --ro-bind | --ro-bind-try) if [ "$a" = /dev/null ]; then echo "hide $b"; else echo "ro $b"; fi ;;
          --ro-bind-data)
            m=ro
            for h in ${hidden[@]+"${hidden[@]}"}; do
              if [ "$h" = "$b" ]; then m=hide && break; fi
            done
            echo "$m $b"
            ;;
        esac
        ;;
      --tmpfs)
        a=${opts[$((i + 1))]}
        i=$((i + 2))
        # A tmpfs made read-only later (other than the root) hides its path; the entries bound back show on later lines.
        ro=0
        if [ "$a" != / ]; then
          for ((j = i; j + 1 < ${#opts[@]}; j++)); do
            if [ "${opts[$j]}" = --remount-ro ] && [ "${opts[$((j + 1))]}" = "$a" ]; then ro=1 && break; fi
          done
        fi
        if [ "$ro" = 1 ]; then echo "hide $a"; else echo "empty $a"; fi
        ;;
      --unshare-pid | --die-with-parent) i=$((i + 1)) ;;
      *) i=$((i + 2)) ;;
    esac
  done
  exit 0
fi

# The guard confines deletes to the grants, then execs the command (see guard_source above).
if [ "$guard" = 1 ]; then set -- "$bun" "$guard_file" "${deletable[@]}" -- "$@"; fi
exec bwrap "${opts[@]}" -- "$@"
