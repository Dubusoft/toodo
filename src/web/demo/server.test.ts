import { describe, expect, it } from "vitest";
import { makeCommands, type CommandError } from "@/lib/api";
import { demoServer } from "@/web/demo/server";
import type { Server } from "@/web/server";

const NOW = 1_800_000_000;

/** The commands over `server`, invoked as `src/web/core.ts` does: a failed command rejects with its error object. */
function commandsOf(server: Server) {
  return makeCommands(async (command, args = {}) => {
    const response = await server.fetch(`/api/rpc/${encodeURIComponent(command)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const body: unknown = JSON.parse(await response.text());
    if (!response.ok) throw body;
    return body as never;
  });
}

describe("demoServer", () => {
  it("answers the connection probe and keeps its storage keys apart from a real server's", async () => {
    const server = demoServer(() => NOW);
    expect((await server.fetch("/api", { cache: "no-store" })).status).toBe(200);
    expect(server.key("toodo-server-token")).toBe("demo:toodo-server-token");
  });

  it("dispatches each command to its handler by the name in the path", async () => {
    const server = demoServer(() => NOW);
    const response = await server.fetch("/api/rpc/app_info", { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: "toodo", version: "demo" });
  });

  it("lists the sample tasks a filter selects, by ID, with a page of the highest IDs", async () => {
    const commands = commandsOf(demoServer(() => NOW));
    const workspaces = await commands.listWorkspaces();
    expect(workspaces.status === "ok" && workspaces.data.map((workspace) => workspace.name)).toEqual(["Website launch", "Mobile app"]);

    const open = await commands.listTasks({ statuses: ["planned", "in_progress", "in_review"] });
    if (open.status !== "ok") throw new Error("listing tasks failed");
    expect(open.data.map((task) => task.id)).toEqual([3, 4, 5, 6, 8, 9, 10]);
    expect(open.data.find((task) => task.id === 6)?.dependsOn).toEqual([1, 3, 4, 5]);

    const page = await commands.listTasks({ statuses: ["done"], limit: 2 });
    expect(page.status === "ok" && page.data.map((task) => task.id)).toEqual([2, 7]);
  });

  it("keeps the tasks created and moved through their lifecycle for the session", async () => {
    let now = NOW;
    const commands = commandsOf(demoServer(() => now));
    const created = await commands.createTask({
      workspaceId: 2,
      taskType: "feat",
      title: "  Dark mode  ",
      description: "Follow the system setting.",
      estimate: null,
      dueDate: null,
      criteria: [{ text: "Matches the system", kind: "manual" }],
    });
    if (created.status !== "ok") throw new Error("creating the task failed");
    const { id } = created.data;
    expect(created.data).toMatchObject({ id: 11, title: "Dark mode", status: "planned" });

    now += 60;
    expect((await commands.startTask(id, "Picked up", null)).status).toBe("ok");
    const unmet = await commands.completeTask(id, null, null);
    expect(unmet).toMatchObject({ status: "error", error: { code: "rejected" } });

    const criterionId = created.data.criteria[0]!.id;
    const checked = await commands.checkCriterion(id, criterionId, true, null);
    expect(checked.status === "ok" && checked.data.status).toBe("in_review");
    now += 60;
    const done = await commands.completeTask(id, "Shipped", null);
    expect(done.status === "ok" && done.data).toMatchObject({ status: "done", resolution: "completed", completionNote: "Shipped" });

    const listed = await commands.listTasks({ ids: [id] });
    expect(listed.status === "ok" && listed.data[0]?.milestones).toMatchObject({ startedAt: NOW + 60, completedAt: NOW + 120, activeSeconds: 60 });
  });

  it("closes a task's blockers when it finishes, and writes the note of a reopening itself", async () => {
    const commands = commandsOf(demoServer(() => NOW));
    const blocked = await commands.listTasks({ ids: [3] });
    if (blocked.status !== "ok") throw new Error("listing tasks failed");
    expect(blocked.data[0]?.notes.at(-1)).toMatchObject({ kind: "blocker", author: "agent", closedAt: null });
    const done = await commands.concludeTask(3, "Not needed", null, null);
    expect(done.status === "ok" && done.data.notes.map((note) => note.closedAt)).toEqual([null, NOW]);
    const reopened = await commands.reopenTask(3, "Needed after all");
    if (reopened.status !== "ok") throw new Error("reopening the task failed");
    expect(reopened.data.notes.at(-1)).toMatchObject({ body: "Needed after all", author: "toodo", closedAt: null });
    expect(new Set(reopened.data.notes.map((note) => note.id)).size).toBe(3);
  });

  it("resolves an open blocker once, with how it was resolved", async () => {
    const commands = commandsOf(demoServer(() => NOW));
    const blocked = await commands.listTasks({ ids: [3] });
    if (blocked.status !== "ok") throw new Error("listing tasks failed");
    const blocker = blocked.data[0]!.notes.at(-1)!.id!;
    const resolved = await commands.closeNote(3, blocker, " Access granted ");
    expect(resolved.status === "ok" && resolved.data.notes.at(-1)).toMatchObject({ closedAt: NOW, closedNote: "Access granted" });
    expect(await commands.closeNote(3, blocker, null)).toMatchObject({ status: "error", error: { code: "rejected" } });
  });

  it("lists a task's documents and reads one in parts of code points to its end", async () => {
    const commands = commandsOf(demoServer(() => NOW));
    const listed = await commands.listTaskDocuments(7);
    if (listed.status !== "ok") throw new Error("listing the documents failed");
    const report = listed.data[0]!;
    expect(report).toMatchObject({ taskId: 7, name: "report.md", source: "lane:storage-study", revision: 1 });
    expect(await commands.getTask(7)).toMatchObject({ status: "ok", data: { documents: [report] } });

    let text = "";
    for (let offset: number | null = 0; offset !== null; ) {
      const part = await commands.getTaskDocument(report.id, offset, 100);
      if (part.status !== "ok") throw new Error("reading the document failed");
      text += part.data.text;
      offset = part.data.nextOffset;
    }
    expect(text).toMatch(/^# Offline storage for the mobile app\n[\s\S]+it was not checked\.\n$/);
    expect([...text]).toHaveLength(report.length);
    expect(await commands.getTaskDocument(report.id, -1, null)).toMatchObject({ status: "error", error: { code: "invalidInput" } });
    // A word only the report holds finds its task.
    expect(await commands.searchTasks("mid-range", null)).toEqual({ status: "ok", data: [7] });
    expect(await commands.searchTasks("mid-range", null, null, true)).toEqual({
      status: "ok",
      data: [{ document: report, passage: expect.stringContaining("mid-range") }],
    });
  });

  it("names the decision that replaced a sample decision", async () => {
    const listed = await commandsOf(demoServer(() => NOW)).listTasks({ ids: [7] });
    if (listed.status !== "ok") throw new Error("listing tasks failed");
    const [replaced, replacement] = listed.data[0]!.notes;
    expect(replaced).toMatchObject({ kind: "decision", closedBy: replacement!.id, closedAt: expect.any(Number) });
    expect(replacement).toMatchObject({ kind: "decision", closedAt: null });
  });

  it("refuses to start a task whose prerequisites are not done, and a dependency that makes a cycle", async () => {
    const commands = commandsOf(demoServer(() => NOW));
    expect(await commands.startTask(4, null, null)).toMatchObject({ status: "error", error: { code: "dependenciesNotDone" } });
    expect(await commands.addDependency(3, 6, false)).toMatchObject({ status: "error", error: { code: "dependencyCycle" } });
  });

  it("answers a command it does not cover with the app's command error, which the bindings report", async () => {
    const server = demoServer(() => NOW);
    const response = await server.fetch("/api/rpc/list_backups", { method: "POST", body: "{}" });
    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    const error = (await response.json()) as CommandError;
    expect(error).toEqual({ kind: "rejected", code: "rejected", message: expect.stringContaining("isn't available in the demo") });

    expect(await commandsOf(server).listBackups()).toEqual({ status: "error", error });
  });

  it("starts a task in memory on a Start, with no lane, and refuses one whose prerequisites are not done", async () => {
    const server = demoServer(() => NOW);
    const response = await server.fetch("/api/tasks/9/manual-start", { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "started", task: { id: 9, status: "in_progress", refs: [] } });
    expect(await commandsOf(server).getTask(9)).toMatchObject({ status: "ok", data: { status: "in_progress" } });

    const refused = await server.fetch("/api/tasks/4/manual-start", { method: "POST", body: "{}" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "dependenciesNotDone" });
  });

  it("keeps the event stream open with keep-alives until it is aborted", async () => {
    const controller = new AbortController();
    const response = await demoServer(() => NOW).fetch("/api/events", { signal: controller.signal });
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect(await reader.read()).toEqual({ value: ": keep-alive\n\n", done: false });
    controller.abort();
    expect((await reader.read()).done).toBe(true);
  });
});
