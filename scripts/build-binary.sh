#!/usr/bin/env bash
# Compiles the `toodo` binary of a release for one platform with `bun build --compile`:
#   OUT_DIR/toodo   host/src/bin.ts with the core, remote access, and Dori's config editor,
#                   which the host loads by URL, so it is added as an entry point of its own
# PLATFORM names the target as the release assets do: linux-x86_64, linux-aarch64,
# linux-x86_64-musl, linux-aarch64-musl, darwin-x86_64, or darwin-aarch64. The version is
# the one in package.json, or $TOODO_VERSION when it is set (the dev channel's version).
# Needs `npm ci` at the root and `bun install` in dori/skills/dori-mode/scripts first.
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "Usage: scripts/build-binary.sh PLATFORM OUT_DIR" >&2
  exit 2
fi
platform=$1
out_dir=$2
case "$platform" in
  # The baseline builds run on x86_64 CPUs without AVX2 too.
  linux-x86_64) target=bun-linux-x64-baseline ;;
  linux-aarch64) target=bun-linux-arm64 ;;
  linux-x86_64-musl) target=bun-linux-x64-musl-baseline ;;
  linux-aarch64-musl) target=bun-linux-arm64-musl ;;
  darwin-x86_64) target=bun-darwin-x64-baseline ;;
  darwin-aarch64) target=bun-darwin-arm64 ;;
  *) echo "error: unknown platform '$platform'" >&2; exit 2 ;;
esac

root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$out_dir"
defines=()
if [ -n "${TOODO_VERSION:-}" ]; then
  defines=(--define "process.env.TOODO_VERSION=\"$TOODO_VERSION\"")
fi
# The entry points are given from the root, so the extra one keeps its path from the root
# inside the binary, where host/src/main.ts looks for it.
cd "$root"
bun build --compile --target="$target" ${defines[@]+"${defines[@]}"} \
  host/src/bin.ts dori/skills/dori-mode/scripts/src/config-edit.ts \
  --outfile "$out_dir/toodo"
