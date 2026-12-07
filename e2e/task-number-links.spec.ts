import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createTask } from "./server";

/** Where the evidence screenshots go, when `TASK_LINKS_SHOTS` names a directory. */
const shots = process.env.TASK_LINKS_SHOTS;

async function shoot(target: Page | Locator, name: string) {
  if (shots === undefined) return;
  mkdirSync(shots, { recursive: true });
  await target.screenshot({ type: "jpeg", quality: 55, path: `${shots}/${name}.jpg` });
}

/**
 * Shows the app as on a host with Dori set up, where the chat and the sticky notes are offered: the
 * scratch server runs without the host, so it has no Dori config to answer with.
 */
test.beforeEach(async ({ app }) => {
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
});

for (const { name, width, height } of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`opens a task from its number in chat messages on ${name}`, async ({ app, server }) => {
    await app.setViewportSize({ width, height });
    const target = await createTask(server, { workspaceId: 1, title: "Linked from the chat" });
    await server.mcp("reply_in_chat", { body: `Agent sees #${target.id}, not #999999, and \`code #${target.id}\`` });
    await server.rpc("send_chat_message", {
      place: { channel: 1 },
      body: `Owner sees #${target.id} and not #999999`,
      clientId: `links-${name}`,
      attachments: [],
    });
    await app.reload();
    await app.getByRole("button", { name: /^Open chat/ }).click();
    const chat = app.getByRole("dialog", { name: "Chat" });
    await expect(chat).toBeVisible();
    await expect.poll(async () => await chat.evaluate((element) => element.getAnimations().length)).toBe(0);

    const open = chat.getByRole("button", { name: `Open task #${target.id}: ${target.title}` });
    // One link in each of the agent's and the owner's message; neither the unknown number nor the agent's code span links.
    await expect(open).toHaveCount(2);
    await expect(chat.getByRole("button", { name: /^Open task #999999/ })).toHaveCount(0);
    await expect(chat.getByText("#999999").first()).toBeVisible();
    await expect(chat.locator("code", { hasText: `#${target.id}` })).toHaveCount(1);
    await expect(chat.locator("code").getByRole("button")).toHaveCount(0);
    await shoot(name === "desktop" ? chat : app, `chat-${name}`);

    await open.first().click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await expect(details.getByText(target.title).first()).toBeVisible();
    if (name === "mobile") await expect(chat).toBeHidden();
    await shoot(app, `detail-from-chat-${name}`);
  });

  test(`opens a task from its number in a sticky note on ${name}`, async ({ app, server }) => {
    await app.setViewportSize({ width, height });
    const target = await createTask(server, { workspaceId: 1, title: "Linked from a note" });
    await server.rpc("create_sticky_note", {
      note: { workspaceId: null, body: `Look at #${target.id}, not #999999, nor \`#${target.id}\``, clientId: `links-note-${name}` },
    });
    await app.reload();
    await app.getByRole("button", { name: /^Open sticky notes/ }).click();
    const board = app.getByRole("dialog", { name: "Sticky notes" });
    await expect(board).toBeVisible();
    await expect.poll(async () => await board.evaluate((element) => element.getAnimations().length)).toBe(0);

    const open = board.getByRole("button", { name: `Open task #${target.id}: ${target.title}` });
    await expect(open).toHaveCount(1);
    await expect(board.getByRole("button", { name: /^Open task #999999/ })).toHaveCount(0);
    await expect(board.getByText("#999999")).toBeVisible();
    await shoot(name === "desktop" ? board : app, `sticky-${name}`);

    await open.click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await expect(details.getByText(target.title).first()).toBeVisible();
    if (name === "mobile") await expect(board).toBeHidden();
  });
}
