import { expect, test } from "bun:test";
import { parseNewCriterion } from "../../domain/criteria.ts";
import { taskId } from "../../domain/model.ts";
import { workspace } from "../../storage/storage-fixtures.ts";
import { createTask } from "./create.ts";
import { addNote } from "./edits.ts";
import { EXCERPT_CHARS, MATCH_CHARS } from "../../commands/excerpt.ts";
import {
  addRelated,
  currentTask,
  listTasks,
  MATCHES_REPLY_CHARS,
  removeRelated,
  SEARCH_REPLY_CHARS,
  searchTasks,
  taskDetails,
  type BriefTask,
  type ListedTask,
  type TaskList,
} from "./queries.ts";
import * as R from "./requests.ts";
import { createTaskIn, storageWithWorkspace, toolFailure } from "./tool-fixtures.ts";

type Storage = ReturnType<typeof storageWithWorkspace>["storage"];

/** list_tasks with full rows. */
const fullList = (storage: Storage, request: object) => listTasks(storage, R.listTasks(request)) as TaskList<ListedTask>;

/** The IDs list_tasks lists. */
const listedIds = (storage: Storage, request: object) => fullList(storage, request).tasks.map((task) => task.id);

test("Search hits and task details carry history and links", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const research = create("Research search engines");
  const schema = create("Search schema");
  const tool = create("Search tool", [schema.id]);
  addRelated(storage, R.related({ task_id: tool.id, related_id: research.id }));
  addNote(storage, "progress", R.addNote({ task_id: research.id, note: "Chose FTS5 over tantivy" }));
  storage.setTaskStatus(taskId(research.id), "in_progress");
  storage.concludeTask(taskId(research.id), "Too heavy for a desktop app", null);
  const search = (query: string) => searchTasks(storage, R.searchTasks({ query })).tasks;
  const get = (id: number) => taskDetails(storage, R.getTask({ id }).id);

  const hits = search("search");
  expect(hits.map((hit) => hit.id)).toHaveLength(3);
  const schemaHit = hits.find((hit) => hit.id === schema.id);
  expect([schemaHit?.workspace, schemaHit?.dependents, schemaHit?.related]).toEqual(["toodo", [tool.id], []]);
  const [hit] = search("tantivy");
  expect(hit?.id).toBe(research.id);
  expect(hit?.related).toEqual([tool.id]);
  expect(hit?.resolution).toBe("not_adopted");
  expect(toolFailure(() => search(" ")).kind).toBe("invalidInput");

  const details = get(research.id);
  expect(details.task.completionNote).toBe("Too heavy for a desktop app");
  expect(details.task.notes[0]?.body).toBe("Chose FTS5 over tantivy");
  expect(details.task.timeline.map((event) => event.status)).toEqual(["planned", "in_progress", "done"]);
  expect(details.related).toEqual([
    { id: tool.id, workspaceId: ws.id, title: "Search tool", status: "planned", resolution: null },
  ]);
  const toolDetails = get(tool.id);
  expect(toolDetails.dependsOn.map((link) => link.title)).toEqual(["Search schema"]);
  expect(toolDetails.dependents).toEqual([]);
  expect(toolDetails.related.map((link) => link.title)).toEqual(["Research search engines"]);
  expect(toolDetails.dependsOn[0]?.status).toBe("planned");
  expect(toolDetails.task.id).toBe(tool.id);

  const unlink = () => removeRelated(storage, R.related({ task_id: research.id, related_id: tool.id }));
  expect(unlink().related).toEqual([]);
  const missing = toolFailure(unlink);
  expect(missing.kind).toBe("notFound");
  expect(missing.message.endsWith(`get_task ${research.id} lists its related tasks`)).toBe(true);
  expect(toolFailure(() => get(99)).kind).toBe("notFound");
  const self = toolFailure(() => addRelated(storage, R.related({ task_id: tool.id, related_id: tool.id })));
  expect(self.kind).toBe("invalidInput");
});

test("Task details and search hits link only live tasks", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const schema = create("Schema");
  const auth = create("Auth");
  const old = create("Old schema");
  const api = create("API", [schema.id, auth.id, old.id]);
  const ui = create("UI", [api.id]);
  const docs = create("Docs");
  const gone = create("Gone");
  addRelated(storage, R.related({ task_id: api.id, related_id: docs.id }));
  addRelated(storage, R.related({ task_id: gone.id, related_id: api.id }));
  const other = workspace(storage, "Other");
  const mobile = createTaskIn(storage, other.id)("Mobile", [api.id]);
  storage.setTaskStatus(taskId(schema.id), "in_progress");
  storage.concludeTask(taskId(schema.id), "Dropped", null);
  storage.archiveTask(taskId(old.id));
  storage.archiveTask(taskId(gone.id));
  storage.archiveWorkspace(other.id);
  const get = (id: number) => taskDetails(storage, R.getTask({ id }).id);
  const ids = (links: readonly { id: number }[]) => links.map((link) => link.id);

  const details = get(api.id);
  expect(details.task.dependsOn).toEqual([schema.id, auth.id]);
  expect(ids(details.dependsOn)).toEqual([schema.id, auth.id]);
  expect(details.blockedBy).toEqual([
    { id: auth.id, workspaceId: ws.id, title: "Auth", status: "planned", resolution: null },
  ]);
  expect(details.ready).toBe(false);
  expect(details.dependents).toEqual([{ id: ui.id, workspaceId: ws.id, title: "UI", status: "planned", resolution: null }]);
  expect(ids(details.related)).toEqual([docs.id]);
  expect([ids(get(ui.id).blockedBy), get(ui.id).ready, get(auth.id).ready]).toEqual([[api.id], false, true]);
  for (const missing of [old.id, gone.id, mobile.id, 999]) {
    expect(toolFailure(() => get(missing)).kind).toBe("notFound");
  }

  const [hit] = searchTasks(storage, R.searchTasks({ query: "API" })).tasks;
  expect([hit?.id, hit?.dependsOn, hit?.dependents, hit?.related]).toEqual([api.id, [schema.id, auth.id], [ui.id], [docs.id]]);
});

test("Tasks are listed across workspaces or for a requested workspace", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const schema = create("Schema");
  create("API", [schema.id]);

  const { tasks: all, more } = fullList(storage, {});
  expect(more).toBe(false);
  expect(all).toHaveLength(2);
  expect([all[0]?.dependentCount, all[0]?.unblocksDue]).toEqual([1, null]);
  expect(all[0]?.ready).toBe(true);
  expect(all[0]?.blockedBy).toEqual([]);
  expect(all[0]?.dependents).toEqual([
    { id: 2, workspaceId: ws.id, title: "API", status: "planned", resolution: null },
  ]);
  expect(all[1]?.ready).toBe(false);
  expect(all[1]?.blockedBy[0]?.id).toBe(schema.id);
  expect(all[1]?.dependents).toEqual([]);
  expect(all[1]?.title).toBe("API");
  expect(all[1]?.blockedBy[0]?.title).toBe("Schema");
  expect(toolFailure(() => fullList(storage, { workspace_id: 99 })).kind).toBe("notFound");
});

test("Task lists narrow by status and readiness and paginate before an ID", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const schema = create("Schema");
  const api = create("API", [schema.id]);
  const docs = create("Docs");
  const list = (request: object) => fullList(storage, request).tasks;
  const ids = (request: object) => listedIds(storage, request);

  expect(ids({ ready: true })).toEqual([schema.id, docs.id]);
  expect(ids({ ready: true, limit: 1 })).toEqual([docs.id]);
  expect(ids({ ready: false })).toEqual([api.id]);
  expect(ids({ limit: 2 })).toEqual([api.id, docs.id]);
  expect(fullList(storage, { limit: 2 }).more).toBe(true);
  expect(fullList(storage, { limit: 3 }).more).toBe(false);
  expect(fullList(storage, { ready: true, limit: 1 }).more).toBe(true);
  expect(ids({ limit: 2, before_id: api.id })).toEqual([schema.id]);
  expect(ids({ status: ["in_progress"] })).toEqual([]);
  expect(ids({ status: ["in_progress"], ready: true })).toEqual([]);
  const [listed] = list({ limit: 1, before_id: docs.id });
  expect(listed?.id).toBe(api.id);
  expect(listed?.blockedBy[0]?.id).toBe(schema.id);
  expect(listed?.ready).toBe(false);
  expect(toolFailure(() => list({ limit: 0 })).kind).toBe("invalidInput");
});

test("A task waiting until a time is ready only once the wait ends", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const schema = create("Schema");
  const docs = create("Docs");
  storage.waitTask(taskId(docs.id), Number.MAX_SAFE_INTEGER, null);
  const ids = (ready: boolean) => listedIds(storage, { ready });
  const details = () => taskDetails(storage, R.getTask({ id: docs.id }).id);

  expect(ids(true)).toEqual([schema.id]);
  expect(ids(false)).toEqual([docs.id]);
  const waiting = details();
  expect(waiting.ready).toBe(false);
  expect(waiting.blockedBy).toEqual([]);
  storage.endTaskWait(taskId(docs.id), null);
  expect(ids(true)).toEqual([schema.id, docs.id]);
  expect(details().ready).toBe(true);
});

/** A workspace whose ready tasks free work with and without due dates:
 * foundation <- middle <- launch (due 2027-01-10); wide <- two others; lone; soon (due 2026-12-20). */
function graphWithDueDates() {
  const { storage, ws } = storageWithWorkspace();
  const create = (title: string, depends_on: number[] = [], due_date: string | null = null) =>
    createTask(storage, R.createTask({ workspace_id: ws.id, task_type: "feat", title, depends_on, due_date })).id;
  const foundation = create("Foundation");
  const middle = create("Middle", [foundation]);
  const launch = create("Launch", [middle], "2027-01-10");
  const wide = create("Wide");
  const left = create("Left", [wide]);
  const right = create("Right", [wide]);
  const lone = create("Lone");
  const soon = create("Soon", [], "2026-12-20");
  return { storage, foundation, middle, launch, wide, left, right, lone, soon };
}

test("Order unblocks lists first the ready task whose dependents are due soonest, then by count", () => {
  const { storage, foundation, wide, lone, soon } = graphWithDueDates();
  const ranked = fullList(storage, { ready: true, order: "unblocks" });

  expect(ranked.tasks.map((task) => task.id)).toEqual([foundation, wide, lone, soon]);
  expect(ranked.more).toBe(false);
  expect([ranked.tasks[0]?.dependentCount, ranked.tasks[0]?.unblocksDue]).toEqual([2, "2027-01-10"]);
  expect([ranked.tasks[1]?.dependentCount, ranked.tasks[1]?.unblocksDue]).toEqual([2, null]);
  const first = fullList(storage, { ready: true, order: "unblocks", limit: 2 });
  expect([first.tasks.map((task) => task.id), first.more]).toEqual([[foundation, wide], true]);
});

test("Order due lists tasks by their own due date, those without one last", () => {
  const { storage, foundation, middle, launch, wide, left, right, lone, soon } = graphWithDueDates();

  expect(listedIds(storage, { order: "due" })).toEqual([soon, launch, foundation, middle, wide, left, right, lone]);
  expect(listedIds(storage, { order: "due", before_id: launch })).toEqual([foundation, middle]);
  const first = fullList(storage, { order: "due", limit: 2 });
  expect([first.tasks.map((task) => task.id), first.more]).toEqual([[soon, launch], true]);
});

test("Brief rows carry only what picking a task needs, links as IDs", () => {
  const { storage, foundation, middle, launch } = graphWithDueDates();
  const { tasks } = listTasks(storage, R.listTasks({ brief: true })) as TaskList<BriefTask>;
  const row = tasks.find((task) => task.id === middle);

  expect(Object.keys(row ?? {}).sort()).toEqual(
    [
      "id",
      "workspaceId",
      "title",
      "status",
      "ready",
      "dueDate",
      "dependsOn",
      "blockedBy",
      "dependents",
      "dependentCount",
      "unblocksDue",
    ].sort(),
  );
  expect(row).toMatchObject({
    title: "Middle",
    ready: false,
    dueDate: null,
    dependsOn: [foundation],
    blockedBy: [foundation],
    dependents: [launch],
    dependentCount: 1,
    unblocksDue: "2027-01-10",
  });
});

test("Without a limit, list_tasks lists the newest 50 matching tasks and says whether more match", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const ids = Array.from({ length: 51 }, (_, index) => create(`Task ${index + 1}`).id);

  const page = fullList(storage, {});
  expect([page.tasks.length, page.tasks[0]?.id, page.more]).toEqual([50, ids[1], true]);
  const older = fullList(storage, { before_id: ids[1] });
  expect([older.tasks.map((task) => task.id), older.more]).toEqual([[ids[0]], false]);
  const ready = fullList(storage, { ready: true });
  expect([ready.tasks.length, ready.more]).toEqual([50, true]);
  expect(fullList(storage, { limit: 51 }).more).toBe(false);
});

test("A search hit shows the task's conclusion, else the text that matched, else its newest note", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const excerptOf = (query: string) => searchTasks(storage, R.searchTasks({ query })).tasks[0]?.excerpt;
  const { id } = create("Storage layer");
  const note = (kind: "progress" | "decision", body: string) => storage.addTaskNote(taskId(id), kind, body);

  expect(excerptOf("storage")).toBeNull();
  note("decision", `${"가".repeat(300)} chose\n\nRedis over Memcached ${"나".repeat(300)}`);
  note("progress", "Measured the hit rate");
  const matched = excerptOf("redis chose");
  expect(matched?.from).toBe("decision");
  expect(matched?.text).toMatch(/^…가+ chose Redis over Memcached 나+…$/);
  expect(matched?.text).toHaveLength(EXCERPT_CHARS + 2);
  expect(excerptOf("storage")).toEqual({ from: "progress", text: "Measured the hit rate" });

  storage.setTaskStatus(taskId(id), "in_progress");
  storage.concludeTask(taskId(id), "Not needed: reads are fast enough", null);
  expect(excerptOf("redis")).toEqual({ from: "completionNote", text: "Not needed: reads are fast enough" });
});

test("A search hit's excerpt leaves out the task's title repeated at its start", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const excerptOf = (query: string) => searchTasks(storage, R.searchTasks({ query })).tasks[0]?.excerpt;
  const { id } = create("Cache `reads` layer");
  const note = (body: string) => storage.addTaskNote(taskId(id), "progress", body);

  note("## Cache reads layer (#12): Measured the hit rate");
  expect(excerptOf("cache")).toEqual({ from: "progress", text: "Measured the hit rate" });
  // A note that only repeats the title gives way to the next text.
  note("**Cache reads layer** #12.");
  expect(excerptOf("cache")).toEqual({ from: "progress", text: "Measured the hit rate" });
  // A longer word that begins like the title is not a repetition of it.
  note("Cache reads layers are slow");
  expect(excerptOf("cache")?.text).toBe("Cache reads layers are slow");
  note(`${"a ".repeat(100)}Cache reads layer: ${"b".repeat(30)} chose Redis ${"c ".repeat(200)}`);
  expect(excerptOf("chose redis")?.text).toMatch(/^…b{30} chose Redis [c ]+…$/);

  storage.setTaskStatus(taskId(id), "in_progress");
  storage.concludeTask(taskId(id), "#7 Cache reads layer — Cache reads layer: merged.", null);
  expect(excerptOf("cache")).toEqual({ from: "completionNote", text: "merged." });
});

test("A search hit shows where its other words matched, in the searched fields only", () => {
  const { storage, ws } = storageWithWorkspace();
  const id = taskId(createTaskIn(storage, ws.id)("Cache layer").id);
  const matchOf = (query: string, fields: string[] | null = null) =>
    searchTasks(storage, R.searchTasks({ query, fields })).tasks[0]?.match;
  storage.writeTaskNote(id, { kind: "decision", body: "Redis over Memcached", author: "agent", decidedBy: "agent" });
  storage.addTaskNote(id, "progress", `${"x ".repeat(200)}measured eviction ${"y ".repeat(200)}`);
  storage.setCriteria(id, [{ id: null, criterion: parseNewCriterion("Survives a restart", "manual", null) }]);
  storage.setTaskStatus(id, "in_progress");
  storage.concludeTask(id, "Reads are fast enough", null);

  expect(matchOf("cache reads fast")).toBeNull();
  expect(matchOf("cache redis")).toEqual({ from: "decision", text: "Redis over Memcached" });
  expect(matchOf("restart")).toEqual({ from: "criterion", text: "Survives a restart" });
  const eviction = matchOf("eviction");
  expect(eviction?.from).toBe("progress");
  expect(eviction?.text).toMatch(/^…[x ]+measured eviction [y ]+…$/);
  expect(eviction?.text.length).toBeLessThanOrEqual(MATCH_CHARS + 2);
  expect(matchOf("fast", ["conclusion"])).toBeNull();
  storage.updateTask({ ...storage.getTask(id)!, title: "Redis cache" });
  // The title shows the word, but it is not what was searched.
  expect(matchOf("redis", ["decisions"])).toEqual({ from: "decision", text: "Redis over Memcached" });
});

test("Matches are shown for the best hits while the reply stays short, and for all when fields are named", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  for (let n = 0; n < 10; n++) {
    const id = taskId(create(`Task ${n}`).id);
    storage.addTaskNote(id, "progress", `ledger ${"text ".repeat(40)}`);
    storage.concludeTask(id, "Done ".repeat(60), null);
  }
  const reply = searchTasks(storage, R.searchTasks({ query: "ledger" }));
  const shown = reply.tasks.map((hit) => hit.match !== null);
  expect(shown).toHaveLength(10);
  expect(shown).toEqual(shown.toSorted((a, b) => Number(b) - Number(a)));
  expect([shown[0], shown[9]]).toEqual([true, false]);
  expect(JSON.stringify(reply).length).toBeLessThanOrEqual(MATCHES_REPLY_CHARS);
  const narrowed = searchTasks(storage, R.searchTasks({ query: "ledger", fields: ["notes"] })).tasks;
  expect(narrowed.every((hit) => hit.match?.from === "progress")).toBe(true);
});

test("Fields must be known and not empty", () => {
  const { storage } = storageWithWorkspace();
  const request = (fields: string[]) => () => searchTasks(storage, R.searchTasks({ query: "cache", fields }));
  expect(request(["conclusions"])).toThrow(
    /unknown variant `conclusions`, expected one of `title`, `conclusion`, .*`documents`/,
  );
  expect(toolFailure(request([])).message).toBe("fields must name a field; leave it out to search every field");
});

test("A search hit names the document that has the words its own text lacks, with the passage", () => {
  const { storage, ws } = storageWithWorkspace();
  const { id } = createTaskIn(storage, ws.id)("Cache layer");
  const put = (name: string, body: string) => storage.putDocument(taskId(id), { name, source: "", body })[0].id;
  const documentOf = (query: string) => searchTasks(storage, R.searchTasks({ query })).tasks[0]?.document;
  storage.addTaskNote(taskId(id), "progress", "Measured the hit rate");
  const report = put("report",
    `# Cache layer\n\nLatency first. ${"x ".repeat(300)}\nEviction\nraises latency ${"y ".repeat(300)}`);
  const found = documentOf("cache latency eviction");
  expect(found).toMatchObject({ id: report, name: "report" });
  expect(found?.text).toMatch(/^…(x )+Eviction raises latency (y )+y?…$/);
  expect(found?.text.length).toBeLessThanOrEqual(EXCERPT_CHARS + 2);
  expect(documentOf("latency")?.text).toStartWith("Latency first. x");
  expect(documentOf("cache")).toBeNull();
  const named = put("Benchmarks", "Numbers of June");
  expect(documentOf("benchmarks")).toEqual({ id: named, name: "Benchmarks", text: "Numbers of June" });
});

test("A search hit shows only the lane and pull request refs, and ten tasks unless more are asked for", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const ids = Array.from({ length: 12 }, () => create("Ledger").id);
  const refs = ["lane:ledger", "branch:feat/ledger", "pr:https://example.com/pull/1", "worktree:/tmp/ledger"];
  storage.setTaskRefs(taskId(ids[11]), refs);
  const search = (limit: number | null) => searchTasks(storage, R.searchTasks({ query: "ledger", limit })).tasks;

  expect(search(null)).toHaveLength(10);
  expect(search(12)).toHaveLength(12);
  const hit = search(12).find((found) => found.id === ids[11]);
  expect(hit?.refs).toEqual(["lane:ledger", "pr:https://example.com/pull/1"]);
  expect(taskDetails(storage, ids[11]).task.refs).toEqual(refs);
});

test("A search reply stays within its length and lists the tasks that did not fit", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const ids = Array.from({ length: 30 }, (_, n) => {
    const { id } = create("Wide");
    storage.setTaskRefs(taskId(id), Array.from({ length: 4 }, (_, ref) => `lane:${10 + n}-${ref}-${"x".repeat(400)}`));
    return id;
  });
  const { tasks, omitted } = searchTasks(storage, R.searchTasks({ query: "wide", limit: 100 }));
  const length = JSON.stringify({ tasks, omitted }).length;
  expect(length).toBeLessThanOrEqual(SEARCH_REPLY_CHARS);
  expect(length + JSON.stringify(tasks[0]).length).toBeGreaterThan(SEARCH_REPLY_CHARS);
  expect([...tasks.map((task) => task.id), ...omitted]).toEqual(ids.toReversed());
});

test("A task number finds that task first in any workspace", () => {
  const { storage, ws } = storageWithWorkspace();
  const other = workspace(storage, "server");
  const numbered = createTaskIn(storage, other.id)("Deploy server");
  const number = String(numbered.id);
  const mention = createTaskIn(storage, ws.id)(`Follow up on ${number}`);
  const ids = (request: object) => searchTasks(storage, R.searchTasks(request)).tasks.map((hit) => hit.id);

  expect(ids({ query: number })).toEqual([numbered.id, mention.id]);
  expect(ids({ query: ` #${number} `, workspace_id: ws.id })).toEqual([numbered.id]);
  expect(ids({ query: number, workspace_id: ws.id })).toEqual([numbered.id, mention.id]);
  expect(ids({ query: number, status: "done" })).toEqual([]);
  expect(ids({ query: "999" })).toEqual([]);
});

test("A search limit of zero returns no tasks", () => {
  const { storage, ws } = storageWithWorkspace();
  createTaskIn(storage, ws.id)("Search schema");
  const limited = (limit: number | null) => searchTasks(storage, R.searchTasks({ query: "schema", limit })).tasks;

  expect(limited(0)).toHaveLength(0);
  expect(limited(null)).toHaveLength(1);
});

test("current_task finds the one live task naming a ref and rejects none or several", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const login = create("Login");
  const fix = create("Login fix");
  const archived = create("Old login");
  storage.setTaskRefs(taskId(login.id), ["lane:login", "pr:7", "lane:login"]);
  storage.setTaskRefs(taskId(fix.id), ["pr:7"]);
  storage.setTaskRefs(taskId(archived.id), ["lane:old", "pr:7"]);
  storage.archiveTask(taskId(archived.id));
  const other = workspace(storage, "Other");
  const shelved = createTaskIn(storage, other.id)("Shelved");
  storage.setTaskRefs(taskId(shelved.id), ["lane:shelved"]);
  storage.archiveWorkspace(other.id);
  const current = (ref: string) => currentTask(storage, R.currentTask({ ref }));

  expect(current(" lane:login ")).toMatchObject({ id: login.id, refs: ["lane:login", "pr:7", "lane:login"] });
  const none = toolFailure(() => current("lane:missing"));
  expect(none.message).toBe("ref \"lane:missing\" matches 0 tasks (); call get_task with the intended id, or current_task with a unique ref");
  const several = toolFailure(() => current("pr:7"));
  expect(several.kind).toBe(none.kind);
  expect(several.message).toBe(`ref "pr:7" matches 2 tasks (${login.id}, ${fix.id}); call get_task with the intended id, or current_task with a unique ref`);
  // Archived tasks and the tasks of archived workspaces are left out, as listAllTasks does.
  expect(toolFailure(() => current("lane:old")).message).toContain("matches 0 tasks ()");
  expect(toolFailure(() => current("lane:shelved")).message).toContain("matches 0 tasks ()");
  expect(toolFailure(() => currentTask(storage, R.currentTask({ ref: " " }))).kind).toBe("invalidInput");
});

test("Search leaves out archived tasks and tasks of archived workspaces", () => {
  const { storage, ws } = storageWithWorkspace();
  const create = createTaskIn(storage, ws.id);
  const live = create("Avatar upload");
  const archived = create("Avatar crop");
  storage.addRelated(taskId(live.id), taskId(archived.id));
  storage.archiveTask(taskId(archived.id));
  const other = workspace(storage, "Other");
  createTaskIn(storage, other.id)("Avatar resize");
  storage.archiveWorkspace(other.id);

  const hits = searchTasks(storage, R.searchTasks({ query: "avatar" })).tasks;
  expect(hits.map((hit) => hit.id)).toEqual([live.id]);
  expect(hits[0]?.related).toEqual([]);
});
