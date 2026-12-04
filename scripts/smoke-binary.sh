#!/usr/bin/env bash
# Starts `BINARY serve` of scripts/build-binary.sh against a throwaway home and data directory
# and passes once the host prints HOST_LISTENING. Every module the host loads by URL (Dori's
# config and secret editors) is imported before that line, so a binary that leaves one out of
# its bundle fails here instead of on the servers that update to it. The supervisor Worker and
# the relay stay off: the binary is run on its own, without the release's dori-src/.
# BINARY must be able to run on this machine.
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "Usage: scripts/smoke-binary.sh BINARY" >&2
  exit 2
fi
binary=$1
timeout_s=${SMOKE_TIMEOUT:-30}

home=$(mktemp -d)
log=$home/serve.log
pid=
cleanup() {
  # Stopping our own child must not change the script's exit status: `wait` returns the child's
  # signal status (143), which errexit would turn into the script's.
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$home"
}
trap cleanup EXIT

HOME=$home XDG_CONFIG_HOME=$home/.config XDG_DATA_HOME=$home/.local/share \
  TOODO_DATA_DIR=$home/data TOODO_LISTEN=127.0.0.1:0 TOODO_SUPERVISOR=off TOODO_RELAY=off \
  "$binary" serve >"$log" 2>&1 &
pid=$!

for _ in $(seq $((timeout_s * 10))); do
  if grep -q '^HOST_LISTENING ' "$log"; then
    echo "smoke: $binary serve is listening"
    exit 0
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" && code=0 || code=$?
    pid=
    echo "error: $binary serve exited with code $code before listening:" >&2
    cat "$log" >&2
    exit 1
  fi
  sleep 0.1
done
echo "error: $binary serve did not listen within ${timeout_s}s:" >&2
cat "$log" >&2
exit 1
