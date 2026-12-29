import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_AUTOPILOT } from "../src/autopilot.ts";
import { planTask } from "../src/autopilot-plan.ts";
import { withTaskContext } from "../src/task-context.ts";
import { laneToodoReader } from "../src/toodo-lane-read.ts";
import { ToodoClient, ToodoMcp } from "../src/toodo-client.ts";

/** What is used here of toodo-server's test server (server/src/http/http-fixtures.ts): its real routes and database. */
type TestServer = {
  readonly url: string;
  readonly dir: string;
  send(method: string, path: string, token: string, body: unknown): Promise<{ status: number; body: unknown }>;
  close(): void;
};
/** Loaded by path: a static import would check the server's sources with this package's stricter compiler options. */
const FIXTURES: string = new URL("../../../../../server/src/http/http-fixtures.ts", import.meta.url).href;

type Hit = { readonly id: number; readonly conclusion: string | null };

let server: TestServer;
let mcp: ToodoMcp;
let read: ReturnType<typeof laneToodoReader>;
let client: ToodoClient;
let lane: number;
let own: number;
let finished: number;
let linked: number;
let unlinked: number;

const rpc = async (command: string, args: unknown): Promise<{ id: number }> => {
  const { status, body } = await server.send("POST", `/api/rpc/${command}`, "web", args);
  if (status !== 200) throw new Error(`${command} answered ${status}: ${JSON.stringify(body)}`);
  return body as { id: number };
};
const workspace = async (name: string) => (await rpc("create_workspace", { workspace: { name } })).id;
const task = async (workspaceId: number, title: string, description = "") =>
  (await rpc("create_task", { task: { workspaceId, taskType: "feat", title, description, criteria: [] } })).id;

beforeAll(async () => {
  const fixtures = await import(FIXTURES) as { startTestServer(): Promise<TestServer> };
  server = await fixtures.startTestServer();
  const tokenFile = (name: string): string => {
    const path = join(server.dir, `${name}-token`);
    writeFileSync(path, name);
    return path;
  };
  mcp = new ToodoMcp({ url: server.url, tokenFile: tokenFile("agent") });
  client = new ToodoClient({ url: server.url, tokenFile: tokenFile("web") });
  own = await workspace("own");
  const other = await workspace("other");
  lane = await task(own, "Prepare the release");
  finished = await task(own, "Tidy up", "after the ledger export");
  await mcp.call("conclude_task", { id: finished, note: `Kept CSV.\n\n${"x".repeat(300)}` });
  await task(own, "Export the ledger");
  await task(own, "Ledger totals");
  for (let i = 0; i < 25; i++) unlinked = await task(other, "Ledger export");
  linked = await task(other, "Ledger export");
  await rpc("add_task_relation", { taskId: lane, relatedId: linked });
  read = laneToodoReader({ client: () => client, taskOf: async () => lane, log: () => {} });
});
afterAll(() => {
  server.close();
  rmSync(server.dir, { recursive: true, force: true });
});

const search = async (query: string): Promise<Hit[]> => {
  const result = await read("ap-1-1", { op: "search", query });
  if (!result.ok) throw new Error(`${result.code} ${result.detail}`);
  return (JSON.parse(result.text) as { tasks: Hit[] }).tasks;
};

test("a lane finds its workspace's tasks in the order of search_tasks, however many others match better", async () => {
  for (const query of ["ledger export", "ledger", `#${finished}`]) {
    const expected = (await mcp.call("search_tasks", { query, workspace_id: own, limit: 50 }) as { tasks: Hit[] }).tasks.map((t) => t.id);
    expect(expected).toContain(finished);
    expect((await search(query)).map((t) => t.id)).toEqual(expected);
  }
});

test("each hit has the first 200 characters of its completion note on one line, or null", async () => {
  const hits = await search("ledger");
  expect(hits.find((t) => t.id === finished)?.conclusion).toBe(`Kept CSV. ${"x".repeat(190)}`);
  expect(hits.filter((t) => t.id !== finished).map((t) => t.conclusion)).toEqual([null, null]);
});

test("the number of a task in another workspace finds nothing, though a linked one can be read", async () => {
  expect(await search(`#${unlinked}`)).toEqual([]);
  expect(await search(`#${linked}`)).toEqual([]);
  expect(await read("ap-1-1", { op: "get", id: linked })).toMatchObject({ ok: true });
  expect(await read("ap-1-1", { op: "get", id: unlinked })).toMatchObject({ ok: false, code: "TOODO_LANE_OUT_OF_SCOPE" });
});

const note = async (taskId: number, text: string, more: object = {}): Promise<number> => {
  const reply = await mcp.call("add_progress_note", { task_id: taskId, note: text, kind: "decision", ...more }) as { note: { id: number } };
  return reply.note.id;
};
const document = async (taskId: number, body: string): Promise<number> =>
  (await mcp.call("put_task_document", { task_id: taskId, name: "report.md", body }) as { document: { id: number } }).document.id;

test("the brief shows a prerequisite's conclusion and decisions in force, never a replaced or withdrawn one, on the same contract", async () => {
  const before = await task(own, "Choose the format");
  const next = await task(own, "Write the exporter");
  await rpc("add_dependency", { taskId: next, dependsOn: before, confirmPause: false });
  await note(before, "Use semicolons.", { supersedes: await note(before, "Use tabs.") });
  await mcp.call("close_note", { task_id: before, note_id: await note(before, "Add a header."), note: "Not needed." });
  await note(next, "Stream rows.", { supersedes: await note(next, "Buffer rows.") });
  const plan = async () => {
    const read = (await client.task(next))!;
    const tasks = new Map((await client.tasksByIds(read.dependsOn)).map((t) => [t.id, t]));
    const planned = planTask({ task: read, tasks, config: DEFAULT_AUTOPILOT, workspaceRepository: "acme/app" });
    if (planned.kind !== "ready") throw new Error(planned.reasons.join());
    return planned;
  };
  const { version } = (await plan()).contract;
  await mcp.call("conclude_task", { id: before, note: "CSV it is." });
  const planned = await plan();
  expect(planned.contract.version).toBe(version);
  const brief = withTaskContext(planned.brief, await client.taskContext(next));
  expect(brief).toStartWith(planned.brief);
  expect(brief).toEndWith(`\n- #${before} Choose the format (done, not_adopted)\n  - 결론: CSV it is.\n  - 결정: Use semicolons.\n`);
  expect(brief).toContain("- Stream rows.");
  for (const closed of ["Use tabs.", "Add a header.", "Buffer rows."]) expect(brief).not.toContain(closed);
});

test("a context shows a task out of the lane's scope by its id alone, and refuses to read it", async () => {
  await mcp.call("conclude_task", { id: unlinked, note: "Private conclusion." });
  await rpc("add_task_relation", { taskId: finished, relatedId: unlinked });
  const result = await read("ap-1-1", { op: "context", id: finished });
  if (!result.ok) throw new Error(result.code);
  expect(JSON.parse(result.text)).toMatchObject({ id: finished, status: "done", related: [{ id: unlinked }] });
  expect(result.text).not.toContain("Private");
  expect(await read("ap-1-1", { op: "context", id: unlinked })).toMatchObject({ ok: false, code: "TOODO_LANE_OUT_OF_SCOPE" });
  expect(await read("ap-1-1", { op: "document", id: await document(unlinked, "Private body") })).toMatchObject({ ok: false, code: "TOODO_LANE_OUT_OF_SCOPE" });
  expect(await read("ap-1-1", { op: "document", id: 9999 })).toMatchObject({ ok: false, code: "TOODO_LANE_NOT_FOUND" });
});

test("a document's parts join to its whole text, with a secret on the seam masked", async () => {
  const secret = `ghp_${"a1B2".repeat(9)}`;
  const [head, tail] = [`${"가😀".repeat(7_990)}${"-".repeat(9)} `, ` ${"end ".repeat(5_000)}`];
  const id = await document(lane, `${head}${secret}${tail}`);
  let text = "";
  let parts = 0;
  for (let offset: number | null = 0; offset !== null; parts++) {
    const result = await read("ap-1-1", { op: "document", id, offset });
    if (!result.ok) throw new Error(result.code);
    const part = JSON.parse(result.text) as { text: string; nextOffset: number | null };
    expect([...part.text].length).toBeLessThanOrEqual(16_000);
    expect(part.text).not.toContain("ghp_a");
    text += part.text;
    offset = part.nextOffset;
  }
  expect(parts).toBe(3);
  expect(text.startsWith(head)).toBe(true);
  expect(text.trimEnd().endsWith(tail.trim())).toBe(true);
});
