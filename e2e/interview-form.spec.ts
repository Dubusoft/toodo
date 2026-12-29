import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { LaneConversationReply } from "../src/lib/lane-conversation";
import { SUPERVISOR_STATUS_EVENT, type SupervisorStatusSnapshot } from "../src/lib/supervisor-status";
import type { ScratchServer } from "./server";

/**
 * Where screenshots go when `TOODO_E2E_SHOTS` is set, by default each test's output directory;
 * a normal run writes no files.
 */
const shotsDir = process.env.TOODO_E2E_SHOTS_DIR;
const shots = Boolean(process.env.TOODO_E2E_SHOTS);

const title = "Pick the storage plan";

/** A form shaped like the one Dori asks for an interview's undecided items. */
const form = {
  title,
  items: [
    {
      id: "D1",
      question: "Which database should the service store its records in?",
      details: [
        { label: "Background", text: "The service keeps about a million records and grows slowly." },
        { label: "Reason", text: "SQLite needs no separate server and fits the size." },
        { label: "Impact", text: "Changing it later means a data migration." },
      ],
      options: ["SQLite in the data directory", "Postgres on the shared host", "Files as JSON"],
      recommend: 1,
      allow_text: true,
    },
    {
      id: "D2",
      question: "How often should backups run?",
      details: [
        { label: "Background", text: "Backups currently run by hand." },
        { label: "Reason", text: "A daily backup bounds the loss to one day." },
      ],
      options: ["Daily", "Hourly"],
      recommend: 1,
      allow_text: true,
    },
    {
      id: "D3",
      question: "Where should backups be kept?",
      details: [
        { label: "Background", text: "The host has one disk." },
        { label: "Impact", text: "A copy off the host survives a disk failure." },
      ],
      options: ["On the same disk", "In object storage", "On a second machine"],
      recommend: 2,
      allow_text: true,
    },
  ],
};

type Message = { id: number; formOf?: { messageId: number; answers: unknown[]; note: string | null } | null };
type FormMessage = { id: number; form: { draft: { item: string; choice: number | null; text: string | null }[] } };

/** A task with a thread, and the agent's message in it carrying the form. */
async function askForm(server: ScratchServer) {
  const task = await server.mcp<{ id: number }>("create_task", {
    workspace_id: 1,
    title,
    task_type: "feat",
    description: "## Purpose\n\nChoose storage.\n\n## Background\n\nNone.",
  });
  const thread = await server.rpc<{ id: number; channelId: number }>("create_chat_thread", {
    thread: { title, taskId: task.id },
  });
  const asked = await server.mcp<{ id: number }>("reply_in_chat", {
    thread_id: thread.id,
    body: `[Interview] ${title} - 3 decisions`,
    form,
  });
  return { task, asked };
}

/**
 * Shows the app as on a host with Dori set up, where the chat and the Agents page are offered: the scratch server
 * runs without the host, so it has no Dori config to answer with.
 */
async function withDori(app: Page) {
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
}

/**
 * Opens task `taskId`'s details from a link and its work with Open work: for a task without a lane, its thread in the
 * chat, the one place the chat shows a task's thread.
 */
async function openWork(app: Page, server: ScratchServer, taskId: number) {
  await app.goto(`${server.url}/?task=${taskId}`);
  await app.getByRole("complementary", { name: "Task details" }).getByRole("button", { name: "Open work" }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat.getByRole("heading", { name: new RegExp(`^#${taskId} `) })).toBeVisible();
  await settle(app);
  return chat;
}

/**
 * Gives task `taskId` an open, working lane `laneKey` as the Dori status would, with an empty conversation: the
 * scratch server runs no supervisor, so the status stream sends this one snapshot (the app follows it again when it
 * ends) and the lane's runner, which reads the conversation, is answered for.
 *
 * Over plain HTTP the tabs share the status stream in a SharedWorker, whose requests no route sees, so the page
 * goes without one, as on a browser that has none, and fetches the stream itself.
 */
async function withLane(app: Page, taskId: number, laneKey: string) {
  await app.addInitScript(() => Reflect.deleteProperty(globalThis, "SharedWorker"));
  const snapshot: SupervisorStatusSnapshot = {
    at: Date.now(),
    status: [],
    quota: null,
    lanes: [
      {
        key: laneKey,
        status: "working",
        task: taskId,
        machine: "local",
        model: null,
        ageMin: 5,
        progress: null,
        screen: null,
      },
    ],
  };
  await app.route(/\/api\/supervisor\/status(\?|$)/, (route) =>
    route.fulfill({
      headers: { "content-type": "text/event-stream" },
      body: `event: ${SUPERVISOR_STATUS_EVENT}\ndata: ${JSON.stringify(snapshot)}\n\n`,
    }),
  );
  const conversation: LaneConversationReply = { ok: true, conversation: { entries: [], more: false, state: "idle" } };
  await app.route(new RegExp(`/api/supervisor/lanes/${laneKey}/conversation(\\?|$)`), (route) =>
    route.fulfill({ json: conversation }),
  );
}

/** Waits until no animation runs, so what is measured or captured is at rest. */
async function settle(app: Page) {
  await expect.poll(() => app.locator("body").evaluate((body) => body.ownerDocument.getAnimations().length)).toBe(0);
}

/**
 * The card of the agent's message that carries the form, in `scope` (the chat or a lane's conversation), which shows
 * the form inline: its tabs, the item or review the tab shows, and the buttons under it.
 */
function formCard(scope: Locator) {
  return scope.getByRole("article").filter({ has: scope.page().getByRole("tablist", { name: "Questions" }) });
}

/** The answers the server took from the form's submission, as the agent reads them. */
async function submittedAnswers(server: ScratchServer) {
  const taken = await server.mcp<Message[] | { messages: Message[] }>("take_pending");
  const pending = Array.isArray(taken) ? taken : taken.messages;
  return pending.flatMap((message) => (message.formOf ? [message.formOf] : []));
}

test("answers an interview form in one card, keeps its draft, and submits every answer", async ({ app, server }) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await withDori(app);
  const { task, asked } = await askForm(server);
  const chat = await openWork(app, server, task.id);

  // One card for the whole form, no card per item.
  await expect(chat.getByText("0 of 3 answered", { exact: true })).toHaveCount(1);
  await expect(chat.getByRole("tablist", { name: "Questions" })).toHaveCount(1);
  const card = formCard(chat);
  await expect(card).toHaveCount(1);
  const tabs = card.getByRole("tab");
  await expect(tabs).toHaveCount(4);
  // Items the asker did not number are labelled by their place.
  for (const [index, name] of ["1/3", "2/3", "3/3", "Review"].entries()) {
    await expect(tabs.nth(index)).toContainText(name);
  }
  // It opens on the first item not yet answered.
  await expect(card.getByRole("tab", { name: /^1\/3/ })).toHaveAttribute("aria-selected", "true");
  await expect(card.getByRole("heading", { name: form.items[0].question })).toBeVisible();
  for (const detail of form.items[0].details) await expect(card.getByText(detail.label, { exact: true })).toBeVisible();
  await expect(card.getByText("Recommended", { exact: true })).toHaveCount(1);

  // Q1: an option that is not the recommended one; Q2: a text of the owner's own.
  await card.getByRole("radio", { name: /Postgres on the shared host/ }).check();
  await card.getByRole("tab", { name: /^2\/3/ }).click();
  await card.getByRole("textbox", { name: "Write your own" }).fill("Every six hours");
  await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);

  // Answers that rest are saved as the form's draft on the server.
  await expect
    .poll(async () => (await server.rpc<FormMessage>("get_chat_message", { id: asked.id })).form.draft, { timeout: 10_000 })
    .toEqual([
      { item: "D1", choice: 2, text: null },
      { item: "D2", choice: null, text: "Every six hours" },
    ]);

  // A reload shows the form with the draft.
  await app.reload();
  const again = await openWork(app, server, task.id);
  await expect(again.getByText("2 of 3 answered", { exact: true })).toHaveCount(1);
  const reopened = formCard(again);
  // The first unanswered item opens first.
  await expect(reopened.getByRole("tab", { name: /^3\/3/ })).toHaveAttribute("aria-selected", "true");
  await reopened.getByRole("tab", { name: /^1\/3/ }).click();
  await expect(reopened.getByRole("radio", { name: /Postgres on the shared host/ })).toBeChecked();
  await reopened.getByRole("tab", { name: /^2\/3/ }).click();
  await expect(reopened.getByRole("textbox", { name: "Write your own" })).toHaveValue("Every six hours");

  // Review: one left, filled with its recommendation, then submitted.
  await reopened.getByRole("tab", { name: "Review" }).click();
  await expect(reopened.getByText("1 not answered yet")).toBeVisible();
  const submit = reopened.getByRole("button", { name: "Submit", exact: true });
  await expect(submit).toBeDisabled();
  await reopened.getByRole("button", { name: "Rest as recommended" }).click();
  await expect(reopened.getByText("Every question is answered.")).toBeVisible();
  await reopened.getByRole("textbox", { name: "Add a note" }).fill("  Keep the backups encrypted.  ");
  await submit.click();
  // The review then says when the answers were submitted, and takes a change to correct them.
  await expect(reopened.getByText(/^Submitted .*The form closes/)).toBeVisible();
  await expect(reopened.getByRole("button", { name: "Submitted", exact: true })).toBeDisabled();

  expect(await submittedAnswers(server)).toEqual([
    {
      messageId: asked.id,
      answers: [
        { item: "D1", choice: 2, text: null },
        { item: "D2", choice: null, text: "Every six hours" },
        { item: "D3", choice: 2, text: null },
      ],
      note: "Keep the backups encrypted.",
    },
  ]);
});

test("answers an interview form in the conversation of its task's lane", async ({ app, server }) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  await withDori(app);
  const { task, asked } = await askForm(server);
  const laneKey = `ap-${task.id}-1`;
  await withLane(app, task.id, laneKey);

  // A task with a lane opens its work on the Agents page's lane screen, whose conversation holds the thread's form.
  await app.goto(`${server.url}/?task=${task.id}`);
  await app.getByRole("complementary", { name: "Task details" }).getByRole("button", { name: "Open work" }).click();
  const lane = app.getByRole("region", { name: `Lane ${laneKey}` });
  await expect(lane.getByRole("radio", { name: "Conversation" })).toBeChecked();
  const conversation = lane.getByRole("region", { name: `Conversation of ${laneKey}` });
  await expect(app.getByRole("dialog", { name: "Chat" })).toHaveCount(0);
  await expect(conversation.getByText("0 of 3 answered", { exact: true })).toHaveCount(1);

  const card = formCard(conversation);
  await expect(card.getByRole("tab", { name: /^1\/3/ })).toHaveAttribute("aria-selected", "true");
  await card.getByRole("radio", { name: /Postgres on the shared host/ }).check();
  await card.getByRole("tab", { name: "Review" }).click();
  await expect(card.getByText("2 not answered yet")).toBeVisible();
  await card.getByRole("button", { name: "Rest as recommended" }).click();
  await expect(card.getByText("Every question is answered.")).toBeVisible();
  await card.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(card.getByText(/^Submitted .*The form closes/)).toBeVisible();

  expect(await submittedAnswers(server)).toEqual([
    {
      messageId: asked.id,
      answers: [
        { item: "D1", choice: 2, text: null },
        { item: "D2", choice: 1, text: null },
        { item: "D3", choice: 2, text: null },
      ],
      note: null,
    },
  ]);
});

for (const { width, height } of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  for (const scheme of ["light", "dark"] as const) {
    test(`captures the interview form at ${width}px in ${scheme}`, async ({ app, server }, testInfo) => {
      test.skip(!shots, "set TOODO_E2E_SHOTS to capture screenshots");
      const outputDir = shotsDir ?? testInfo.outputPath("shots");
      mkdirSync(outputDir, { recursive: true });
      const shot = (n: number) => app.screenshot({ path: path.join(outputDir, `${width}-${scheme}-${n}.png`) });
      await app.setViewportSize({ width, height });
      // The app follows the system's color scheme until a theme is chosen in Settings.
      await app.emulateMedia({ colorScheme: scheme });
      await withDori(app);
      const { task } = await askForm(server);
      const chat = await openWork(app, server, task.id);
      await expect(app.locator("html")).toHaveClass(scheme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      const card = formCard(chat);
      await expect(card.getByText("0 of 3 answered", { exact: true })).toBeVisible();
      await shot(1);

      await expect(card.getByText("Recommended", { exact: true })).toBeVisible();
      await card.getByRole("textbox", { name: "Write your own" }).scrollIntoViewIfNeeded();
      await expect(card.getByRole("textbox", { name: "Write your own" })).toBeInViewport();
      await settle(app);
      await shot(2);

      await card.getByRole("radio", { name: /Postgres on the shared host/ }).check();
      await card.getByRole("tab", { name: "Review" }).click();
      await expect(card.getByText("2 not answered yet")).toBeVisible();
      await settle(app);
      await shot(3);
    });
  }
}
