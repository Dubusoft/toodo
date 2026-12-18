import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";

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
    for (const command of READ_COMMANDS) expect(COMMANDS.has(command)).toBe(true);
    expect(READ_COMMANDS.has("mcp_server_info")).toBe(false);
    expect(changesData("list_tasks")).toBe(false);
    expect(changesData("list_effective_guidelines")).toBe(false);
    expect(changesData("add_global_guideline")).toBe(true);
    expect(changesData("list_sticky_notes")).toBe(false);
    expect(changesData("create_sticky_note")).toBe(true);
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

  test("global guidelines are added on their own, listed with a workspace's, and announced without one", async () => {
    const announced = spyOn(server.services, "guidelinesChanged");
    const workspace = (await rpc("create_workspace", { workspace: { name: "guides", description: null, repository: null } })).body;
    const local = (await rpc("add_guideline", { guideline: { workspaceId: workspace.id, kind: "memory", body: "Local" } })).body;
    const global = (await rpc("add_global_guideline", { guideline: { kind: "rule", body: " Global " } })).body;
    expect(global).toMatchObject({ workspaceId: null, kind: "rule", body: "Global" });
    expect(announced.mock.calls).toEqual([[workspace.id], [null]]);

    expect((await rpc("list_guidelines", { workspaceId: workspace.id })).body).toEqual([local]);
    expect((await rpc("list_effective_guidelines", { workspaceId: workspace.id })).body).toEqual([global, local]);
    expect((await rpc("list_effective_guidelines", {})).body).toEqual([global]);

    const updated = (await rpc("update_guideline", { guideline: { id: global.id, kind: "memory", body: "Changed" } })).body;
    expect(updated).toMatchObject({ id: global.id, workspaceId: null, kind: "memory", effect: "unrated", body: "Changed" });
    const rated = (await rpc("update_guideline", { guideline: { id: global.id, kind: "memory", body: "Changed", effect: "no_effect" } })).body;
    expect(rated).toEqual({ ...updated, effect: "no_effect" });
    const ratedRule = await rpc("update_guideline", { guideline: { id: global.id, kind: "rule", body: "Changed", effect: "helped" } });
    expect(ratedRule.body).toMatchObject({ code: "rejected" });
    // Without an effect, the stored one stays.
    expect((await rpc("update_guideline", { guideline: { id: global.id, kind: "memory", body: "Changed" } })).body).toEqual(rated);
    expect((await rpc("delete_guideline", { id: global.id })).body).toEqual(rated);
    expect((await rpc("list_effective_guidelines", { workspaceId: null })).body).toEqual([]);
    expect(announced.mock.calls.slice(2)).toEqual([[null], [null], [null], [null]]);
    announced.mockRestore();
  });

  test("sticky notes are posted once per client id, changed only while open, and announced", async () => {
    const announced = spyOn(server.services, "stickyNotesChanged");
    const workspace = (await rpc("create_workspace", { workspace: { name: "notes", description: null, repository: null } })).body;
    const note = (await rpc("create_sticky_note", { note: { workspaceId: null, body: " Fix login ", clientId: "n1" } })).body;
    expect(note).toMatchObject({ workspaceId: null, body: "Fix login", status: "posted", threadId: null, taskIds: [], overdue: false, autopilot: true });
    expect((await rpc("create_sticky_note", { note: { body: "Posted again", clientId: "n1" } })).body).toEqual(note);
    expect((await rpc("list_sticky_notes", { filter: { open: true } })).body).toEqual([note]);

    const edited = (await rpc("update_sticky_note", { id: note.id, edit: { workspaceId: workspace.id, body: "Fix sign-in" } })).body;
    expect(edited).toMatchObject({ id: note.id, workspaceId: workspace.id, body: "Fix sign-in", status: "posted", autopilot: true });
    const manual = await rpc("update_sticky_note", { id: note.id, edit: { workspaceId: null, body: "Fix sign-in", autopilot: false } });
    expect(manual.body).toMatchObject({ id: note.id, autopilot: false });
    expect((await rpc("update_sticky_note", { id: note.id, edit: { body: "x", autopilot: "no" } })).body.message).toContain("expected a boolean");
    const removed = (await rpc("remove_sticky_note", { id: note.id })).body;
    expect(removed).toMatchObject({ id: note.id, status: "dismissed", closeNote: "removed by owner" });
    expect((await rpc("list_sticky_notes", { filter: { open: true } })).body).toEqual([]);
    expect((await rpc("list_sticky_notes", { filter: { open: false, before: null } })).body).toEqual([removed]);

    const refused = await rpc("update_sticky_note", { id: note.id, edit: { body: "Too late" } });
    expect(refused.body).toMatchObject({ kind: "rejected", code: "stickyNoteClosed" });
    expect((await rpc("remove_sticky_note", { id: 999 })).body).toMatchObject({ kind: "notFound", code: "stickyNoteNotFound" });
    expect((await rpc("create_sticky_note", { note: { body: " ", clientId: "n2" } })).body).toMatchObject({ code: "invalidInput" });
    expect((await rpc("create_sticky_note", { note: { body: "By hand", clientId: "n3", autopilot: false } })).body.autopilot).toBe(false);
    expect(announced.mock.calls.length).toBe(6);
    announced.mockRestore();
  });

  test("the owner answers a note the lead asks about, which posts it again for the lead", async () => {
    const note = (await rpc("create_sticky_note", { note: { workspaceId: null, body: "Ship", clientId: "a1" } })).body;
    expect((await rpc("answer_sticky_note", { id: note.id, answer: "Beta" })).body).toMatchObject({ kind: "rejected", code: "rejected" });
    server.services.storage.db.run(
      "UPDATE sticky_notes SET status = 'asking', question = 'Which build?', held_until = 4102444800 WHERE id = ?1",
      [note.id],
    );
    expect((await rpc("answer_sticky_note", { id: note.id, answer: "  " })).body).toMatchObject({ code: "invalidInput" });
    const announced = spyOn(server.services, "stickyNotesChanged");
    const answered = (await rpc("answer_sticky_note", { id: note.id, answer: " The beta build " })).body;
    expect(answered).toMatchObject({
      id: note.id, status: "posted", question: "Which build?", answer: "The beta build", answeredAt: expect.any(Number),
    });
    expect(server.services.storage.getStickyNote(note.id)?.heldUntil).toBeNull();
    expect(announced.mock.calls).toEqual([["answer"]]);
    announced.mockRestore();
    expect((await rpc("answer_sticky_note", { id: 999, answer: "x" })).body).toMatchObject({ code: "stickyNoteNotFound" });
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
