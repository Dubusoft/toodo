#!/usr/bin/env bash
# The install command toodo.dev shows:
#   curl -fsSL https://toodo.dev/install.sh | bash
#   curl -fsSL https://toodo.dev/install.sh | bash -s -- --link CODE   (the account page's, which also links the machine)
# Runs the install script of the newest Toodo 2 release (scripts/install.sh in the repository) with these arguments.
# Toodo 2 is on the dev channel until its release, so the newest one may be a pre-release.
set -euo pipefail

main() {
  local repo=Dubusoft/toodo tag
  tag=$(curl -fsSL --retry 3 "https://api.github.com/repos/$repo/releases?per_page=30" \
    | grep -o '"tag_name": *"v2[^"]*"' | head -1 | cut -d'"' -f4) || true
  [ -n "$tag" ] || { printf 'error: could not find a Toodo 2 release of %s\n' "$repo" >&2; exit 1; }
  curl -fsSL --retry 3 "https://github.com/$repo/releases/download/$tag/install.sh" | bash -s -- --version "$tag" "$@"
}

# The whole script is read before main runs, so a download cut short runs nothing.
main "$@"
