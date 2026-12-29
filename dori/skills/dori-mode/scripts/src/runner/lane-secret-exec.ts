import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable, Writable } from "node:stream";
import { SECRET_NAME } from "../secret-name.ts";
import { secretOutputMask } from "./secret-output-mask.ts";

export const SECRET_NAMES_ENV = "DORI_SECRET_NAMES";

export type ExecGrant = {
  readonly values: Readonly<Record<string, string>>;
  readonly revoked: readonly string[];
};

const forward = async (source: Readable, target: Writable, mask: ReturnType<typeof secretOutputMask>): Promise<void> => {
  for await (const chunk of mask(source)) {
    await new Promise<void>((resolve, reject) => {
      target.write(chunk, (error) => { if (error) reject(error); else resolve(); });
    });
  }
};

/** Runs directly in the lane's cwd, with the grant confined to the child's environment. */
export const laneSecretExec = async (
  argv: readonly [string, ...string[]], inherited: Readonly<NodeJS.ProcessEnv>, grant: ExecGrant,
): Promise<number> => {
  const env = { ...inherited };
  const masks = new Set(Object.values(grant.values));
  const known = new Set([...(env[SECRET_NAMES_ENV] ?? "").split(",").filter((name) => SECRET_NAME.test(name)), ...grant.revoked, ...Object.keys(grant.values)]);
  for (const name of known) {
    const old = env[name];
    if (old !== undefined) masks.add(old);
    if (!Object.hasOwn(grant.values, name)) delete env[name];
  }
  const mask = secretOutputMask(masks);
  const [file, ...args] = argv;
  const child = spawn(file, args, { cwd: process.cwd(), env: { ...env, ...grant.values }, stdio: ["inherit", "pipe", "pipe"] });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { resolve({ code, signal }); });
  });
  try {
    const [{ code, signal }] = await Promise.all([
      ended, forward(child.stdout, process.stdout, mask), forward(child.stderr, process.stderr, mask),
    ]);
    if (signal) {
      process.kill(process.pid, signal);
      return 128 + constants.signals[signal];
    }
    return code ?? 1;
  } catch (error) {
    child.kill();
    throw error;
  }
};
