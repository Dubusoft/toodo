import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { CLIENT_HEADER } from "../../../src/lib/api.ts";
import { changesData, COMMANDS, READ_COMMANDS } from "./rpc.ts";
import { startTestServer, type TestServer, WEB } from "./http-fixtures.ts";

/** Each command the bindings invoke, with the argument keys it passes in order. */
function boundCommands(): Map<string, string[]> {
  const source = readFileSync(new URL("../../../src/lib/api.ts", import.meta.url), "utf8");
  const bound = new Map<string, string[]>();
  for (const [, name, args] of source.matchAll(/invoke(?:<[^>]*>)?\("([a-z_]+)"(?:, \{ ([^}]*) \})?\)/g)) {
    bound.set(name!, args === undefined ? [] : args.split(",").map((key) => key.trim()));
  }
  return bound;
}

describe("commands", () => {
  test("every command of the bindings is served with the arguments they pass", () => {
    const bound = boundCommands();
    expect(bound.has("list_tasks") && bound.has("app_info")).toBe(true);
    const served = new Map([...COMMANDS].map(([name, entry]) => [name, entry.params.map((p) => p.key)]));
    expect(Object.fromEntries(served)).toEqual(Object.fromEntries(bound));
  });

  test("read commands are served and leave out the MCP token", () => {
    // The two outside the bindings answer older clients with an empty list.
    expect([...READ_COMMANDS].filter((command) => !COMMANDS.has(command))).toEqual(["list_guidelines", "list_effective_guidelines"]);
    expect(READ_COMMANDS.has("mcp_server_info")).toBe(false);
    expect(changesData("list_tasks")).toBe(false);
    expect(changesData("list_guidelines")).toBe(false);
    expect(changesData("list_effective_guidelines")).toBe(false);
    expect(changesData("mcp_server_info")).toBe(false);
    expect(changesData("get_backup_status")).toBe(false);
    expect(changesData("create_task")).toBe(true);
    expect(changesData("no_such_command")).toBe(true);
  });
});

describe("arguments", () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startTestServer();
  });
  afterAll(() => server.close());

  const rpc = (command: string, args: unknown) => server.send("POST", `/api/rpc/${command}`, WEB, args);

  test("arguments use the camelCase keys of the bindings", async () => {
    const workspace = (await rpc("create_workspace", { workspace: { name: "toodo", description: null, repository: null } })).body;
    const task = (await rpc("create_task", {
      task: { workspaceId: workspace.id, taskType: "feat", title: "One", description: "", estimate: null, dueDate: null, criteria: [] },
    })).body;
    expect((await rpc("get_task", { id: task.id })).body.title).toBe("One");
    const refused = await rpc("add_dependency", { task_id: task.id, depends_on: task.id, confirm_pause: false });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({
      kind: "invalidInput",
      code: "invalidArguments",
      message: "invalid arguments: missing field `taskId`; reload the web app so that it matches the server's version",
    });
  });

  test("older clients that list guidelines get an empty list, whatever the table holds", async () => {
    const workspace = (await rpc("create_workspace", { workspace: { name: "guides", description: null, repository: null } })).body;
    server.services.storage.db.run(
      `INSERT INTO workspace_guidelines (workspace_id, kind, body, created_at, updated_at) VALUES
         (?1, 'memory', 'Local', 1, 1), (NULL, 'rule', 'Global', 2, 2)`,
      [workspace.id],
    );
    for (const [command, args] of [
      ["list_guidelines", { workspaceId: workspace.id }],
      ["list_effective_guidelines", { workspaceId: workspace.id }],
      ["list_effective_guidelines", { workspaceId: null }],
    ] as const) {
      const answer = await rpc(command, args);
      expect([answer.status, answer.body]).toEqual([200, []]);
    }
    const add = await rpc("add_guideline", { guideline: { workspaceId: workspace.id, kind: "memory", body: "New" } });
    expect([add.status, add.body.code]).toEqual([404, "unknownCommand"]);
  });

  test("arguments of the wrong type are refused as serde words it", async () => {
    const message = async (command: string, args: unknown) => (await rpc(command, args)).body.message as string;
    expect(await message("get_task", { id: "1" })).toContain('invalid type: string "1", expected i64');
    expect(await message("get_task", { id: 1.5 })).toContain("invalid type: floating point `1.5`, expected i64");
    expect(await message("add_dependency", { taskId: 1, dependsOn: 2, confirmPause: "no" })).toContain(
      'invalid type: string "no", expected a boolean',
    );
    expect(await message("set_task_outcome", { id: 1, resolution: "won", note: "x" })).toContain(
      "unknown variant `won`, expected one of `merged`, `completed`, `not_adopted`",
    );
    expect(await message("create_task", { task: [] })).toContain("invalid type: sequence, expected struct NewTask");
    expect(await message("get_task", [])).toContain("invalid type: sequence, expected struct Args");
  });

  test("fields of a struct argument are checked and named in the refusal", async () => {
    const workspace = (await rpc("create_workspace", { workspace: { name: "fields" } })).body;
    const fields = { workspaceId: workspace.id, taskType: "feat", title: "One", description: "", criteria: [] };
    const refusal = async (command: string, args: unknown) => {
      const answer = await rpc(command, args);
      expect(answer.status).toBe(400);
      expect(answer.body.code).toBe("invalidArguments");
      return answer.body.message as string;
    };
    expect(await refusal("create_task", { task: { ...fields, taskType: "feature" } })).toContain(
      "task.taskType: unknown variant `feature`, expected one of `feat`, `fix`,",
    );
    expect(await refusal("create_task", { task: { ...fields, title: 5 } })).toContain(
      "task.title: invalid type: integer `5`, expected a string",
    );
    expect(await refusal("create_task", { task: { ...fields, criteria: [{ text: "Done", kind: "maybe" }] } })).toContain(
      "task.criteria[0].kind: unknown variant `maybe`",
    );
    const task = (await rpc("create_task", { task: fields })).body;
    expect(task.estimate).toBeNull();
    expect(await refusal("update_task", { task: { id: task.id, title: "Two" } })).toContain("task: missing field `taskType`");
    const edited = await rpc("update_task", { task: { id: task.id, taskType: "fix", title: "Two", description: "" } });
    expect(edited.status).toBe(200);
    expect(edited.body.taskType).toBe("fix");
  });

  test("no struct argument a command takes makes it fail on the server", async () => {
    const filler: Record<string, unknown> = { int: 999999, bool: false, string: "x", ints: [], strings: [] };
    for (const [name, entry] of COMMANDS) {
      if (!entry.params.some((p) => p.kind === "object")) continue;
      for (const value of [{}, { id: "1", name: 5, taskType: "bogus", channel: "x" }]) {
        const args = Object.fromEntries(entry.params.map((p) => [
          p.key,
          p.kind === "object" ? value : p.kind === "enum" ? p.detail.split("|")[0] : filler[p.kind],
        ]));
        const answer = await rpc(name, args);
        expect({ name, args, status: answer.status < 500 ? "client" : answer.body }).toEqual({ name, args, status: "client" });
      }
    }
  });

  test("a command that changes tasks tells the open apps so once, naming the app that ran it", async () => {
    const announced = async (command: string, args: unknown, headers: Record<string, string> = {}) => {
      const stream = server.services.events.stream(null);
      stream.ready();
      const response = await server.fetch("POST", `/api/rpc/${command}`, { token: WEB, body: JSON.stringify(args), headers });
      const events = stream.ready();
      stream.close();
      return {
        body: await response.json() as any,
        changed: events.filter((event) => event.name === "tasks-changed").map((event) => JSON.parse(event.data)),
      };
    };
    const app = { [CLIENT_HEADER]: "app-1" };
    const byApp = [{ workspaceId: null, client: "app-1" }];
    const workspace = (await rpc("create_workspace", { workspace: { name: "announced" } })).body;
    const fields = { workspaceId: workspace.id, taskType: "feat", title: "One", description: "", criteria: [{ text: "Works", kind: "manual" }] };
    const created = await announced("create_task", { task: fields }, app);
    expect(created.changed).toEqual(byApp);
    const { id, criteria } = created.body;
    const decision = server.services.storage.writeTaskNote(id, { kind: "decision", body: "Cache the token", author: "agent" }).note;
    for (const [command, args] of [
      ["start_task", { id }],
      ["pause_task", { id }],
      ["start_task", { id }],
      ["check_criterion", { taskId: id, criterionId: criteria[0].id, met: true }],
      ["close_note", { taskId: id, noteId: decision.id }],
      ["complete_task", { id }],
      ["reopen_task", { id, reason: "Not finished" }],
    ] as const) {
      expect({ command, changed: (await announced(command, args, app)).changed }).toEqual({ command, changed: byApp });
    }
    expect((await announced("start_task", { id })).changed).toEqual([{ workspaceId: null, client: null }]);
    expect((await announced("start_task", { id }, app)).changed).toEqual([]);
    expect((await announced("get_task", { id }, app)).changed).toEqual([]);
  });

  test("a command that changes workspaces tells the open apps so once, and that tasks changed when theirs come or go", async () => {
    const announced = async (command: string, args: unknown, headers: Record<string, string> = { [CLIENT_HEADER]: "app-1" }) => {
      const stream = server.services.events.stream(null);
      stream.ready();
      const response = await server.fetch("POST", `/api/rpc/${command}`, { token: WEB, body: JSON.stringify(args), headers });
      const events = stream.ready();
      stream.close();
      return { body: await response.json() as any, events: events.map((event) => [event.name, JSON.parse(event.data)]) };
    };
    const workspaces = ["workspaces-changed", { client: "app-1" }];
    const tasks = ["tasks-changed", { workspaceId: null, client: "app-1" }];
    const created = await announced("create_workspace", { workspace: { name: "shared" } });
    expect(created.events).toEqual([workspaces]);
    const { id } = created.body;
    for (const [command, args, events] of [
      ["update_workspace", { workspace: { ...created.body, name: "renamed" } }, [workspaces]],
      ["delete_workspace", { id }, [workspaces, tasks]],
      ["restore_workspace", { id }, [workspaces, tasks]],
      ["purge_workspace", { id }, []],
      ["delete_workspace", { id }, [workspaces, tasks]],
      ["purge_workspace", { id }, [workspaces, tasks]],
      ["list_workspaces", {}, []],
    ] as const) {
      expect({ command, events: (await announced(command, args)).events as unknown }).toEqual({ command, events });
    }
    expect((await announced("create_workspace", { workspace: { name: "unnamed app" } }, {})).events).toEqual([["workspaces-changed", { client: null }]]);
  });

  test("missing options are null and a null body is no arguments", async () => {
    expect((await rpc("list_tasks", {})).status).toBe(200);
    expect((await rpc("list_workspaces", null)).status).toBe(200);
    const empty = await server.fetch("POST", "/api/rpc/list_workspaces", { token: WEB });
    expect(empty.status).toBe(200);
  });

  test("a failed command answers with the status of its kind", async () => {
    const missing = await rpc("get_task", { id: 999999 });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("taskNotFound");
    const unknown = await rpc("save_report", {});
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("unknownCommand");
  });
});
