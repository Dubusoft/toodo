import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable, Writable } from "node:stream";
import { SECRET_NAME } from "../secret-name.ts";

export const SECRET_NAMES_ENV = "DORI_SECRET_NAMES";

export type ExecGrant = {
  readonly values: Readonly<Record<string, string>>;
  readonly revoked: readonly string[];
};

const MASK = Buffer.from("***");

/** Keep only the suffix that might complete a match in the next chunk. */
const redact = async function* (source: Readable, patterns: readonly Buffer[]): AsyncGenerator<Buffer> {
  const keep = Math.max(0, (patterns[0]?.length ?? 1) - 1);
  let tail = Buffer.alloc(0);
  const scan = function* (bytes: Buffer, limit: number): Generator<Buffer, Buffer> {
    let cursor = 0;
    while (cursor < limit) {
      let start = limit;
      let length = 0;
      for (const pattern of patterns) {
        const at = bytes.indexOf(pattern, cursor);
        if (at >= 0 && at < start) { start = at; length = pattern.length; }
      }
      if (start > cursor) yield bytes.subarray(cursor, start);
      if (length) yield MASK;
      cursor = start + length;
    }
    return bytes.subarray(cursor);
  };
  for await (const chunk of source) {
    const bytes = Buffer.concat([tail, chunk]);
    tail = Buffer.from(yield* scan(bytes, bytes.length - keep));
  }
  yield* scan(tail, tail.length);
};

const forward = async (source: Readable, target: Writable, patterns: readonly Buffer[]): Promise<void> => {
  for await (const chunk of redact(source, patterns)) {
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
  const patterns = [...masks].filter((value) => value.length >= 4).map((value) => Buffer.from(value)).sort((a, b) => b.length - a.length);
  const [file, ...args] = argv;
  const child = spawn(file, args, { cwd: process.cwd(), env: { ...env, ...grant.values }, stdio: ["inherit", "pipe", "pipe"] });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { resolve({ code, signal }); });
  });
  try {
    const [{ code, signal }] = await Promise.all([
      ended, forward(child.stdout, process.stdout, patterns), forward(child.stderr, process.stderr, patterns),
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
