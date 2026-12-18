import { afterAll } from "bun:test";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

// Hermetic test env: drop ambient dori-lane and terminal variables so tests never
// inherit the identity, permissions, or terminal of the lane running them.
// Tests that need these vars set them explicitly themselves.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("HC_") || key.startsWith("DORI_")) delete process.env[key];
}
// The agent session running the tests is no lead: without this, dori send and dori launch would hold every test to
// that session's skill read check (SKILL_UNREAD).
delete process.env.PI_SESSION_ID;

// Fake-clock tests keep their durable state in memory: each store save fsyncs a file and its
// directory, and on a busy disk those stalls alone can use up a test's 5 s deadline.
// Without a writable /dev/shm the tests keep the inherited TMPDIR.
const memoryFs = "/dev/shm";
const writable = (path: string): boolean => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};
if (writable(memoryFs)) {
  const dir = mkdtempSync(join(memoryFs, "dori-test-"));
  process.env.TMPDIR = dir;
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
}
