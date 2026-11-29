#!/usr/bin/env bash
# Installs Toodo for the current user from a GitHub release and runs it as a service:
#   curl -fsSL https://github.com/Dubusoft/toodo/releases/latest/download/install.sh | bash
# To read the script before it runs:
#   curl -fsSLO https://github.com/Dubusoft/toodo/releases/latest/download/install.sh
#   less install.sh && bash install.sh
# It downloads toodo-v<version>-<platform>.tar.gz of the release with its .sha256, checks
# the checksum, and runs `toodo init` from it, which copies the release to
# ~/.local/lib/toodo and starts it as a systemd user service (Linux) or a launchd agent
# (macOS); ~/.local/bin/toodo links to it. Arguments after the script's own options go to
# `toodo init` (--port, --listen, --data-dir, --no-service, --no-mcp). Running it again
# updates Toodo and keeps the data. Supported: Linux x86_64 and aarch64 (glibc or musl),
# macOS x86_64 and arm64.
#
# It also sets up Dori, Toodo's executor (`toodo init --with-dori`: bun, hc, and omo from
# their own installers, omo connected to this server over MCP). On a terminal it asks first,
# Enter meaning yes; without one a first install sets Dori up and an update keeps the
# previous choice. --with-dori and --without-dori answer for it.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: install.sh [--version latest|vX.Y.Z[-dev.N]] [--from-file TARBALL]
                  [--with-dori | --without-dori] [toodo init options]

  --version VER       the release to install (default latest, the newest stable release)
  --from-file TARBALL install a packaged release asset (TARBALL.sha256 beside it) instead
                      of downloading one, for testing scripts/package-release.sh output
  --with-dori         also set up Dori, Toodo's executor, with bun, hc, and omo (needs git)
  --without-dori      install Toodo alone; Settings > Set up Dori tells how to add Dori later
                      (without either, a terminal is asked, Enter meaning yes)
  toodo init options  --port N, --listen HOST:PORT, --data-dir DIR, --no-service, --no-mcp
EOF
}

release_url=${TOODO_RELEASE_URL:-https://github.com/Dubusoft/toodo/releases}
version=latest
from_file=
dori=
init_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      version=$2
      shift 2
      ;;
    --version=*)
      version=${1#--version=}
      shift
      ;;
    --from-file)
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      from_file=$2
      shift 2
      ;;
    --with-dori | --without-dori)
      dori=$1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      init_args+=("$1")
      shift
      ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

if [ "$version" != latest ] && ! [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-dev\.[0-9]+)?$ ]]; then
  die "--version takes latest, vX.Y.Z, or vX.Y.Z-dev.N, got '$version'"
fi

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "Toodo runs on Linux and macOS, not $(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  aarch64 | arm64) arch=aarch64 ;;
  *) die "Toodo runs on x86_64 and aarch64, not $(uname -m)" ;;
esac
platform=$os-$arch
if [ "$os" = linux ] && { ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; }; then
  platform=$platform-musl
fi

missing=()
for tool in curl tar; do
  command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
done
if command -v sha256sum >/dev/null 2>&1; then
  sha256=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  sha256=(shasum -a 256)
else
  missing+=(sha256sum)
fi
[ "${#missing[@]}" -eq 0 ] || die "missing on PATH: ${missing[*]}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [ -n "$from_file" ]; then
  asset=$(basename "$from_file")
  [[ $asset =~ ^toodo-(v[0-9]+\.[0-9]+\.[0-9]+(-dev\.[0-9]+)?)-$platform\.tar\.gz$ ]] \
    || die "--from-file expects toodo-vX.Y.Z[-dev.N]-$platform.tar.gz, got $asset"
  tag=${BASH_REMATCH[1]}
  log "Using $from_file"
  cp "$from_file" "$from_file.sha256" "$work/" || die "need $from_file and $from_file.sha256"
else
  tag=$version
  if [ "$tag" = latest ]; then
    # GitHub redirects releases/latest to releases/tag/<tag> of the newest stable release.
    latest_url=$(curl -fsSL --retry 3 -o /dev/null -w '%{url_effective}' "$release_url/latest") \
      || die "could not look up the latest release at $release_url"
    tag=${latest_url##*/}
    [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not find the latest release (got $latest_url)"
  fi
  asset=toodo-$tag-$platform.tar.gz
  log "Downloading $asset"
  for file in "$asset" "$asset.sha256"; do
    curl -fsSL --retry 3 -o "$work/$file" "$release_url/download/$tag/$file" \
      || die "could not download $file of release $tag (releases before 2.0.0 carry no $platform asset)"
  done
fi

log "Checking the SHA-256 of $asset"
(cd "$work" && "${sha256[@]}" -c "$asset.sha256" >/dev/null) || die "SHA-256 mismatch for $asset; nothing was installed"
mkdir "$work/unpacked"
tar -xzf "$work/$asset" -C "$work/unpacked"
toodo=$work/unpacked/bin/toodo
reported=$("$toodo" --version) || die "the downloaded toodo does not run on this machine"
[ "$reported" = "toodo ${tag#v}" ] || die "$asset contains '$reported', expected toodo ${tag#v}"

# Piped into bash, stdin is this script: the question is asked on the terminal, if there is one.
if [ -z "$dori" ]; then
  install_json=${XDG_CONFIG_HOME:-$HOME/.config}/toodo/install.json
  if grep -q '"dori"' "$install_json" 2>/dev/null; then
    dori=--with-dori
  elif { : </dev/tty; } 2>/dev/null; then
    printf 'Also install Dori, the agent that runs your tasks? It installs bun, hc, and omo too. [Y/n] ' >/dev/tty
    read -r answer </dev/tty || answer=
    case "$answer" in
      [nN]*) dori=--without-dori ;;
      *) dori=--with-dori ;;
    esac
  elif ! [ -e "$install_json" ]; then
    dori=--with-dori
  fi
fi

"$toodo" init ${dori:+"$dori"} ${init_args[@]+"${init_args[@]}"}

bin_dir=$HOME/.local/bin
mkdir -p "$bin_dir"
if [ -e "$bin_dir/toodo" ] && ! [ -L "$bin_dir/toodo" ]; then
  log "$bin_dir/toodo is not a link this script made; left it as it is"
else
  ln -sfn "$HOME/.local/lib/toodo/bin/toodo" "$bin_dir/toodo"
fi
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) log "Add $bin_dir to PATH to run toodo (toodo status, toodo stop, toodo init to update)" ;;
esac
