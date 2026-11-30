import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createTask, type ScratchServer } from "./server";

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("not shown");
  return { ...found, right: found.x + found.width, bottom: found.y + found.height };
}

type Box = Awaited<ReturnType<typeof box>>;
const overlaps = (a: Box, b: Box) => a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;

const titles = [
  "Plan the migration of every workspace to the new storage layout",
  "Review the notification settings for channels and threads on every device",
  "Collect the feedback on the resizable chat from the last two weeks",
];

/** The name a listed task's tooltip shows, `#<id> <title>`, from its item's text, which runs them together. */
const taskName = (text: string | null) => (text ?? "").replace(/^(#\d+)/, "$1 ");

/** Tasks a lane works on, which the chat lists under In progress. */
async function startTasks(server: ScratchServer, named: readonly string[]) {
  for (const [index, title] of named.entries()) {
    const task = await createTask(server, { workspaceId: 1, title });
    await server.mcp("start_task", { id: task.id, reason: "Working on it", refs: [`lane:tooltip-${index}`] });
  }
}

test.use({ viewport: { width: 1440, height: 900 } });

test("shows a cut chat list title to the right of its item, so the items above and below stay in reach", async ({
  app,
  server,
}, testInfo) => {
  await startTasks(server, titles);
  // Wide enough that the list shows beside the conversation.
  await app.evaluate(() => localStorage.setItem("toodo-panel-sizes", JSON.stringify({ "chat-width": 800 })));
  await app.reload();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect.poll(async () => await chat.evaluate((element) => element.getAnimations().length)).toBe(0);
  const list = chat.getByRole("list", { name: "In progress" });
  const items = list.getByRole("button");
  await expect(items).toHaveCount(titles.length);

  const item = items.nth(1);
  const at = await box(item);
  await app.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  const tooltip = app.getByRole("tooltip");
  await expect(tooltip).toHaveText(taskName(await item.textContent()));
  await expect.poll(async () => await tooltip.evaluate((element) => element.getAnimations().length)).toBe(0);
  const tip = await box(tooltip);
  // To the right of the item, over the conversation, level with it, and over no item of the list.
  expect(tip.x).toBeGreaterThanOrEqual(at.right);
  expect(tip.y).toBeLessThan(at.bottom);
  expect(tip.bottom).toBeGreaterThan(at.y);
  for (const other of await items.all()) expect(overlaps(tip, await box(other))).toBe(false);
  await testInfo.attach("tooltip beside the item", { body: await app.screenshot(), contentType: "image/png" });

  // Straight up onto the item above: the pointer reaches it, and its own tooltip replaces this one.
  const above = items.nth(0);
  const aboveTitle = (await above.textContent()) ?? "";
  const target = await box(above);
  expect(target.bottom).toBeLessThanOrEqual(at.y);
  const x = at.x + at.width / 2;
  const y = target.y + target.height / 2;
  await app.mouse.move(x, y, { steps: 8 });
  const hit = await list.evaluate(
    (element, [px, py]) => element.ownerDocument.elementFromPoint(px, py)?.closest("button")?.textContent ?? null,
    [x, y],
  );
  expect(hit).toBe(aboveTitle);
  await expect(tooltip).toHaveText(taskName(aboveTitle));
  await testInfo.attach("tooltip of the item above", { body: await app.screenshot(), contentType: "image/png" });
});

test("shows a cut chat list title to the left of its item when there is no room to its right", async ({
  app,
  server,
}, testInfo) => {
  // Long enough to be cut even when the list spans the whole chat.
  await startTasks(server, titles.map((title) => `${title}, ${title}`));
  // Narrow enough that the list fills the chat on its own, up against the window's right edge.
  await app.evaluate(() => localStorage.setItem("toodo-panel-sizes", JSON.stringify({ "chat-width": 600 })));
  await app.reload();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect.poll(async () => await chat.evaluate((element) => element.getAnimations().length)).toBe(0);
  await chat.getByRole("button", { name: "Channels" }).click();
  const list = chat.getByRole("list", { name: "In progress" });
  const items = list.getByRole("button");
  await expect(items).toHaveCount(titles.length);

  const item = items.nth(1);
  const at = await box(item);
  await app.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  const tooltip = app.getByRole("tooltip");
  await expect(tooltip).toHaveText(taskName(await item.textContent()));
  await expect.poll(async () => await tooltip.evaluate((element) => element.getAnimations().length)).toBe(0);
  const tip = await box(tooltip);
  expect(tip.right).toBeLessThanOrEqual(at.x);
  expect(tip.y).toBeLessThan(at.bottom);
  expect(tip.bottom).toBeGreaterThan(at.y);
  for (const other of await items.all()) expect(overlaps(tip, await box(other))).toBe(false);
  await testInfo.attach("tooltip left of the item", { body: await app.screenshot(), contentType: "image/png" });
});
