import { expect, test } from "bun:test";
import { autopilotWarnings, contractWarnings } from "./autopilot-contract.ts";
import { createTask } from "./create.ts";
import * as R from "./requests.ts";
import { storageWithWorkspace } from "./tool-fixtures.ts";

const READY = {
  task_type: "feat",
  title: "Search",
  description: "Add search to `src/search.ts`.\n\n<details>Notes<br>more</details>",
  refs: ["owner:discord:1/2", "machine:build-1", "repo:Owner/Repo", "branch:search"],
  criteria: [{ text: "Search works", kind: "manual" }],
  autopilot: true,
};

function created(fields: object = {}) {
  const { storage, ws } = storageWithWorkspace();
  const task = createTask(storage, R.createTask({ workspace_id: ws.id, ...READY, ...fields }));
  return task;
}

test("A well-formed, unmarked, or done task gets no warnings", () => {
  expect(contractWarnings(created())).toEqual([]);
  expect(autopilotWarnings(created())).toEqual({});
  expect(contractWarnings(created({ autopilot: false, refs: [], criteria: [] }))).toEqual([]);
  expect(contractWarnings({ ...created({ refs: [] }), status: "done" })).toEqual([]);
});

test("A missing owner ref and missing criteria are named with their fix", () => {
  const warnings = contractWarnings(created({ refs: ["owner:"], criteria: [] }));
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("owner-ref-missing");
  expect(warnings[0]).toContain("update_task refs");
  expect(warnings[1]).toContain("criteria-missing");
  expect(warnings[1]).toContain("add_criterion");
});

test("Invalid repo and machine refs and conflicting contract refs are named", () => {
  const warnings = contractWarnings(created({ refs: [
    "owner:discord:1/2", "repo:not a repo", "repo:other/repo", "machine:-bad", "branch:a", "branch:b", "mode: ulw", "mode:ulw",
  ] }));
  expect(warnings).toEqual([
    expect.stringContaining('repo:not a repo is not a GitHub owner/name'),
    expect.stringContaining('remove_refs ["machine:-bad"]'),
    expect.stringContaining("branch: is given 2 different values (a, b)"),
  ]);
});

test("Placeholders left in the description are quoted, in code spans too", () => {
  const description = [
    "Write `notes/<date>.md` and read /home/<user name>/x.",
    "Fix <...> and <…>, steps 1..5, then PR #0.",
    "Keep <details> and <br> and a < b > c, version 1.2 and PR #10.",
  ].join("\n");
  const warnings = contractWarnings(created({ description }));
  const quoted = warnings.map((warning) => warning.match(/placeholder "(.*)"/)?.[1]);
  expect(quoted).toEqual(["<...>", "<…>,", "notes/<date>.md", "/home/<user name>/x.", "1..5,", "PR #0."]);
  expect(warnings[0]).toContain("update_task description");
});
