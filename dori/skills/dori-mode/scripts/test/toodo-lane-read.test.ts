import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneToodoReader, laneToodoRequest, type LaneToodoResult, registryTaskOf } from "../src/toodo-lane-read.ts";
import { fakeToodo } from "./support/fake-toodo.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const setup = (taskOf: (key: string) => Promise<number | undefined> = async () => undefined) => {
  const dir = mkdtempSync(join(tmpdir(), "toodo-lane-read-"));
  dirs.push(dir);
  const tokenFile = join(dir, "web-token");
  writeFileSync(tokenFile, "web-token-value\n");
  const toodo = fakeToodo(tokenFile);
  const logs: string[] = [];
  return { toodo, logs, read: laneToodoReader({ client: toodo.client, taskOf, log: (line) => { logs.push(line); } }) };
};

const json = (result: LaneToodoResult): Record<string, unknown> => {
  if (!result.ok) throw new Error(`${result.code} ${result.detail}`);
  return JSON.parse(result.text) as Record<string, unknown>;
};

test("get without an id shows the lane's own task with its dependencies and related tasks", async () => {
  const s = setup(async () => 10);
  const value = json(await s.read("ap-10-1", { op: "get" }));
  expect((value.task as { id: number }).id).toBe(10);
  expect(value.dependsOn).toEqual([{ id: 11, workspaceId: 1, title: "Prerequisite", status: "done", resolution: "merged", dependsOn: [] }]);
  expect(value.related).toEqual([{ id: 20, workspaceId: 2, title: "Related elsewhere", status: "planned", resolution: null, dependsOn: [] }]);
});

test("a lane reads a related task in another workspace and a task of its own workspace, whose out-of-scope link shows only its id", async () => {
  const s = setup(async () => 10);
  expect((json(await s.read("ap-10-1", { op: "get", id: 20 })).task as { id: number }).id).toBe(20);
  const sibling = json(await s.read("ap-10-1", { op: "get", id: 12 }));
  expect((sibling.task as { id: number }).id).toBe(12);
  expect(sibling.dependsOn).toEqual([{ id: 30 }]);
});

test("a task of another workspace that is not linked to the lane's task is refused", async () => {
  const s = setup(async () => 10);
  const result = await s.read("ap-10-1", { op: "get", id: 30 });
  expect(result).toMatchObject({ ok: false, code: "TOODO_LANE_OUT_OF_SCOPE" });
  expect(s.logs).toContain("TOODO_LANE_READ_DENIED lane=ap-10-1 op=get code=TOODO_LANE_OUT_OF_SCOPE");
  expect(await s.read("ap-10-1", { op: "get", id: 99 })).toMatchObject({ ok: false, code: "TOODO_LANE_NOT_FOUND" });
});

test("search keeps the server's order and drops the other workspaces an older server answers with", async () => {
  const s = setup(async () => 10);
  const found = json(await s.read("ap-10-1", { op: "search", query: "ALPHA" }));
  expect((found.tasks as { id: number }[]).map((t) => t.id)).toEqual([10, 12]);
  expect(found.more).toBe(false);
});

test("a number finds that task of the lane's workspace first, with its conclusion, and never another workspace's", async () => {
  const s = setup(async () => 10);
  const search = async (query: string) => json(await s.read("ap-10-1", { op: "search", query })).tasks as { id: number; conclusion: string | null }[];
  expect((await search("#11")).map((t) => [t.id, t.conclusion])).toEqual([[11, "Kept the old format. No migration."], [10, null], [12, null]]);
  for (const query of ["#20", "30", "#99"]) expect((await search(query)).map((t) => t.id)).toEqual([10, 12]);
});

test("a toodo-server without get_task_context answers context as get, with the same scope", async () => {
  const s = setup(async () => 10);
  for (const id of [undefined, 12]) expect(await s.read("ap-10-1", { op: "context", id })).toEqual(await s.read("ap-10-1", { op: "get", id }));
  expect(await s.read("ap-10-1", { op: "context", id: 30 })).toMatchObject({ ok: false, code: "TOODO_LANE_OUT_OF_SCOPE" });
});

test("a lane without a task reads nothing, and only read commands ever reach toodo-server", async () => {
  const s = setup();
  expect(await s.read("search-api", { op: "get" })).toMatchObject({ ok: false, code: "TOODO_LANE_NO_TASK" });
  expect(await s.read("ap-77-1", { op: "get" })).toMatchObject({ ok: false, code: "TOODO_LANE_NO_TASK" });
  expect(s.toodo.paths).toEqual([]);
  const tasked = setup(async () => 10);
  for (const request of [{ op: "get" }, { op: "get", id: 20 }, { op: "search", query: "x" }, { op: "context" }, { op: "document", id: 5 }] as const) await tasked.read("ap-10-1", request);
  expect(new Set(tasked.toodo.paths)).toEqual(new Set(["/api/rpc/get_task", "/api/rpc/list_task_relations", "/api/rpc/list_tasks", "/api/rpc/search_tasks",
    "/api/rpc/get_task_context", "/api/rpc/get_task_document"]));
});

test("a lane reads through the task its registry record names, else its parentTask; an ap- key alone names no task", async () => {
  expect((json(await setup(async () => 10).read("plan-qa-1", { op: "get" })).task as { id: number }).id).toBe(10);
  const parent = setup(registryTaskOf({ read: async () => ({ parentTask: 10 }) }));
  expect((json(await parent.read("plan-qa-1", { op: "get" })).task as { id: number }).id).toBe(10);
  expect(await setup().read("ap-10-1", { op: "get" })).toMatchObject({ ok: false, code: "TOODO_LANE_NO_TASK" });
  expect((json(await setup(async () => 12).read("ap-10-1", { op: "get" })).task as { id: number }).id).toBe(12);
});

test("a lane with no recorded task reads nothing, and a recorded task keeps the scope", async () => {
  const none = await setup(registryTaskOf({ read: async () => null })).read("plan-qa-1", { op: "get" });
  expect(none).toMatchObject({ ok: false, code: "TOODO_LANE_NO_TASK" });
  expect(await setup(async () => 10).read("plan-qa-1", { op: "get", id: 30 })).toMatchObject({ ok: false, code: "TOODO_LANE_OUT_OF_SCOPE" });
  expect(await setup(async () => { throw new Error("registry unreadable"); }).read("plan-qa-1", { op: "get" }))
    .toMatchObject({ ok: false, code: "TOODO_LANE_UNREADABLE", detail: "registry unreadable" });
});

test("only the read requests parse", () => {
  expect(laneToodoRequest("get", undefined, undefined)).toEqual({ op: "get" });
  expect(laneToodoRequest("get", 12, undefined)).toEqual({ op: "get", id: 12 });
  expect(laneToodoRequest("search", undefined, "  x ")).toEqual({ op: "search", query: "x" });
  expect(laneToodoRequest("context", 12, undefined)).toEqual({ op: "context", id: 12 });
  expect(laneToodoRequest("document", 5, undefined, 16_000)).toEqual({ op: "document", id: 5, offset: 16_000 });
  for (const [op, id, query, offset] of [["update_task", 1, undefined], ["document", undefined, undefined], ["document", 5, undefined, -1], ["get", 5, undefined, 1], ["context", 5, "x"], ["complete_task", undefined, undefined], ["get", -1, undefined], ["get", 1.5, undefined],
    ["search", undefined, " "], ["search", undefined, "x".repeat(201)], ["guidelines", undefined, undefined]] as const) {
    expect(laneToodoRequest(op, id, query, offset)).toBeUndefined();
  }
});
