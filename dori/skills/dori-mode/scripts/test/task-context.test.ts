import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_LIMITS } from "../src/lane-file-contract.ts";
import { type TaskContext, withTaskContext } from "../src/task-context.ts";
import { ToodoClient } from "../src/toodo-client.ts";

const prerequisite = (id: number, over: Partial<TaskContext["prerequisites"][number]> = {}): TaskContext["prerequisites"][number] =>
  ({ id, title: `Task ${id}`, status: "done", resolution: "completed", conclusion: null, decisions: [], ...over });

test("a prerequisite without a conclusion or decision adds nothing, and without a context the brief stays as it is", () => {
  expect(withTaskContext("# Brief\n", undefined)).toBe("# Brief\n");
  const text = withTaskContext("# Brief\n", { prerequisites: [prerequisite(1)] });
  expect(text).toStartWith("# Brief\n\n## 맥락 읽기\n");
  expect(text).not.toContain("#1");
});

test("secrets are masked, also one the server's cut left the start of", () => {
  const secret = `ghp_${"a1B2".repeat(9)}`;
  const text = withTaskContext("", { prerequisites: [prerequisite(1, { conclusion: `Token ${secret} works`, decisions: [`Use ${secret.slice(0, 12)}…`] })] });
  expect(text).not.toContain(secret.slice(0, 12));
  expect(text).toContain("  - 결정: Use …\n");
});

test("the section is bounded: later prerequisites go first, and a full brief takes nothing", () => {
  const context = { prerequisites: Array.from({ length: 10 }, (_, i) => prerequisite(i + 1, { conclusion: "x".repeat(400), decisions: ["y".repeat(200), "y".repeat(200), "y".repeat(200)] })) };
  const text = withTaskContext("", context);
  expect(text.length).toBeLessThan(9_000);
  expect(text).toContain("- #1 Task 1 ");
  expect(text).not.toContain("- #10 ");
  const nearlyFull = "z".repeat(FILE_LIMITS.briefBytes - 3_000);
  expect(Buffer.byteLength(withTaskContext(nearlyFull, context))).toBeLessThanOrEqual(FILE_LIMITS.briefBytes);
  const full = "z".repeat(FILE_LIMITS.briefBytes);
  expect(withTaskContext(full, context)).toBe(full);
});

test("an older server gives no context without a word; any other failure is logged and gives none either", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-context-"));
  try {
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "tok\n");
    const ask = async (status: number, body: unknown) => {
      const logs: string[] = [];
      const client = new ToodoClient({ url: "http://toodo.test", tokenFile }, {
        fetch: async () => new Response(JSON.stringify(body), { status }), sleep: async () => {}, log: (line) => { logs.push(line); },
      });
      return { context: await client.taskContext(7), logs };
    };
    expect(await ask(404, { code: "unknownCommand" })).toEqual({ context: undefined, logs: [] });
    for (const [status, body] of [[500, {}], [404, { code: "taskNotFound" }], [200, { prerequisites: [{ id: 1 }] }]] as const) {
      const { context, logs } = await ask(status, body);
      expect(context).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toStartWith("TOODO_CONTEXT_SKIPPED #7 ");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
