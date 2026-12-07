import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CommandResults, SupervisorCommandBodies } from "./protocol.ts";

/** The bundle every runner service starts (`<runnerDir>/bin/dori.js`: the systemd unit, the launchd plist, runner-task.ps1). */
export const RUNNER_BUNDLE = "dori.js";
const PART_SUFFIX = ".part";
const SHA256 = /^[0-9a-f]{64}$/;

type UpgradePart = Omit<SupervisorCommandBodies["runner.upgrade"], "cmdId">;

/**
 * One `runner.upgrade` part on the runner: offset 0 starts `<binDir>/dori.js.<sha256>.part` afresh (dropping any other
 * staged bundle), every later part must continue it exactly. Once all `total` bytes are in and hash to `sha256`, the
 * file replaces `<binDir>/dori.js`; the running process keeps the bundle it loaded until it exits.
 */
export const stageBundlePart = (binDir: string, part: UpgradePart): CommandResults["runner.upgrade"] => {
  if (!SHA256.test(part.sha256)) throw new Error("runner.upgrade sha256 is not 64 lowercase hex digits");
  if (!Number.isSafeInteger(part.total) || part.total <= 0 || !Number.isSafeInteger(part.offset) || part.offset < 0 || part.offset >= part.total) {
    throw new Error(`runner.upgrade part at ${part.offset} of ${part.total} bytes is out of range`);
  }
  const staged = join(binDir, `${RUNNER_BUNDLE}.${part.sha256}${PART_SUFFIX}`);
  const bytes = Buffer.from(part.data, "base64");
  if (part.offset === 0) {
    for (const name of readdirSync(binDir)) {
      if (name.startsWith(`${RUNNER_BUNDLE}.`) && name.endsWith(PART_SUFFIX)) rmSync(join(binDir, name), { force: true });
    }
    writeFileSync(staged, bytes, { mode: 0o600 });
  } else {
    const held = existsSync(staged) ? statSync(staged).size : 0;
    if (held !== part.offset) throw new Error(`runner.upgrade part at ${part.offset} but ${held} bytes are staged; send the bundle again from 0`);
    appendFileSync(staged, bytes);
  }
  const received = statSync(staged).size;
  if (received < part.total) return { received, installed: false };
  const digest = createHash("sha256").update(readFileSync(staged)).digest("hex");
  if (received !== part.total || digest !== part.sha256) {
    rmSync(staged, { force: true });
    throw new Error(`runner.upgrade got ${received} bytes hashing to ${digest}, not ${part.total} bytes hashing to ${part.sha256}`);
  }
  renameSync(staged, join(binDir, RUNNER_BUNDLE));
  return { received, installed: true };
};
