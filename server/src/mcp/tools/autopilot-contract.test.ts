import { expect, test } from "bun:test";
import { type ChatPlace, FIRST_CHANNEL } from "../../domain/chat.ts";
import { createChatChannel } from "../../storage/chat-channels.ts";
import { createChatThread } from "../../storage/chat-threads.ts";
import { postAgentMessage, postUserMessage } from "../../storage/chat.ts";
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
  return { storage, task };
}

function warned(fields: object = {}) {
  const { storage, task } = created(fields);
  return contractWarnings(storage, task);
}

test("A well-formed, unmarked, or done task gets no warnings", () => {
  expect(warned()).toEqual([]);
  const ready = created();
  expect(autopilotWarnings(ready.storage, ready.task)).toEqual({});
  expect(warned({ autopilot: false, refs: [], criteria: [] })).toEqual([]);
  const bare = created({ refs: [] });
  expect(contractWarnings(bare.storage, { ...bare.task, status: "done" })).toEqual([]);
});

test("A missing owner ref and missing criteria are named with their fix", () => {
  const warnings = warned({ refs: ["owner:"], criteria: [] });
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("owner-ref-missing");
  expect(warnings[0]).toContain("update_task refs");
  expect(warnings[1]).toContain("criteria-missing");
  expect(warnings[1]).toContain("add_criterion");
});

test("Owner refs of the Toodo chat must name the owner's message where they say", () => {
  const { storage, ws } = storageWithWorkspace();
  const { db } = storage;
  const general: ChatPlace = { kind: "channel", id: FIRST_CHANNEL };
  const other = createChatChannel(db, "other", 100);
  const thread = createChatThread(db, { channel: FIRST_CHANNEL, title: "Plan", task: null }, 100);
  const empty = createChatThread(db, { channel: FIRST_CHANNEL, title: "Quiet", task: null }, 100);
  const asked = postUserMessage(db, { place: general, body: "Go", clientId: "c1", attachments: [], replyTo: null }, 100);
  const inThread = postUserMessage(db, { place: { kind: "thread", id: thread.id }, body: "Go", clientId: "c2", attachments: [], replyTo: null }, 100);
  const answer = postAgentMessage(db, {
    place: general, body: "Sure", handles: [], actions: [], changeable: false, form: null, attachments: [],
  }, 100);
  postAgentMessage(db, {
    place: { kind: "thread", id: empty.id }, body: "Hi", handles: [], actions: [], changeable: false, form: null, attachments: [],
  }, 100);
  const warnings = (refs: string[]) => contractWarnings(
    storage,
    createTask(storage, R.createTask({ workspace_id: ws.id, ...READY, refs })),
  );

  for (const ref of [
    `owner:toodo:channel/${FIRST_CHANNEL}/${asked.id}`, `owner:toodo/${asked.id}`, `owner:toodo:${inThread.id}`,
    `owner:toodo:thread/${thread.id}/${inThread.id}`, `owner:toodo:thread/${thread.id}`,
  ]) {
    expect([ref, warnings([ref])]).toEqual([ref, []]);
  }

  const missing = warnings(["owner:toodo:999"]);
  expect(missing).toEqual([expect.stringContaining("(message 999 does not exist)")]);
  expect(missing[0]).toContain("owner-ref-unverified");
  expect(missing[0]).toContain('update_task remove_refs ["owner:toodo:999"] and refs ["owner:toodo:channel/<id>/<messageId>"]');
  expect(warnings([`owner:toodo:${answer.id}`])).toEqual([
    expect.stringContaining(`message ${answer.id} is not the owner's but the agent's`),
  ]);
  expect(warnings([`owner:toodo:channel/${other.id}/${asked.id}`])).toEqual([
    expect.stringContaining(`message ${asked.id} is in channel ${FIRST_CHANNEL}, not channel ${other.id}`),
  ]);
  expect(warnings([`owner:toodo:thread/${thread.id}/${asked.id}`])).toEqual([
    expect.stringContaining(`message ${asked.id} is in no thread, not thread ${thread.id}`),
  ]);
  expect(warnings([`owner:toodo:thread/${empty.id}`])).toEqual([
    expect.stringContaining(`thread ${empty.id} has no owner message`),
  ]);
  expect(warnings(["owner:toodo", "owner:toodo:0"])).toEqual([
    expect.stringContaining("(not a Toodo chat message ref)"),
    expect.stringContaining("(not a Toodo chat message ref)"),
  ]);

  // One owner ref that checks out, or one that cannot be checked, is enough: the failing one
  // is still named, but the executor does not refuse the task.
  for (const good of [`owner:toodo/${asked.id}`, "owner:discord:1/2"]) {
    const mixed = warnings([good, "owner:toodo:999"]);
    expect(mixed).toEqual([expect.stringContaining("owner:toodo:999 does not name the owner's message")]);
    expect(mixed[0]).not.toContain("owner-ref-unverified");
  }
  expect(warnings(["owner:discord:1/2"])).toEqual([]);
  expect(warnings(["owner:toodosomething"])).toEqual([]);
});

test("Invalid repo and machine refs and conflicting contract refs are named", () => {
  const warnings = warned({ refs: [
    "owner:discord:1/2", "repo:not a repo", "repo:other/repo", "machine:-bad", "branch:a", "branch:b", "mode: ulw", "mode:ulw",
  ] });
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
  const warnings = warned({ description });
  const quoted = warnings.map((warning) => warning.match(/placeholder "(.*)"/)?.[1]);
  expect(quoted).toEqual(["<...>", "<…>,", "notes/<date>.md", "/home/<user name>/x.", "1..5,", "PR #0."]);
  expect(warnings[0]).toContain("update_task description");
});
