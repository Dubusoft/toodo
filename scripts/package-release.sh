#!/usr/bin/env bash
# Packages a `toodo` binary of scripts/build-binary.sh as the release asset of one platform:
#   OUT_DIR/toodo-v<version>-<platform>.tar.gz          bin/toodo, the web app as web/, Dori's
#                                                       source as dori-src/ (scripts/stage-dori.ts),
#                                                       and LICENSE and NOTICE.md (Dori's notice)
#   OUT_DIR/toodo-v<version>-<platform>.tar.gz.sha256   `sha256sum` line for it
# For windows-x86_64 the asset is a .zip with bin/toodo.exe instead, the same other files,
# and its .zip.sha256.
# WEB_DIR is the web build (`npm run build` writes dist-web). PLATFORM is the one the binary
# was built for (see scripts/build-binary.sh). The version comes from `toodo --version`, or
# from $TOODO_VERSION when it is set (for a binary of another platform, which cannot run
# here; a Windows binary always needs it). Prints the asset path. scripts/install.sh and the
# npm package install these assets.
set -euo pipefail

if [ $# -ne 4 ]; then
  echo "Usage: scripts/package-release.sh BINARY WEB_DIR OUT_DIR PLATFORM" >&2
  exit 2
fi
binary=$1
web_dir=$2
out_dir=$3
platform=$4
case "$platform" in
  linux-x86_64 | linux-aarch64 | linux-x86_64-musl | linux-aarch64-musl | darwin-x86_64 | darwin-aarch64)
    exe=toodo
    ext=tar.gz
    ;;
  windows-x86_64)
    exe=toodo.exe
    ext=zip
    ;;
  *) echo "error: unknown platform '$platform'" >&2; exit 2 ;;
esac

root=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$binary" ] && { [ "$ext" = zip ] || [ -x "$binary" ]; } || { echo "error: $binary is not an executable" >&2; exit 1; }
[ -f "$web_dir/index.html" ] || { echo "error: $web_dir has no index.html; run npm run build" >&2; exit 1; }
[ -f "$web_dir/sw.js" ] || { echo "error: $web_dir is not a web build (no sw.js); run npm run build" >&2; exit 1; }
semver='[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?'
if [ -n "${TOODO_VERSION:-}" ]; then
  [[ $TOODO_VERSION =~ ^$semver$ ]] || { echo "error: TOODO_VERSION '$TOODO_VERSION' is not a version" >&2; exit 1; }
  version=$TOODO_VERSION
elif [ "$ext" = zip ]; then
  echo "error: set TOODO_VERSION to package a Windows binary, which cannot run here" >&2
  exit 1
else
  version_line=$("$binary" --version)
  [[ $version_line =~ ^toodo\ ($semver)$ ]] || { echo "error: $binary --version printed '$version_line'" >&2; exit 1; }
  version=${BASH_REMATCH[1]}
fi

name=toodo-v$version-$platform
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/bin" "$out_dir"
cp "$binary" "$stage/bin/$exe"
chmod 755 "$stage/bin/$exe"
cp -R "$web_dir" "$stage/web"
cp "$root/LICENSE" "$stage/LICENSE"
cp "$root/dori/NOTICE.md" "$stage/NOTICE.md"
bun "$root/scripts/stage-dori.ts" "$stage/dori-src" >/dev/null
asset=$name.$ext
if [ "$ext" = zip ]; then
  # -X leaves out owners and other extra attributes, which Windows has no use for.
  out_abs=$(cd "$out_dir" && pwd)
  rm -f "$out_abs/$asset"
  (cd "$stage" && zip -qrX "$out_abs/$asset" bin web dori-src LICENSE NOTICE.md)
else
  if tar --version 2>/dev/null | grep 'GNU tar' >/dev/null; then
    owner=(--owner=0 --group=0 --numeric-owner)
  else
    owner=(--uid 0 --gid 0)
  fi
  tar -C "$stage" -czf "$out_dir/$asset" "${owner[@]}" bin web dori-src LICENSE NOTICE.md
fi
if command -v sha256sum >/dev/null 2>&1; then
  sha256=(sha256sum)
else
  sha256=(shasum -a 256)
fi
(cd "$out_dir" && "${sha256[@]}" "$asset" >"$asset.sha256")
echo "$out_dir/$asset"
