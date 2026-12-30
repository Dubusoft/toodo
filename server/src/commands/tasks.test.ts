import { expect, test } from "bun:test";
import type { Task as ModelTask, Workspace } from "../domain/model.ts";
import type { Storage } from "../storage/storage.ts";
import { finish, memoryStorage, newTask, stored, workspace } from "../storage/storage-fixtures.ts";
import { commandFailure } from "./command-fixtures.ts";
import {
  closeNote, pause, pauseTask, reopenTask, requestResume, searchTasks, setCompletionNote, setTaskOutcome, startTask, updateTask, waitTask,
} from "./tasks.ts";
import { task } from "./types.ts";

function storageWithTask(): [Storage, ModelTask, Workspace] {
  const storage = memoryStorage();
  const ws = workspace(storage, "toodo");
  const created = storage.createTask(newTask(ws, "Add commands"));
  return [storage, storage.setTaskRefs(created.id, ["branch:feat/add-commands-1"]), ws];
}

function edit(id: number, title: string): Parameters<typeof updateTask>[1] {
  return {
    status: null, id, taskType: "feat", title, description: "",
    estimate: null, dueDate: null, labels: null, autopilot: null, criteria: null,
  };
}

test("Editing a task keeps its workflow fields", () => {
  const [storage, original] = storageWithTask();
  const edited = updateTask(storage, {
    ...edit(original.id, "  Fix commands "),
    taskType: "fix",
    description: "details",
    estimate: { unit: "days", amount: 3 },
    dueDate: " 2026-10-31 ",
  });
  expect(edited.title).toBe("Fix commands");
  expect(edited.dueDate).toBe("2026-10-31");
  expect(edited.estimate?.amount).toBe(3);
  expect(edited.taskType).toBe("fix");
  expect(edited.refs).toEqual(["branch:feat/add-commands-1"]);
  expect(task(stored(storage, original.id))).toEqual(edited);
});

/** A task marked for autopilot, started at 200 and paused at 300. */
function pausedAutopilotTask(): [Storage, ModelTask["id"], Workspace] {
  const [storage, { id, title }, ws] = storageWithTask();
  updateTask(storage, { ...edit(id, title), autopilot: true });
  storage.setClock(() => 200);
  startTask(storage, id, null, null);
  storage.setClock(() => 300);
  pauseTask(storage, id);
  storage.setClock(() => 400);
  return [storage, id, ws];
}

test("A resume request keeps the task planned with its first time until its status moves", () => {
  const [storage, id] = pausedAutopilotTask();
  waitTask(storage, id, 9_000, null);
  storage.writeTaskNote(id, { kind: "blocker", body: "The run ended early", author: "agent" });
  const requested = requestResume(storage, id);
  expect(requested).toMatchObject({ status: "planned", resumeRequestedAt: 400, wait: null });
  expect(requested.notes.find((note) => note.kind === "blocker")?.closedAt).toBe(400);
  storage.setClock(() => 500);
  expect(requestResume(storage, id).resumeRequestedAt).toBe(400);

  expect(startTask(storage, id, "Lane ap-1-1 resumed", null)).toMatchObject({ status: "in_progress", resumeRequestedAt: null });
  // The other device's press comes after the lane went on.
  expect(requestResume(storage, id)).toMatchObject({ status: "in_progress", resumeRequestedAt: null });
  expect(pauseTask(storage, id).resumeRequestedAt).toBeNull();
});

test("A wait or taking the task off autopilot drops its resume request", () => {
  const [storage, id] = pausedAutopilotTask();
  requestResume(storage, id);
  expect(updateTask(storage, edit(id, "Renamed")).resumeRequestedAt).toBe(400);
  expect(waitTask(storage, id, 9_000, null).resumeRequestedAt).toBeNull();
  requestResume(storage, id);
  expect(updateTask(storage, { ...edit(id, "Renamed"), autopilot: false }).resumeRequestedAt).toBeNull();
});

test("Pausing a task that waits to be resumed drops the request with its reason, so it can be asked for again", () => {
  const [storage, id] = pausedAutopilotTask();
  requestResume(storage, id);
  storage.setClock(() => 500);
  const paused = pause(storage, id, "Autopilot ap-1-1 did not start: contract-changed");
  expect(paused).toMatchObject({ status: "planned", resumeRequestedAt: null, milestones: { pausedAt: 500 } });
  expect(paused.timeline.at(-1)).toMatchObject({ status: "planned", reason: "Autopilot ap-1-1 did not start: contract-changed" });
  expect(commandFailure(() => pauseTask(storage, id)).code).toBe("rejected");
  storage.setClock(() => 600);
  expect(requestResume(storage, id).resumeRequestedAt).toBe(600);
});

test("Only a started autopilot task whose prerequisites are done can be asked to resume", () => {
  const [storage, id, ws] = pausedAutopilotTask();
  const fresh = storage.createTask({ ...newTask(ws, "Never started"), autopilot: true }).id;
  expect(commandFailure(() => requestResume(storage, fresh)).code).toBe("rejected");
  storage.addDependency(id, fresh);
  expect(commandFailure(() => requestResume(storage, id)).code).toBe("dependenciesNotDone");
  updateTask(storage, { ...edit(id, "Off"), autopilot: false });
  expect(commandFailure(() => requestResume(storage, id)).code).toBe("rejected");
  expect(stored(storage, id).resumeRequestedAt).toBeNull();
});

test("Closing a note resolves a blocker or withdraws a decision once, keeping what was written", () => {
  const [storage, { id }] = storageWithTask();
  const add = (kind: "blocker" | "decision", body: string) =>
    storage.writeTaskNote(id, { kind, body, author: "agent" }).note.id;
  const blocker = add("blocker", "Need a test account");
  const decision = add("decision", "Cache the token");

  closeNote(storage, id, blocker, "  The provider sent one ");
  const closed = closeNote(storage, id, decision, "  ");

  expect(closed.notes.map((note) => [note.kind, typeof note.closedAt, note.closedNote])).toEqual([
    ["blocker", "number", "The provider sent one"],
    ["decision", "number", null],
  ]);
  expect(commandFailure(() => closeNote(storage, id, blocker, "Again")).code).toBe("rejected");
  expect(task(stored(storage, id))).toEqual(closed);
});

test("Rewording a criterion without a reason records that none was given", () => {
  const [storage, original] = storageWithTask();
  const criteria = (inputs: Parameters<typeof updateTask>[1]["criteria"]) =>
    updateTask(storage, { ...edit(original.id, "Add commands"), criteria: inputs });
  const added = criteria([{ text: "Docs updated", kind: "manual" }]);
  expect(added.notes).toEqual([]);
  const id = added.criteria[0]?.id ?? 0;
  const reworded = criteria([{ id, text: "Guide updated" }]);
  expect(reworded.notes.map((note) => [note.kind, note.body])).toEqual([["decision",
    `Reworded completion criteria:\n- criterion ${id}: "Docs updated" -> "Guide updated"\nReason: none given`]]);
  expect(criteria([{ id }]).notes).toHaveLength(1);
});

test("Removing criteria records them with the reason, together with rewordings in one note", () => {
  const [storage, original] = storageWithTask();
  const criteria = (inputs: Parameters<typeof updateTask>[1]["criteria"], criteriaReason?: string) =>
    updateTask(storage, { ...edit(original.id, "Add commands"), criteria: inputs, criteriaReason });
  const added = criteria([
    { text: "Docs updated", kind: "manual" },
    { text: "Deployed", kind: "url", target: "https://example.com" },
    { text: "Tested", kind: "manual" },
  ]);
  const [docs, deployed, tested] = added.criteria.map((criterion) => criterion.id);
  const removed = criteria([{ id: docs }, { id: tested }]);
  expect(removed.notes.map((note) => [note.kind, note.body])).toEqual([["decision",
    `Removed completion criteria:\n- criterion ${deployed}: "Deployed" [url https://example.com]\nReason: none given`]]);
  const both = criteria([{ id: docs, text: "Guide updated" }], "Scope changed");
  expect(both.notes.map((note) => note.body).at(-1)).toBe([
    "Reworded completion criteria:",
    `- criterion ${docs}: "Docs updated" -> "Guide updated"`,
    "Removed completion criteria:",
    `- criterion ${tested}: "Tested"`,
    "Reason: Scope changed",
  ].join("\n"));
});

test("Searching finds a finished task by a word of its title", () => {
  const [storage, , ws] = storageWithTask();
  const old = storage.createTask(newTask(ws, "Migrate the legacy exporter"));
  finish(storage, old.id);
  expect(searchTasks(storage, "legacy", null)).toEqual([old.id]);
  expect(searchTasks(storage, "legacy exporter", 1)).toEqual([old.id]);
});

test("Searching one workspace leaves out the others before the limit", () => {
  const [storage, , ws] = storageWithTask();
  const own = storage.createTask({ ...newTask(ws, "Tidy up"), description: "once the ledger export is done" });
  const other = workspace(storage, "other");
  for (let i = 0; i < 25; i++) storage.createTask(newTask(other, "Ledger export"));
  expect(searchTasks(storage, "ledger export", 5)).not.toContain(own.id);
  expect(searchTasks(storage, "ledger export", 5, ws.id)).toEqual([own.id]);
});

test("Searching finds a task by a word that only its document has", () => {
  const [storage, original] = storageWithTask();
  expect(searchTasks(storage, "eviction", null)).toEqual([]);
  storage.putDocument(original.id, { name: "report", source: "lane:cache", body: "Eviction by age wins" });
  expect(searchTasks(storage, "eviction", null)).toEqual([original.id]);
});

test("Searching with documents names the document that adds words to a task, and no document for the others", () => {
  const [storage, original, ws] = storageWithTask();
  const titled = storage.createTask(newTask(ws, "Eviction"));
  storage.putDocument(titled.id, { name: "copy", source: "", body: "Eviction by age wins" });
  const [document] = storage.putDocument(original.id, {
    name: "report", source: "lane:cache", body: "# Result\n\n- **Eviction** by `age` wins",
  });
  expect(searchTasks(storage, "eviction", null, null, true)).toEqual([
    titled.id, { document, passage: "Result Eviction by age wins" },
  ]);
  expect(searchTasks(storage, "eviction", null)).toEqual([titled.id, original.id]);
});

test("A document found only by a link's address shows the address", () => {
  const [storage, original] = storageWithTask();
  storage.putDocument(original.id, { name: "report", source: "", body: "See [the run](https://example.com/quokka)" });
  expect(searchTasks(storage, "quokka", null, null, true)).toMatchObject([
    { passage: "See [the run](https://example.com/quokka)" },
  ]);
});

test("Searching with a blank query finds nothing", () => {
  const [storage] = storageWithTask();
  expect(searchTasks(storage, "   ", null)).toEqual([]);
});

test("Pausing moves a started task back to planned and keeps its branch", () => {
  const [storage, original] = storageWithTask();
  expect(commandFailure(() => pauseTask(storage, original.id)).kind).toBe("rejected");
  for (const status of ["in_progress", "in_review"] as const) {
    storage.setTaskStatus(original.id, "in_progress");
    if (status === "in_review") storage.setTaskStatus(original.id, status);
    const paused = pauseTask(storage, original.id);
    expect(paused.status).toBe("planned");
    expect(paused.refs).toEqual(["branch:feat/add-commands-1"]);
  }
});

test("Only a done task gets a trimmed completion note, and an empty one clears it", () => {
  const [storage, original] = storageWithTask();
  expect(commandFailure(() => setCompletionNote(storage, original.id, "Shipped")).kind).toBe("rejected");
  expect(commandFailure(() => setCompletionNote(storage, 999, "Shipped")).kind).toBe("notFound");
  finish(storage, original.id);
  const noted = setCompletionNote(storage, original.id, "  Cut login time in half\n");
  expect(noted.completionNote).toBe("Cut login time in half");
  expect(task(stored(storage, original.id))).toEqual(noted);
  expect(setCompletionNote(storage, original.id, " ").completionNote).toBeNull();
  expect(stored(storage, original.id).completionNote).toBeNull();
});

test("A planned task is concluded without starting it", () => {
  const [storage, original] = storageWithTask();
  expect(() => storage.completeTask(original.id, null, [])).toThrow("planned");
  const concluded = task(storage.concludeTask(original.id, "Not worth it", null));
  expect(concluded.status).toBe("done");
  expect(concluded.resolution).toBe("not_adopted");
  expect(concluded.completionNote).toBe("Not worth it");
  expect(concluded.timeline.every((event) => event.status !== "in_progress")).toBe(true);
  expect(concluded.timeline.at(-1)?.status).toBe("done");
});

test("The conclusion of a task that was not adopted can be edited but not cleared", () => {
  const [storage, original] = storageWithTask();
  storage.setTaskStatus(original.id, "in_progress");
  storage.concludeTask(original.id, "Too slow", null);
  expect(commandFailure(() => setCompletionNote(storage, original.id, " ")).kind).toBe("invalidInput");
  const edited = setCompletionNote(storage, original.id, "Twice as slow");
  expect(edited.completionNote).toBe("Twice as slow");
  expect(edited.resolution).toBe("not_adopted");
});

test("Reopening a concluded task pauses it and keeps the earlier outcome as a note", () => {
  const [storage, original] = storageWithTask();
  expect(commandFailure(() => reopenTask(storage, original.id, "Too early")).kind).toBe("rejected");
  storage.setTaskStatus(original.id, "in_progress");
  storage.concludeTask(original.id, "Too slow", null);
  expect(commandFailure(() => reopenTask(storage, original.id, "  ")).kind).toBe("invalidInput");

  const reopened = reopenTask(storage, original.id, " The cache helps after all ");

  expect(reopened.status).toBe("planned");
  expect(reopened.resolution).toBeNull();
  expect(reopened.completionNote).toBeNull();
  expect(reopened.refs).toEqual([...original.refs]);
  expect(reopened.notes.at(-1)?.body).toBe("Reopened: The cache helps after all\nIt was done as not_adopted: Too slow");
  const last = reopened.timeline.at(-1);
  expect(last?.reopened).toBe(true);
  expect(last?.status).toBe("planned");
  expect(reopened.milestones.completedAt).toBeNull();
  expect(reopened.milestones.reopenedAt).toBe(last?.at ?? -1);
  expect(reopened.milestones.pausedAt).toBe(last?.at ?? -1);
  expect(task(stored(storage, original.id))).toEqual(reopened);
  // A reopened task is started again like a paused one.
  storage.setTaskStatus(original.id, "in_progress");
});

test("A task whose dependents started on it is not reopened", () => {
  const [storage, original, ws] = storageWithTask();
  const dependent = storage.createTask(newTask(ws, "Build on commands"));
  finish(storage, original.id);
  storage.addDependency(dependent.id, original.id);
  storage.setTaskStatus(dependent.id, "in_progress");
  // Pausing the dependent does not undo that it started.
  storage.setTaskStatus(dependent.id, "planned");
  const before = stored(storage, original.id);

  const error = commandFailure(() => reopenTask(storage, original.id, "Missed a case"));

  expect(error.kind).toBe("rejected");
  expect(error.message).toContain(`#${dependent.id} (planned)`);
  expect(error.message).toContain("Set outcome");
  expect(stored(storage, original.id)).toEqual(before);
});

test("The outcome of a done task is corrected with a note and a record of the change", () => {
  const [storage, original] = storageWithTask();
  expect(commandFailure(() => setTaskOutcome(storage, original.id, "not_adopted", "Dropped")).kind).toBe("rejected");
  finish(storage, original.id);
  storage.setCompletionNote(original.id, "Shipped");
  const timeline = stored(storage, original.id).timeline;

  expect(commandFailure(() => setTaskOutcome(storage, original.id, "not_adopted", " ")).kind).toBe("invalidInput");
  expect(commandFailure(() => setTaskOutcome(storage, original.id, "merged", "Merged")).message).toContain("already done as merged");

  const corrected = setTaskOutcome(storage, original.id, "not_adopted", " Reverted the next day ");
  expect(corrected.resolution).toBe("not_adopted");
  expect(corrected.completionNote).toBe("Reverted the next day");
  expect(corrected.notes.at(-1)?.body).toBe(
    "Outcome changed from merged to not_adopted: Reverted the next day\nEarlier completion note: Shipped",
  );
  expect(stored(storage, original.id).timeline).toEqual(timeline);

  // Nothing records a merge, so merged is not an outcome it can claim.
  const merged = commandFailure(() => setTaskOutcome(storage, original.id, "merged", "Merged"));
  expect(merged.kind).toBe("rejected");
  expect(merged.message).toContain("completed");
  expect(setTaskOutcome(storage, original.id, "completed", "Deployed by hand").resolution).toBe("completed");
});

test("Editing a task rejects an empty title and an unknown task", () => {
  const [storage, original] = storageWithTask();
  expect(commandFailure(() => updateTask(storage, edit(original.id, " "))).kind).toBe("invalidInput");
  expect(commandFailure(() => updateTask(storage, edit(999, "Other"))).kind).toBe("notFound");
  expect(stored(storage, original.id)).toEqual(original);
});
