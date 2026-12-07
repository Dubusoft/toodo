#!/usr/bin/env bash
# The install command toodo.dev shows:
#   curl -fsSL https://toodo.dev/install.sh | bash
#   curl -fsSL https://toodo.dev/install.sh | bash -s -- --link CODE   (the account page's, which also links the machine)
# Runs the install script of the newest stable Toodo release (scripts/install.sh in the repository) with these arguments.
set -euo pipefail

main() {
  curl -fsSL --retry 3 "https://github.com/Dubusoft/toodo/releases/latest/download/install.sh" | bash -s -- "$@"
}

# The whole script is read before main runs, so a download cut short runs nothing.
main "$@"
