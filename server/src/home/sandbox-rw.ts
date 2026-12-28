// The paths a lane sandbox opens read-write whatever the lane, which the Toodo root must stay clear of (root.ts
// refuses a root that is one of them, sits under one, or contains one). A root under a read-write path would be
// writable from every lane: on Linux the root's read-only bind could be undone by a later read-write bind of the
// path, and on macOS `allow file-write*` for these paths comes after the denials that protect the root.
//
// Keep these lists in step with the read-write binds of dori/skills/dori-mode/scripts/templates/lane-sandbox.sh and the
// `w` rules of lane-sandbox-macos.sh: root.test.ts fails when a template opens a home path missing here.

/** Paths under the home directory, relative to it. `.lane-tmp` is where the Linux sandbox mounts a lane's TMPDIR. */
export const HOME_RW_PATHS: readonly string[] = [
  ".omo",
  ".cache",
  ".npm",
  ".bun/install/cache",
  ".cargo/registry",
  ".cargo/git",
  ".lane-tmp",
  ".local/state/claude",
  "Library/Caches",
  "Library/Developer",
];

/**
 * Absolute paths. `/var/folders` holds macOS's per-user temp and cache dirs (DARWIN_USER_TEMP_DIR and
 * DARWIN_USER_CACHE_DIR), which the macOS sandbox opens; `$TMPDIR` is added from the environment at resolution.
 * The macOS sandbox opens `/var/tmp` because macOS `/bin/sh` writes here-documents there.
 */
export const ABSOLUTE_RW_PATHS: readonly string[] = ["/tmp", "/var/tmp", "/var/folders"];
