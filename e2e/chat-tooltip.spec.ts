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

/** Tasks a lane works on, which the chat lists under Opened. */
async function startTasks(server: ScratchServer, named: readonly string[]) {
  for (const [index, title] of named.entries()) {
    const task = await createTask(server, { workspaceId: 1, title });
    await server.mcp("start_task", { id: task.id, reason: "Working on it", refs: [`lane:tooltip-${index}`] });
  }
}

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ app }) => {
  // The scratch server has no Dori config; make the chat available on each test's reload.
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
});

test("shows a cut chat list title at the cursor like a native tooltip, and the item below stays in reach", async ({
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
  const list = chat.getByRole("list", { name: "Opened" });
  const items = list.getByRole("button");
  await expect(items).toHaveCount(titles.length);

  const item = items.nth(0);
  const at = await box(item);
  const cursor = { x: at.x + at.width / 3, y: at.y + at.height / 2 };
  await app.mouse.move(cursor.x, cursor.y);
  const tooltip = app.getByRole("tooltip");
  await expect(tooltip).toHaveText(taskName(await item.textContent()));
  await expect.poll(async () => await tooltip.evaluate((element) => element.getAnimations().length)).toBe(0);
  const tip = await box(tooltip);
  // Its top-left corner just below and right of the cursor, as a native tooltip opens.
  expect(Math.abs(tip.x - cursor.x)).toBeLessThanOrEqual(4);
  expect(tip.y).toBeGreaterThan(cursor.y + 10);
  expect(tip.y).toBeLessThan(cursor.y + 30);
  await testInfo.attach("tooltip at the cursor", { body: await app.screenshot(), contentType: "image/png" });

  // Straight down onto the item below, under the tooltip: the pointer reaches it, and its own tooltip replaces this one.
  const below = items.nth(1);
  const belowTitle = (await below.textContent()) ?? "";
  const target = await box(below);
  expect(overlaps(tip, target)).toBe(true);
  const y = target.y + target.height / 2;
  await app.mouse.move(cursor.x, y, { steps: 8 });
  const hit = await list.evaluate(
    (element, [px, py]) => element.ownerDocument.elementFromPoint(px, py)?.closest("button")?.textContent ?? null,
    [cursor.x, y],
  );
  expect(hit).toBe(belowTitle);
  await expect(tooltip).toHaveText(taskName(belowTitle));
  const next = await box(tooltip);
  expect(next.y).toBeGreaterThan(y);
  await testInfo.attach("tooltip of the item below", { body: await app.screenshot(), contentType: "image/png" });
});

test("keeps a cut chat list title's tooltip inside the window when the cursor is near its right edge", async ({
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
  const list = chat.getByRole("list", { name: "Opened" });
  const items = list.getByRole("button");
  await expect(items).toHaveCount(titles.length);

  const item = items.nth(1);
  const at = await box(item);
  const cursor = { x: at.right - 12, y: at.y + at.height / 2 };
  await app.mouse.move(cursor.x, cursor.y);
  const tooltip = app.getByRole("tooltip");
  await expect(tooltip).toHaveText(taskName(await item.textContent()));
  await expect.poll(async () => await tooltip.evaluate((element) => element.getAnimations().length)).toBe(0);
  const tip = await box(tooltip);
  const viewport = app.viewportSize();
  if (viewport === null) throw new Error("no viewport");
  // Shifted left to stay in the window, still under the cursor rather than over it.
  expect(tip.x).toBeGreaterThanOrEqual(0);
  expect(tip.right).toBeLessThanOrEqual(viewport.width);
  expect(tip.y).toBeGreaterThan(cursor.y);
  await testInfo.attach("tooltip at the window's right edge", { body: await app.screenshot(), contentType: "image/png" });
});
