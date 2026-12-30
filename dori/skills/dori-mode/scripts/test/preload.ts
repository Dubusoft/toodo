import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Hermetic test env: drop ambient dori-lane and terminal variables so tests never
// inherit the identity, permissions, or terminal of the lane running them.
// Tests that need these vars set them explicitly themselves.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("HC_") || key.startsWith("DORI_")) delete process.env[key];
}
// The agent session running the tests is no lead: without this, dori send and dori launch would hold every test to
// that session's skill read check (SKILL_UNREAD), and dori send to the tasks it read (SEND_TASK_UNREAD).
delete process.env.PI_SESSION_ID;
delete process.env.PI_SESSION_FILE;

// Fake-clock tests keep their durable state in memory: each store save fsyncs a file and its
// directory, and on a busy disk those stalls alone can use up a test's 5 s deadline.
// The lane sandbox can leave /dev/shm writable but refuse deletes there, which would fail the
// cleanup and every test that removes a temp file, so /dev/shm is used only when a delete there
// works. Otherwise the tests keep the inherited TMPDIR.
const memoryDir = (): string | undefined => {
  try {
    const dir = mkdtempSync(join("/dev/shm", "dori-test-"));
    const probeDir = join(dir, "probe");
    mkdirSync(probeDir);
    writeFileSync(join(probeDir, "file"), "");
    rmSync(probeDir, { recursive: true });
    return dir;
  } catch {
    // Deleting the failed probe may be refused too, so leave it in place and use TMPDIR.
    return undefined;
  }
};
const dir = memoryDir();
if (dir) {
  process.env.TMPDIR = dir;
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
}
