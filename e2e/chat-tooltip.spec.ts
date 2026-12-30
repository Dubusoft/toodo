import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { ScratchServer } from "./server";

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("not shown");
  return { ...found, right: found.x + found.width, bottom: found.y + found.height };
}

type Box = Awaited<ReturnType<typeof box>>;
const overlaps = (a: Box, b: Box) => a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;

/**
 * Channel names as long as one may be (50 characters), in wide capitals, so the chat's list cuts
 * them even when it spans the chat.
 */
const names = [
  "WORKSPACE MIGRATION TO THE NEW STORAGE LAYOUT 2026",
  "NOTIFICATION SETTINGS FOR CHANNELS ON EVERY DEVICE",
];

/** Makes the channels the chat lists, in this order, after the one a fresh server starts with. */
async function createChannels(server: ScratchServer) {
  for (const name of names) await server.rpc("create_chat_channel", { name });
}

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ app }) => {
  // The scratch server has no Dori config; make the chat available on each test's reload.
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
});

test("shows a cut channel name at the cursor like a native tooltip, and the item below stays in reach", async ({
  app,
  server,
}, testInfo) => {
  await createChannels(server);
  // Wide enough that the list shows beside the conversation.
  await app.evaluate(() => localStorage.setItem("toodo-panel-sizes", JSON.stringify({ "chat-width": 800 })));
  await app.reload();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect.poll(async () => await chat.evaluate((element) => element.getAnimations().length)).toBe(0);
  const list = chat.getByRole("list", { name: "Channels" });

  const item = list.getByRole("button", { name: `#${names[0]}` });
  const at = await box(item);
  const cursor = { x: at.x + at.width / 3, y: at.y + at.height / 2 };
  await app.mouse.move(cursor.x, cursor.y);
  const tooltip = app.getByRole("tooltip");
  await expect(tooltip).toHaveText(`#${names[0]}`);
  await expect.poll(async () => await tooltip.evaluate((element) => element.getAnimations().length)).toBe(0);
  const tip = await box(tooltip);
  // Its top-left corner just below and right of the cursor, as a native tooltip opens.
  expect(Math.abs(tip.x - cursor.x)).toBeLessThanOrEqual(4);
  expect(tip.y).toBeGreaterThan(cursor.y + 10);
  expect(tip.y).toBeLessThan(cursor.y + 30);
  await testInfo.attach("tooltip at the cursor", { body: await app.screenshot(), contentType: "image/png" });

  // Straight down onto the item below, under the tooltip: the pointer reaches it, and its own tooltip replaces this one.
  const belowName = `#${names[1]}`;
  const below = list.getByRole("button", { name: belowName });
  const target = await box(below);
  expect(overlaps(tip, target)).toBe(true);
  const y = target.y + target.height / 2;
  await app.mouse.move(cursor.x, y, { steps: 8 });
  const hit = await list.evaluate(
    (element, [px, py]) => element.ownerDocument.elementFromPoint(px, py)?.closest("button")?.textContent ?? null,
    [cursor.x, y],
  );
  expect(hit).toBe(belowName);
  await expect(tooltip).toHaveText(belowName);
  const next = await box(tooltip);
  expect(next.y).toBeGreaterThan(y);
  await testInfo.attach("tooltip of the item below", { body: await app.screenshot(), contentType: "image/png" });
});

test("keeps a cut channel name's tooltip inside the window when the cursor is near its right edge", async ({
  app,
  server,
}, testInfo) => {
  await createChannels(server);
  // At its narrowest the list fills the chat on its own, up against the window's right edge.
  await app.evaluate(() => localStorage.setItem("toodo-panel-sizes", JSON.stringify({ "chat-width": 384 })));
  await app.reload();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect.poll(async () => await chat.evaluate((element) => element.getAnimations().length)).toBe(0);
  await chat.getByRole("button", { name: "Channels" }).click();
  const list = chat.getByRole("list", { name: "Channels" });

  const item = list.getByRole("button", { name: `#${names[1]}` });
  const at = await box(item);
  const cursor = { x: at.right - 12, y: at.y + at.height / 2 };
  await app.mouse.move(cursor.x, cursor.y);
  const tooltip = app.getByRole("tooltip");
  await expect(tooltip).toHaveText(`#${names[1]}`);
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
