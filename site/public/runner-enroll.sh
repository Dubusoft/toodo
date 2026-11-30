#!/bin/sh
# Makes this computer a Dori runner of a Toodo server it may not be able to reach: the command Settings > Machines &
# accounts > Add a computer shows downloads this script from toodo.dev with DORI_HOST (the server's relay host id),
# DORI_LABEL, DORI_CODE and DORI_FINGERPRINT in its environment. It finds or downloads bun, runs the relay client
# (runner-relay.js, built from host/src/relay/enroll-proxy.ts) that opens a session to DORI_HOST through the relay and
# serves the server's /runner-enroll/ routes on loopback, and runs the server's own bootstrap against it: the session
# is encrypted end to end and proves the server holds DORI_HOST, and that bootstrap checks the installer pins
# DORI_FINGERPRINT. DORI_RELAY and DORI_SITE override wss://relay.toodo.dev and https://toodo.dev.
set -u
umask 077
if [ -z "${DORI_HOST:-}" ]; then
  echo "Missing DORI_HOST: copy the whole command from the Toodo web app again." >&2
  exit 1
fi
RELAY=${DORI_RELAY:-wss://relay.toodo.dev}
SITE=${DORI_SITE:-https://toodo.dev}
R="$HOME/.dori/runner"

# bun from PATH or the places the runner installer looks, else the latest release into ~/.dori/runner/bun, where the
# installer finds it again.
BUN=$(command -v bun 2>/dev/null) || BUN=
if [ -z "$BUN" ]; then
  for B in "$R/bun/bun" /opt/homebrew/bin/bun /usr/local/bin/bun "$HOME/.bun/bin/bun"; do
    if [ -x "$B" ]; then BUN=$B; break; fi
  done
fi
if [ -z "$BUN" ]; then
  case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) echo "This system cannot take a runner: Linux and macOS can (Windows takes the PowerShell command)." >&2; exit 4 ;; esac
  case "$(uname -m)" in arm64|aarch64) A=aarch64 ;; x86_64|amd64) A=x64 ;; *) echo "No bun build for $(uname -m)." >&2; exit 3 ;; esac
  echo "Downloading bun ..."
  mkdir -p "$R/bun" && chmod 700 "$HOME/.dori" "$R" "$R/bun" || exit 3
  D=$(mktemp -d "$R/bun-download.XXXXXX") || exit 3
  if curl -fsSL -o "$D/bun.zip" "https://github.com/oven-sh/bun/releases/latest/download/bun-$OS-$A.zip" \
    && unzip -q "$D/bun.zip" -d "$D" && mv -f "$D/bun-$OS-$A/bun" "$R/bun/bun" && chmod 700 "$R/bun/bun"; then
    BUN="$R/bun/bun"
  fi
  rm -rf "$D"
  if [ -z "$BUN" ]; then echo "Could not download bun (curl and unzip are needed)." >&2; exit 3; fi
fi
"$BUN" --version >/dev/null 2>&1 || { echo "$BUN does not run." >&2; exit 3; }

T=$(mktemp -d) || exit 1
PROXY=
cleanup() {
  [ -n "$PROXY" ] && kill "$PROXY" 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

curl -fsSL -o "$T/runner-relay.js" "$SITE/runner-relay.js" || { echo "Could not download the relay client from $SITE." >&2; exit 1; }
"$BUN" "$T/runner-relay.js" "$DORI_HOST" --relay "$RELAY" >"$T/proxy" 2>"$T/proxy.err" </dev/null &
PROXY=$!
S=
N=0
while [ "$N" -lt 150 ]; do
  S=$(sed -n 's/^ENROLL_PROXY //p' "$T/proxy")
  [ -n "$S" ] && break
  kill -0 "$PROXY" 2>/dev/null || break
  N=$((N + 1))
  sleep 0.2
done
if [ -z "$S" ]; then
  cat "$T/proxy.err" >&2
  echo "Could not reach the Toodo server through the relay: check that it is running with remote access on, then make a new command in the web app." >&2
  exit 1
fi
curl -fsS -o "$T/enroll.sh" "$S/runner-enroll/install.sh" || { echo "The Toodo server did not send its bootstrap through the relay." >&2; exit 1; }
# The server's bootstrap reads DORI_LABEL, DORI_CODE and DORI_FINGERPRINT from the environment; on Linux the runner
# installer takes bun from PATH.
PATH="$(dirname "$BUN"):$PATH" DORI_SERVER="$S" DORI_VIA="the relay (toodo.dev)" sh "$T/enroll.sh"
