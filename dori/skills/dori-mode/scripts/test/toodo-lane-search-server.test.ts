import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  const client = new ToodoClient({ url: server.url, tokenFile: tokenFile("web") });
  own = await workspace("own");
  const other = await workspace("other");
  const lane = await task(own, "Prepare the release");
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
