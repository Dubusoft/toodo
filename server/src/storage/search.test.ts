import { expect, test } from "bun:test";
import { parseNewCriterion } from "../domain/criteria.ts";
import { taskId } from "../domain/model.ts";
import { expectFailure, memoryStorage, newTask, workspace } from "./storage-fixtures.ts";
import { SEARCH_FIELDS } from "./search.ts";
import type { SearchField, TaskSearch } from "./search.ts";
import type { Storage } from "./storage.ts";

function search(storage: Storage, query: string, filters: Partial<TaskSearch> = {}) {
  return storage.searchTaskHits({ query, workspace: null, status: null, limit: 20, ...filters }).map(({ task }) => task);
}

test("Search ranks title matches first and filters by workspace, status, and limit", () => {
  const storage = memoryStorage();
  const primary = workspace(storage);
  const other = workspace(storage, "Other");
  const titled = storage.createTask(newTask(primary, "Deploy the server", { description: "Use systemd" }));
  const described = storage.createTask(newTask(other, "Write docs", { description: "How to deploy it" }));
  const unrelated = storage.createTask(newTask(primary, "Unrelated", { description: "Nothing here" }));
  expect(search(storage, "deploy")).toEqual([titled.id, described.id]);
  expect(search(storage, "DEPLOY server")).toEqual([titled.id, described.id]);
  expect(search(storage, "deploy nothing")).toEqual([titled.id, unrelated.id, described.id]);
  expect(search(storage, "deploy nothing zzz")).toEqual([titled.id, unrelated.id, described.id]);
  expect(search(storage, "   ")).toEqual([]);
  storage.setTaskStatus(described.id, "in_progress");
  expect(search(storage, "deploy", { workspace: other.id })).toEqual([described.id]);
  expect(search(storage, "deploy", { status: "planned" })).toEqual([titled.id]);
  expect(search(storage, "deploy", { limit: 1 })).toEqual([titled.id]);
  expect(search(storage, "deploy nothing zzz", { workspace: other.id, limit: 1 })).toEqual([described.id]);
  expect(search(storage, "deploy nothing zzz", { status: "in_progress", limit: 1 })).toEqual([described.id]);
});

test("Search matches words shorter than three characters with LIKE", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const deploy = storage.createTask(newTask(ws, "\uc11c\ubc84 \ubc30\ud3ec"));
  const dry = storage.createTask(newTask(ws, "Other", { description: "\ube68\ub798 \ub9d0\ub9ac\uae30" }));
  const ci = storage.createTask(newTask(ws, "Speed up CI", { description: "100% cached_build" }));
  expect(search(storage, "\ubc30\ud3ec")).toEqual([deploy.id]);
  expect(search(storage, "\ub9d0\ub9ac")).toEqual([dry.id]);
  expect(search(storage, "\ubc30\ud3ec \uc11c\ubc84")).toEqual([deploy.id]);
  expect(search(storage, "ci")).toEqual([ci.id]);
  expect(search(storage, "CI speed")).toEqual([ci.id]);
  expect(search(storage, "\ub9d0\ub9ac\uae30")).toEqual([dry.id]);
  expect(search(storage, "%")).toEqual([ci.id]);
  expect(search(storage, "d_")).toEqual([ci.id]);
  expect(search(storage, "_x")).toEqual([]);
});

test("Korean short words rank title matches first, and contiguous trigrams match", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const searchWord = "\uac80\uc0c9";
  const improve = "\uac1c\uc120";
  const feature = "\uae30\ub2a5";
  const titled = storage.createTask(newTask(ws, `${searchWord} ${feature} ${improve}`));
  const described = storage.createTask(newTask(ws, "Search documentation", {
    description: `${searchWord} ${feature}${improve} ${feature}\u00c9`,
  }));
  const shortOnly = storage.createTask(newTask(ws, "Search examples", { description: searchWord }));
  expect(search(storage, searchWord)).toEqual([titled.id, shortOnly.id, described.id]);
  expect(search(storage, `${searchWord}\u0085${improve}`)).toEqual([titled.id, described.id, shortOnly.id]);
  expect(search(storage, `${feature}\uac1c`)).toEqual([described.id]);
  // FTS5 folds the accented letter; SQLite's LIKE only folds ASCII.
  expect(search(storage, `${feature}\u00e9`)).toEqual([described.id]);
});

test("Partial matches score even below half the query, with more weight for rare words and titles", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const three = storage.createTask(newTask(ws, "alpha bravo charlie"));
  const titleTwo = storage.createTask(newTask(ws, "alpha bravo"));
  const bodyTwo = storage.createTask(newTask(ws, "Other", { description: "bravo charlie" }));
  const one = storage.createTask(newTask(ws, "alpha"));
  const ranked = [three.id, titleTwo.id, bodyTwo.id, one.id];
  expect(search(storage, "alpha bravo charlie delta")).toEqual(ranked);
  expect(search(storage, "alpha bravo charlie delta", { limit: 2 })).toEqual([three.id, titleTwo.id]);
  expect(search(storage, "alpha bravo charlie delta echo")).toEqual(ranked);
  const rare = storage.createTask(newTask(ws, "delta"));
  storage.createTask(newTask(ws, "alpha"));
  expect(search(storage, "alpha delta", { limit: 1 })).toEqual([rare.id]);
});

test("A task with three quarters of the words comes before one with a single rare word", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  for (let i = 0; i < 20; i++) storage.createTask(newTask(ws, "Other", { description: "alpha bravo" }));
  const most = storage.createTask(newTask(ws, "Colors", { description: "alpha bravo charlie" }));
  for (let i = 0; i < 20; i++) storage.createTask(newTask(ws, "Other", { description: "charlie" }));
  const rare = storage.createTask(newTask(ws, "Delta"));
  expect(search(storage, "alpha bravo charlie delta", { limit: 2 })).toEqual([most.id, rare.id]);
});

test("A particle match follows the original even when the stem is in the title", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const word = "\uac80\uc0c9";
  const original = `${word}\uc744`;
  const exact = storage.createTask(newTask(ws, "Documentation", { description: original }));
  const bare = storage.createTask(newTask(ws, word));
  expect(search(storage, `“${original}?”`)).toEqual([exact.id, bare.id]);
  expect(search(storage, `${original} missing`)).toEqual([exact.id, bare.id]);
  expect(search(storage, `${word}\uc5d0\uc11c`)).toEqual([bare.id, exact.id]);
  expect(search(storage, "\uac80\uc744")).toEqual([]);
  storage.updateTask({ ...bare, title: `${word} documentation` });
  expect(search(storage, `${original} documentation missing`)).toEqual([exact.id, bare.id]);
});

test("Distinct title stems can outweigh scattered forms, but repeated inflections cannot", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const title = storage.createTask(newTask(ws, "amber violet indigo"));
  const body = storage.createTask(newTask(ws, "Colors", {
    description: "amber\ub97c violet\uc5d0 indigo\ub294 amber\uc740",
  }));
  expect(search(storage, "amber\ub97c violet\uc5d0 indigo\ub294 missing absent")).toEqual([title.id, body.id]);
  // Three of four words as written.
  expect(search(storage, "amber\ub97c violet\uc5d0 indigo\ub294 missing")).toEqual([body.id, title.id]);
  expect(search(storage, "amber\ub97c violet\uc5d0 amber\uc740 missing")).toEqual([body.id, title.id]);
});

test("Korean predicate endings and attached particles retain a searchable root", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const paint = storage.createTask(newTask(ws, "\uc0c9\uce60"));
  const soft = storage.createTask(newTask(ws, "\ubd80\ub4dc\ub7fd\ub2e4"));
  const suitable = storage.createTask(newTask(ws, "\uc54c\ub9de\ub2e4"));
  const suit = storage.createTask(newTask(ws, "\uc5b4\uc6b8\ub9ac\ub2e4"));
  const code = storage.createTask(newTask(ws, "CLI 42"));
  // The other hit prevents a no-results compound fallback from masking a missed inflection.
  const other = storage.createTask(newTask(ws, "Other"));
  for (const [root, endings, expected] of [
    // A past question, passive, conditional honorific, polite request, connective and nominalizations.
    ["\uc0c9\uce60", [
      "\ud588\ub098\uc694", "\ub418\uc5c8\ub2e4", "\ud558\uc168\ub2e4\uba74", "\ud574\uc8fc\uc2dc\uaca0\uc5b4\uc694",
      "\ud558\ub294\ub370", "\ud558\uae30\ub97c", "\ud568", "\ud588\uc744\uae4c\uc694",
      "\ud558\uc138\uc694", "\ud574\uc8fc\uc138\uc694", "\ud569\ub2c8\ub2e4", "\ud558\uc600\uc2b5\ub2c8\ub2e4",
    ], paint],
    // An adjective and a verb with conditional and connective endings.
    ["\ubd80\ub4dc\ub7fd", ["\ub2e4\uba74", "\uace0", "\uc9c0\ub9cc"], soft],
    ["\uc54c\ub9de", ["\uc558\ub2e4", "\uc73c\uba74", "\uc74c", "\uc558\uc5b4\uc694"], suitable],
    ["\uc5b4\uc6b8\ub9ac", ["\uba74", "\ub2c8\uae4c", "\uae30"], suit],
    ["42", ["\uc5d0\uc11c\ubd80\ud130", "\uae4c\uc9c0\ub294"], code],
    ["CLI", ["\ub85c\ub9cc", "\uc5d0\uc11c\ub3c4"], code],
  ] as const) {
    for (const ending of endings) {
      expect(search(storage, `${root}${ending} other`)).toEqual([other.id, expected.id]);
    }
  }
});

test("Sentence punctuation leaves filenames, lane keys and PR URLs intact", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const target = storage.createTask(newTask(ws, "Fix index.ts"));
  storage.setTaskRefs(target.id, ["lane:ap-12", "pr:https://example.org/repo/pull/12"]);
  storage.createTask(newTask(ws, "index.js lane:ap-13 pr:https://example.org/repo/pull/13"));
  for (const query of ["index.ts.", "lane:ap-12,", "pr:https://example.org/repo/pull/12?"]) {
    expect(search(storage, query)).toEqual([target.id]);
  }
});

test("Compound words can find separated parts only when the intact search misses", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const first = "\uc11c\ubc84";
  const second = "\ubc30\ud3ec";
  const separate = storage.createTask(newTask(ws, `${first} ${second} build cache`));
  expect(search(storage, `${first}${second}`)).toEqual([separate.id]);
  expect(search(storage, `${first}\ub4e4\uc774`)).toEqual([separate.id]);
  expect(search(storage, "buildCache")).toEqual([separate.id]);
  const intact = storage.createTask(newTask(ws, `${first}${second} buildCache`));
  expect(search(storage, `${first}${second}`)).toEqual([intact.id]);
  expect(search(storage, "buildCache")).toEqual([intact.id]);
});

test("Full matches come before partial ones, and a single word has no partial matches", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const partial = storage.createTask(newTask(ws, "alpha bravo"));
  const full = storage.createTask(newTask(ws, "Other", { description: "alpha bravo charlie" }));
  const newerPartial = storage.createTask(newTask(ws, "alpha charlie"));
  expect(search(storage, "alpha bravo charlie")).toEqual([full.id, newerPartial.id, partial.id]);
  expect(search(storage, "bravo").sort((x, y) => x - y)).toEqual([partial.id, full.id]);
  expect(search(storage, "zzz")).toEqual([]);
});

test("Short words only rank by how many of them the title contains", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const both = storage.createTask(newTask(ws, "\uac80\uc0c9 \uae30\ub2a5"));
  const newer = storage.createTask(newTask(ws, "\uac80\uc0c9 \ubaa9\ub85d", { description: "\uae30\ub2a5" }));
  expect(search(storage, "\uac80\uc0c9 \uae30\ub2a5")).toEqual([both.id, newer.id]);
});

test("Words of a task's text and documents count together, after tasks with every word in their own text", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const own = storage.createTask(newTask(ws, "Other", { description: "alpha bravo charlie" }));
  const spread = storage.createTask(newTask(ws, "alpha"));
  const [document] = storage.putDocument(spread.id, { name: "report", source: "", body: "alpha Bravo and charlie" });
  const some = storage.createTask(newTask(ws, "alpha bravo"));
  // Two of the three words in a title lead too, and there they count more than in a document.
  expect(search(storage, "alpha bravo charlie")).toEqual([own.id, some.id, spread.id]);
  const hits = storage.searchTaskHits({ query: "alpha bravo charlie", workspace: null, status: null, limit: 20 });
  // Only the words that the task's own text lacks are the document's.
  expect(hits.map((hit) => hit.document)).toEqual([null, null, { id: document.id, words: ["bravo", "charlie"] }]);
  expect(search(storage, "alpha bravo charlie", { limit: 1 })).toEqual([own.id]);
  expect(search(storage, "bravo", { status: "done" })).toEqual([]);
  storage.createTask(newTask(ws, "Other", { description: "bravo charlie" }));
  expect(search(storage, "alpha bravo charlie", { limit: 3 })).toEqual([own.id, some.id, spread.id]);
});

test("Search strips surrounding punctuation without interpreting operators or wildcards", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const quoted = storage.createTask(newTask(ws, 'Parse "quoted" (NOT* ready)'));
  const plain = storage.createTask(newTask(ws, "Ready to go"));
  expect(search(storage, "ready)")).toEqual([plain.id, quoted.id]);
  for (const query of ['"quoted"', "(NOT*", '"quoted" NOT*', "NOT", '"', "*"]) {
    expect(search(storage, query)).toEqual([quoted.id]);
  }
  for (const query of ["AND", "OR", "NEAR(a b)", "title:ready", "^re"]) {
    expect(search(storage, query)).toEqual([]);
  }
  expect(search(storage, "ready").sort((a, b) => a - b)).toEqual([quoted.id, plain.id]);
});

test("A search can be limited to fields, for short words too", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const words = {
    title: "\uac00\ub098", conclusion: "\ub2e4\ub77c", decisions: "\ub9c8\ubc14", description: "\uc0ac\uc544",
    criteria: "\uc790\ucc28", notes: "\uce74\ud0c0", refs: "\ud30c\ud558", documents: "\uac70\ub108",
  };
  // Each field holds a word of its own and one of two characters at the very end.
  const own = (field: SearchField) => `${field}word ${words[field]}`;
  const { id } = storage.createTask(newTask(ws, own("title"), { description: own("description") }));
  storage.createTask(newTask(ws, "Other"));
  storage.addTaskNote(id, "progress", own("notes"));
  storage.writeTaskNote(id, { kind: "decision", body: own("decisions"), author: "agent", decidedBy: "agent" });
  storage.setTaskRefs(id, [own("refs")]);
  storage.setCriteria(id, [{ id: null, criterion: parseNewCriterion(own("criteria"), "manual", null) }]);
  storage.putDocument(id, { name: "report", source: "", body: own("documents") });
  storage.concludeTask(id, own("conclusion"), null);
  for (const field of SEARCH_FIELDS) {
    const others = SEARCH_FIELDS.filter((other) => other !== field);
    for (const query of [words[field], `${field}word`, own(field), `${words[field]} missing`]) {
      expect(search(storage, query)).toEqual([id]);
      expect(search(storage, query, { fields: [field] })).toEqual([id]);
      expect(search(storage, query, { fields: others })).toEqual([]);
    }
  }
  expect(search(storage, "titleword documentsword", { fields: ["title", "documents"] })).toEqual([id]);
});

test("Only decisions in force are in decisions; closed ones and the server's own are in notes", () => {
  const storage = memoryStorage();
  const { id } = storage.createTask(newTask(workspace(storage), "Palette"));
  const decide = (body: string, supersedes: number | null = null) =>
    storage.writeTaskNote(id, { kind: "decision", body, author: "agent", decidedBy: "agent", supersedes }).note;
  const found = (query: string) =>
    (["decisions", "notes"] as const).filter((field) => search(storage, query, { fields: [field] }).length > 0);
  const first = decide("Use blue");
  expect(found("blue")).toEqual(["decisions"]);
  const second = decide("Use green", first.id);
  expect([found("blue"), found("green")]).toEqual([["notes"], ["decisions"]]);
  storage.closeTaskNote(id, second.id, "Low contrast");
  expect(found("green")).toEqual(["notes"]);
  storage.addTaskNote(id, "decision", "Criterion changed");
  expect(found("criterion")).toEqual(["notes"]);
});

test("A word in the title, conclusion, or decisions counts for more than in the notes", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const add = (title: string) => storage.createTask(newTask(ws, title)).id;
  const [title, conclusion, decision, note] = [add("alpha"), add("One"), add("Two"), add("Three")];
  storage.addTaskNote(note, "progress", "alpha");
  storage.writeTaskNote(decision, { kind: "decision", body: "alpha", author: "agent", decidedBy: "agent" });
  storage.concludeTask(conclusion, "alpha", null);
  const ids = search(storage, "alpha");
  expect([ids[0], ids[3]]).toEqual([title, note]);
});

test("A title with two thirds of the words comes before a task with a rarer word", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  for (let i = 0; i < 20; i++) storage.createTask(newTask(ws, "Other", { description: "alpha bravo" }));
  const titled = storage.createTask(newTask(ws, "alpha bravo")).id;
  const rare = storage.createTask(newTask(ws, "charlie")).id;
  expect(search(storage, "alpha bravo charlie", { limit: 2 })).toEqual([titled, rare]);
  // One of three words in the title is not enough.
  expect(search(storage, "alpha charlie delta", { limit: 1 })).toEqual([rare]);
});

test("Words close together come before the same words scattered over a text", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  const filler = "x ".repeat(100);
  const add = (title: string, description: string) => storage.createTask(newTask(ws, title, { description })).id;
  const near = add("One", `alpha bravo ${filler}`);
  const titled = add("Other bravo", `${filler} alpha`);
  const scattered = add("Two", `alpha ${filler} bravo`);
  // Without closeness, the newer of two equal tasks comes first; a title is close to every text of its task.
  expect(search(storage, "alpha bravo missing")).toEqual([titled, near, scattered]);
  const [report] = storage.putDocument(add("Three", ""), { name: "report", source: "", body: `${filler} alpha bravo` });
  const [spread] = storage.putDocument(add("Four", ""), { name: "report", source: "", body: `alpha ${filler} bravo` });
  expect(search(storage, "alpha bravo missing", { fields: ["documents"] })).toEqual([report.taskId, spread.taskId]);
});

test("With other words, a Korean word also matches by its first two syllables, after its longer forms", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  // "disappearing" finds "disappeared" by the root the two share.
  const root = "\uc0ac\ub77c";
  const start = storage.createTask(newTask(ws, "Other", { description: `${root}\uc84c\ub2e4` }));
  const whole = storage.createTask(newTask(ws, "Other", { description: `${root}\uc9c0\ub294` }));
  expect(search(storage, `${root}\uc9c0\ub294 missing`)).toEqual([whole.id, start.id]);
  expect(search(storage, `${root}\uc9c0\ub294`)).toEqual([whole.id]);
});

test("The search index follows edits, notes, refs, and deletes", () => {
  const storage = memoryStorage();
  const task = storage.createTask(newTask(workspace(storage), "Add login"));
  expect(search(storage, "login")).toEqual([task.id]);
  storage.updateTask({ ...task, title: "Add sign-in", description: "Replace passwords" });
  expect(search(storage, "login")).toEqual([]);
  storage.addTaskNote(task.id, "decision", "Use OAuth");
  storage.setTaskRefs(task.id, ["pr:42"]);
  expect(search(storage, "oauth")).toEqual([task.id]);
  expect(search(storage, "pr:42")).toEqual([task.id]);
  storage.deleteTask(task.id);
  expect(search(storage, "sign")).toEqual([]);
});

test("Related links go both ways across workspaces and never block", () => {
  const storage = memoryStorage();
  const earlier = storage.createTask(newTask(workspace(storage), "Research search"));
  const later = storage.createTask(newTask(workspace(storage, "Other"), "Add search"));
  storage.addRelated(later.id, earlier.id);
  storage.addRelated(earlier.id, later.id);
  expect(storage.listRelations()).toEqual([[earlier.id, later.id]]);
  storage.ensureReady(later.id);
  expect(storage.setTaskStatus(later.id, "in_progress").status).toBe("in_progress");
  expectFailure(() => storage.addRelated(later.id, later.id), { kind: "self_relation", task: later.id });
  expectFailure(() => storage.addRelated(later.id, taskId(99)), { kind: "task_not_found", task: 99 });
  storage.removeRelated(later.id, earlier.id);
  expect(storage.listRelations()).toEqual([]);
  storage.addRelated(later.id, earlier.id);
  storage.archiveTask(earlier.id);
  expect(storage.listRelations()).toEqual([]);
  storage.restoreTask(earlier.id);
  expect(storage.listRelations()).toEqual([[earlier.id, later.id]]);
  storage.deleteTask(earlier.id);
  expect(storage.listRelations()).toEqual([]);
});
