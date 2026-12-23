import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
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

type Message = { id: number; formOf?: { messageId: number; answers: unknown[] } | null };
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
  return { task, thread, asked };
}

/**
 * Shows the app as on a host with Dori set up, where the chat is offered (the scratch server has no Dori config),
 * and opens the chat on `thread` after a reload.
 */
async function openThread(app: Page, thread: { id: number; channelId: number }) {
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
  await app.evaluate(
    (place) => localStorage.setItem("toodo-chat-place", JSON.stringify(place)),
    { channel: thread.channelId, thread: thread.id },
  );
  await app.reload();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat).toBeVisible();
  await settle(app);
  return chat;
}

/** Waits until no animation runs, so what is measured or captured is at rest. */
async function settle(app: Page) {
  await expect.poll(() => app.locator("body").evaluate((body) => body.ownerDocument.getAnimations().length)).toBe(0);
}

function formDialog(app: Page) {
  return app.getByRole("dialog", { name: title });
}

test("answers an interview form in one dialog, keeps its draft, and submits every answer", async ({ app, server }) => {
  await app.setViewportSize({ width: 1280, height: 800 });
  const { thread, asked } = await askForm(server);
  const chat = await openThread(app, thread);

  // One entry card for the whole form, no card per item.
  await expect(chat.getByText("0 of 3 answered", { exact: true })).toHaveCount(1);
  await expect(chat.getByRole("button", { name: "Open", exact: true })).toHaveCount(1);
  await expect(chat.getByText(form.items[0].question)).toHaveCount(0);
  await expect(chat.getByRole("button", { name: form.items[0].options[0] })).toHaveCount(0);

  await chat.getByRole("button", { name: "Open", exact: true }).click();
  const dialog = formDialog(app);
  await expect(dialog).toBeVisible();
  const tabs = dialog.getByRole("tab");
  await expect(tabs).toHaveCount(4);
  for (const [index, name] of ["Q1", "Q2", "Q3", "Review"].entries()) {
    await expect(tabs.nth(index)).toContainText(name);
  }
  // It opens on the first item not yet answered.
  await expect(dialog.getByRole("tab", { name: /^Q1/ })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByRole("heading", { name: form.items[0].question })).toBeVisible();
  for (const detail of form.items[0].details) await expect(dialog.getByText(detail.label, { exact: true })).toBeVisible();
  await expect(dialog.getByText("Recommended", { exact: true })).toHaveCount(1);

  // Q1: an option that is not the recommended one; Q2: a text of the owner's own.
  await dialog.getByRole("radio", { name: /Postgres on the shared host/ }).check();
  await dialog.getByRole("tab", { name: /^Q2/ }).click();
  await dialog.getByRole("textbox", { name: "Write your own" }).fill("Every six hours");
  await expect(dialog.getByRole("radio", { checked: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();

  // Closing saves the draft on the server.
  await expect
    .poll(async () => (await server.rpc<FormMessage>("get_chat_message", { id: asked.id })).form.draft, { timeout: 10_000 })
    .toEqual([
      { item: "D1", choice: 2, text: null },
      { item: "D2", choice: null, text: "Every six hours" },
    ]);

  // A reload reopens the form with the draft.
  const again = await openThread(app, thread);
  await expect(again.getByText("2 of 3 answered", { exact: true })).toHaveCount(1);
  await again.getByRole("button", { name: "Open", exact: true }).click();
  const reopened = formDialog(app);
  // The first unanswered item opens first.
  await expect(reopened.getByRole("tab", { name: /^Q3/ })).toHaveAttribute("aria-selected", "true");
  await reopened.getByRole("tab", { name: /^Q1/ }).click();
  await expect(reopened.getByRole("radio", { name: /Postgres on the shared host/ })).toBeChecked();
  await reopened.getByRole("tab", { name: /^Q2/ }).click();
  await expect(reopened.getByRole("textbox", { name: "Write your own" })).toHaveValue("Every six hours");

  // Review: one left, filled with its recommendation, then submitted.
  await reopened.getByRole("tab", { name: "Review" }).click();
  await expect(reopened.getByText("1 not answered yet")).toBeVisible();
  const submit = reopened.getByRole("button", { name: "Submit", exact: true });
  await expect(submit).toBeDisabled();
  await reopened.getByRole("button", { name: "Rest as recommended" }).click();
  await expect(reopened.getByText("Every question is answered.")).toBeVisible();
  await submit.click();
  await expect(reopened).toBeHidden();

  const taken = await server.mcp<Message[] | { messages: Message[] }>("take_pending");
  const pending = Array.isArray(taken) ? taken : taken.messages;
  const submitted = pending.filter((message) => message.formOf);
  expect(submitted).toHaveLength(1);
  expect(submitted[0].formOf).toEqual({
    messageId: asked.id,
    answers: [
      { item: "D1", choice: 2, text: null },
      { item: "D2", choice: null, text: "Every six hours" },
      { item: "D3", choice: 2, text: null },
    ],
  });
  await expect(chat.getByText("Submitted", { exact: true })).toBeVisible();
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
      const { thread } = await askForm(server);
      const chat = await openThread(app, thread);
      await expect(app.locator("html")).toHaveClass(scheme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      await expect(chat.getByText("0 of 3 answered", { exact: true })).toBeVisible();
      await shot(1);

      await chat.getByRole("button", { name: "Open", exact: true }).click();
      const dialog = formDialog(app);
      await expect(dialog.getByText("Recommended", { exact: true })).toBeVisible();
      await dialog.getByRole("textbox", { name: "Write your own" }).scrollIntoViewIfNeeded();
      await expect(dialog.getByRole("textbox", { name: "Write your own" })).toBeInViewport();
      await settle(app);
      await shot(2);

      await dialog.getByRole("radio", { name: /Postgres on the shared host/ }).check();
      await dialog.getByRole("tab", { name: "Review" }).click();
      await expect(dialog.getByText("2 not answered yet")).toBeVisible();
      await settle(app);
      await shot(3);
    });
  }
}
