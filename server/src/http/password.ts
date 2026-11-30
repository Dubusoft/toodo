// The server password: another way to approve a new device than the sign-in command, for a browser that
// reaches this server directly from elsewhere. It is set only on the server's machine (`toodo password`
// writes `web-password` in the data directory), so a device token can no more mint access through it than
// through the command; a right password registers a device as an approved command does, with its own token.
// Only an argon2id hash is kept. The server reads the file on every attempt, so setting, changing, or
// removing the password takes effect without a restart.

import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** The file in the data directory that holds the hash of the server password. */
export const WEB_PASSWORD_FILE = "web-password";

/** The shortest password accepted, in characters: it is guessed online only, behind the attempt limits, so
 * length rather than character classes is what keeps it out of reach. */
export const MIN_PASSWORD_LENGTH = 12;

/** The longest password accepted, in characters, which bounds the work of hashing what a stranger sends. */
export const MAX_PASSWORD_LENGTH = 256;

/** argon2id at OWASP's baseline (19 MiB, 2 passes): the global attempt limit keeps few hashes running at once. */
const HASH = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const;

/** Why `password` cannot be the server password, or `null` when it can. */
export function passwordProblem(password: string): string | null {
  const length = [...password].length;
  if (length < MIN_PASSWORD_LENGTH) return `the password must be at least ${MIN_PASSWORD_LENGTH} characters long`;
  if (length > MAX_PASSWORD_LENGTH) return `the password must be at most ${MAX_PASSWORD_LENGTH} characters long`;
  return null;
}

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, HASH);
}

/** Whether `password` matches `hash`; a hash that is not one throws, as the file was written by hand. */
export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

/** The hash in `path`, or `null` while no password is set. */
export function readPasswordHash(path: string): string | null {
  let hash: string;
  try {
    hash = readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return hash === "" ? null : hash;
}

/** Sets the password whose hash is `hash`: written beside `path` readable by the owner only, then moved over
 * it, so the server never reads half a hash. */
export function writePasswordHash(path: string, hash: string): void {
  const staged = `${path}.new`;
  rmSync(staged, { force: true });
  writeFileSync(staged, `${hash}\n`, { flag: "wx", mode: 0o600 });
  chmodSync(staged, 0o600);
  renameSync(staged, path);
}

/** Turns password sign-in off; whether a password was set. */
export function removePassword(path: string): boolean {
  try {
    rmSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
