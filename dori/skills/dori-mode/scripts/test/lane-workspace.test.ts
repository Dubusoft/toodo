import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FlowDeps } from "../src/done-flow.ts";
import { startLaneTask } from "../src/lane-toodo.ts";
import type { Lane } from "../src/registry.ts";
import { recordToodoInstall, serveToodo } from "./support/toodo-server.ts";

// The CLI case spawns `bun src/cli.ts`; process startup under a loaded full run outgrows bun's default 5 s.
setDefaultTimeout(30_000);

/**
 * A fake toodo MCP endpoint holding task #42, planned until `start_task` starts it with its refs, and answering any
 * other tool with `{ id: 99 }`; every tool called is recorded.
 */
const fakeMcp = () => {
  const calls: string[] = [];
  let task = { id: 42, workspaceId: 1, title: "Research", description: "", status: "planned", resolution: null, refs: [] as string[], notes: [], criteria: [], dependsOn: [] };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const rpc = await req.json() as { id: unknown; params: { name: string; arguments?: { refs?: string[] } } };
      calls.push(rpc.params.name);
      if (rpc.params.name === "start_task") task = { ...task, status: "in_progress", refs: [...task.refs, ...(rpc.params.arguments?.refs ?? [])] };
      const value = rpc.params.name === "get_task" || rpc.params.name === "start_task" ? task : { id: 99 };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
    },
  });
  return { calls, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
};

let dir: string;
let tokenFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lane-workspace-"));
  tokenFile = join(dir, "mcp-token");
  writeFileSync(tokenFile, "tok\n");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("a task lane's start starts its own task and never creates one", async () => {
  const toodo = fakeMcp();
  try {
    const deps = { tunables: { toodoWriter: { url: toodo.url, tokenFile } } } as unknown as Pick<FlowDeps, "tunables">;
    const lane = { key: "research-1", title: "Research", done: "file report.md" } as Lane;
    await startLaneTask(deps, lane, 42);
    expect(toodo.calls).toContain("start_task");
    expect(toodo.calls).not.toContain("create_task");
  } finally { toodo.stop(); }
});

test("dori launch without a task is refused before Toodo is asked, so no task is created", async () => {
  const toodo = serveToodo([], {});
  try {
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "launch", "research-1", "--title", "Research", "--done", "file report.md"], {
      env: { ...process.env, DORI_CONFIG: join(dir, "no-config.json"), DORI_STATE_DIR: dir, ...recordToodoInstall(dir, toodo.port) },
      stdout: "pipe", stderr: "pipe",
    });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    expect(code).toBe(1);
    expect(err).toContain("LAUNCH_TASK_REQUIRED research-1: every lane works on a Toodo task; create the task in Toodo and launch with --task <id>");
    expect(toodo.commands).toEqual([]);
  } finally { toodo.stop(); }
});
