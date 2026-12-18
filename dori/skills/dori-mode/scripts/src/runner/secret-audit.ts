import { appendFileSync, renameSync, statSync } from "node:fs";

/**
 * One lane secret use as the runner's audit trail records it (`<runnerDir>/logs/secret-audit.jsonl`): who asked, for
 * what, and whether it was allowed. Names of secrets may appear; a value never does.
 */
export type SecretUse = {
  readonly lane: string;
  /** `exec` is `dori secret exec`, `grant` is `dori secret names|env`, `run` is `dori secret run <op>` / `dori host <op>`. */
  readonly verb: "exec" | "grant" | "run";
  /** The exec program's basename or the run op, when the request named a valid one. */
  readonly target?: string;
  readonly allowed: boolean;
  /** The refusal code replied to the lane. */
  readonly code?: string;
  /** The secret names granted (sorted). */
  readonly names?: readonly string[];
  /** The exit code of an allowed run. */
  readonly exitCode?: number;
};

export type SecretAuditDeps = {
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** The size past which the file moves to `<path>.1` before the next append; default 1 MiB. */
  readonly maxBytes?: number;
};

export const SECRET_AUDIT_FILE = "secret-audit.jsonl";
const DEFAULT_MAX_BYTES = 1024 * 1024;

const sizeOf = (path: string): number => {
  try { return statSync(path).size; } catch { return 0; }
};

/**
 * The audit writer for `path`: each call appends one JSON line `{at, ...use}` (`at` ISO-8601 UTC), creating the file 0600.
 * A file past `maxBytes` is renamed to `<path>.1` (replacing an older one) first, so the trail stays bounded. A failure
 * logs `RUNNER_SECRET_AUDIT_FAILED <message>` and never throws, so the lane's request goes on.
 */
export const secretAuditFile = (path: string, deps: SecretAuditDeps): ((use: SecretUse) => void) => {
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
  return (use) => {
    try {
      if (sizeOf(path) > maxBytes) renameSync(path, `${path}.1`);
      appendFileSync(path, `${JSON.stringify({ at: new Date(deps.now()).toISOString(), ...use })}\n`, { mode: 0o600 });
    } catch (error) {
      deps.log(`RUNNER_SECRET_AUDIT_FAILED ${error instanceof Error ? error.message : String(error)}`);
    }
  };
};
