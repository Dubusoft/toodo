#!/bin/sh
# Makes this computer a Dori runner of the Toodo server it was downloaded from. The command Settings > Machines &
# accounts > Add a computer shows runs it with DORI_SERVER, DORI_LABEL, DORI_CODE (one-time, 10 minutes) and
# DORI_FINGERPRINT (the supervisor key) in its environment (runner/paste-enroll.ts). DORI_ADDRESS, when set, is this
# computer's private IP the supervisor dials; otherwise the script finds it (address below).
set -u
umask 077
for V in DORI_SERVER DORI_LABEL DORI_CODE DORI_FINGERPRINT; do
  eval "X=\${$V:-}"
  if [ -z "$X" ]; then printf 'Missing %s: copy the whole command from the Toodo web app again.\n' "$V" >&2; exit 1; fi
done
S=${DORI_SERVER%/}
if command -v sha256sum >/dev/null 2>&1; then SUM="sha256sum"
elif command -v shasum >/dev/null 2>&1; then SUM="shasum -a 256"
else echo "Neither sha256sum nor shasum is installed here." >&2; exit 1; fi
TOKEN=$(printf '@TOKEN_TAG@\n%s\n%s' "$DORI_LABEL" "$DORI_CODE" | $SUM | cut -d' ' -f1)
unset DORI_CODE
# private <ip>: true for an IPv4 address on a private network the supervisor dials runners on (runner/ws-transport.ts).
private() {
  case "$1" in
    10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
  esac
  return 1
}

# This computer's address for the supervisor: the one it reaches the server from when the server is on a private
# network too, else its Tailscale address, else that same source address or its first private one.
address() {
  H=$(printf '%s\n' "$S" | sed -e 's#^[A-Za-z]*://##' -e 's#[/?].*##' -e 's#:[0-9]*$##')
  DEST=
  SRC=
  ALL=
  if command -v ip >/dev/null 2>&1; then
    case "$H" in
      *[!0-9.]*) DEST=$(getent ahostsv4 "$H" 2>/dev/null | awk 'NR == 1 { print $1 }') ;;
      *) DEST=$H ;;
    esac
    [ -n "$DEST" ] && SRC=$(ip -4 route get "$DEST" 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
    ALL=$(ip -4 -o addr show 2>/dev/null | awk '{ print $4 }' | cut -d/ -f1)
  elif command -v route >/dev/null 2>&1; then
    R=$(route -n get "$H" 2>/dev/null)
    DEST=$(printf '%s\n' "$R" | sed -n 's/^ *route to: *//p' | head -n 1)
    IF=$(printf '%s\n' "$R" | sed -n 's/^ *interface: *//p' | head -n 1)
    [ -n "$IF" ] && SRC=$(ifconfig "$IF" 2>/dev/null | awk '$1 == "inet" { print $2; exit }')
    ALL=$(ifconfig 2>/dev/null | awk '$1 == "inet" { print $2 }')
  fi
  if private "$DEST" && private "$SRC"; then echo "$SRC"; return; fi
  for A in $ALL; do
    case "$A" in 100.*) private "$A" && { echo "$A"; return; } ;; esac
  done
  if private "$SRC"; then echo "$SRC"; return; fi
  for A in $ALL; do private "$A" && { echo "$A"; return; }; done
}

ADDR=${DORI_ADDRESS:-$(address)}
if [ -z "$ADDR" ]; then
  echo "This computer has no address on the LAN or Tailscale: join the server's network or Tailscale, or put DORI_ADDRESS=<its private IP> before sh, and run the command again." >&2
  exit 1
fi
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
trap 'exit 130' INT TERM

# get <out file> <curl args...>: true on HTTP 200, else the server's answer is printed.
get() {
  O=$1
  shift
  C=$(curl -sS -o "$O" -w '%{http_code}' -H "X-Dori-Enroll: $TOKEN" "$@") || { echo "Could not reach $S." >&2; return 1; }
  [ "$C" = 200 ] && return 0
  printf 'The Toodo server answered HTTP %s: %s\n' "$C" "$(head -c 400 "$O" 2>/dev/null)" >&2
  return 1
}

fetch() {
  get "$T/install.sh" "$S/runner-enroll/script?label=$DORI_LABEL&shell=posix&address=$ADDR" || exit 1
  if ! grep -qxF "F='$DORI_FINGERPRINT'" "$T/install.sh"; then
    echo "The downloaded installer does not pin the supervisor key from the command; stopping." >&2
    exit 1
  fi
}

# One install pass, its output shown as it runs (the enrollment request line kept back) and saved; its exit code in E.
pass() {
  { sh "$T/install.sh"; echo $? > "$T/code"; } 2>&1 | tee "$T/out" | grep -v '^RUNNER_ENROLL_REQUEST '
  E=$(cat "$T/code")
}

echo "Installing the Dori runner $DORI_LABEL from $S; the supervisor reaches it at $ADDR (DORI_ADDRESS=<ip> before sh picks another) ..."
fetch
pass
if [ "$E" = 9 ]; then
  REQ=$(sed -n 's/^RUNNER_ENROLL_REQUEST //p' "$T/out" | tail -n 1)
  get "$T/answer" -X POST -H 'content-type: text/plain' --data-binary "$REQ" "$S/runner-enroll/exchange?label=$DORI_LABEL" || exit 5
  echo "The supervisor accepted this computer. Finishing the install ..."
  fetch
  pass
fi
case "$E" in
  0) echo "Done: $DORI_LABEL is a Dori runner. It shows as connected in Settings > Machines & accounts once the server reaches it over the LAN or Tailscale." ;;
  3) echo "No usable bun: on Linux, install bun (https://bun.sh) so it is on the PATH, then make a new command in the web app." >&2 ;;
  4) echo "This system cannot take a runner: Linux and macOS can (Windows takes the PowerShell command)." >&2 ;;
  5) echo "The enrollment was refused: make a new command in the web app and run it within 10 minutes." >&2 ;;
  6) echo "The service manager (systemd or launchd) refused the runner service; see the lines above." >&2 ;;
  7) echo "hc is not on your login PATH: install it (curl -fsSL @HC_INSTALL_URL@ | sh), open a new terminal, then make a new command in the web app." >&2 ;;
  8) echo "This is a POSIX shell on Windows: run the PowerShell command from the web app instead." >&2 ;;
  *) echo "The install failed with exit code $E; see the lines above." >&2 ;;
esac
exit "$E"
