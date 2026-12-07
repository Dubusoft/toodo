import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createTask } from "./server";

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("not shown");
  return { ...found, right: found.x + found.width, bottom: found.y + found.height };
}

async function drag(page: Page, handle: Locator, dx: number, dy = 0) {
  const { x, y, width, height } = await box(handle);
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + dx / 2, y + height / 2 + dy / 2);
  await page.mouse.move(x + width / 2 + dx, y + height / 2 + dy);
  await page.mouse.up();
}

/** Which panel lies on top at the window point `x`, `y`: the chat, the details, or neither. */
async function topAt(page: Page, x: number, y: number) {
  return page.locator("body").evaluate((body, [px, py]) => {
    const hit = body.ownerDocument.elementFromPoint(px, py);
    if (hit?.closest("[data-chat]")) return "chat";
    if (hit?.closest("[data-details-sheet]")) return "details";
    return null;
  }, [x, y]);
}

/** The middle of where two boxes overlap. */
function overlap(a: Awaited<ReturnType<typeof box>>, b: Awaited<ReturnType<typeof box>>) {
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.right, b.right);
  const top = Math.max(a.y, b.y);
  const bottom = Math.min(a.bottom, b.bottom);
  expect(right).toBeGreaterThan(left);
  expect(bottom).toBeGreaterThan(top);
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

async function openBoth(app: Page, title: string) {
  await app.getByRole("button", { name: /^alpha/ }).click();
  await app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: title }).click();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  const details = app.getByRole("complementary", { name: "Task details" });
  await expect(chat).toBeVisible();
  await expect(details.getByText(title, { exact: true })).toBeVisible();
  // The chat opens with an animation; measure it at rest.
  await expect.poll(async () => (await chat.evaluate((element) => element.getAnimations().length))).toBe(0);
  return { chat, details };
}

test.use({ viewport: { width: 1920, height: 1000 } });

test.beforeEach(async ({ app }) => {
  // The scratch server has no Dori config; make chat available on each test's reload.
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
});

test("floats the chat over the details, each in its own place, with the one used last on top", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Stack the panels" });
  await app.reload();
  await app.getByRole("button", { name: /^alpha/ }).click();
  await app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: task.title }).click();
  const details = app.getByRole("complementary", { name: "Task details" });
  await expect(details.getByText(task.title, { exact: true })).toBeVisible();
  const alone = await box(details);

  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat).toBeVisible();
  await expect.poll(async () => (await chat.evaluate((element) => element.getAnimations().length))).toBe(0);
  const both = { chat: await box(chat), details: await box(details) };
  // The details keep the box they had alone; the chat keeps its corner and overlaps them.
  expect(both.details).toEqual(alone);
  expect(both.chat.right).toBeCloseTo(1920 - 16, 0);
  expect(both.chat.bottom).toBeCloseTo(1000 - 80, 0);
  const shared = overlap(both.chat, both.details);
  expect(await topAt(app, shared.x, shared.y)).toBe("chat");

  // Pressing in the details where the chat leaves them clear brings them to the front, and back.
  await app.mouse.click(both.details.x + 40, both.details.y + 20);
  expect(await topAt(app, shared.x, shared.y)).toBe("details");
  await app.mouse.click(both.chat.x + 60, both.chat.y + 22);
  expect(await topAt(app, shared.x, shared.y)).toBe("chat");
});

test("resizes the chat and the details on desktop, keeps them docked, and remembers the sizes", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Tune the chat layout" });
  await app.reload();
  const { chat, details } = await openBoth(app, task.title);
  const before = { chat: await box(chat), details: await box(details) };

  await drag(app, chat.getByRole("separator", { name: "Resize the chat", exact: true }), -80);
  const widened = { chat: await box(chat), details: await box(details) };
  expect(widened.chat.width).toBeCloseTo(before.chat.width + 80, 0);
  expect(widened.chat.right).toBeCloseTo(before.chat.right, 0);
  expect(widened.chat.bottom).toBeCloseTo(before.chat.bottom, 0);
  // The details stay put under the chat.
  expect(widened.details).toEqual(before.details);

  // Bring each panel forward from an exposed area before dragging its covered handle.
  await app.mouse.click(widened.details.x + 40, widened.details.y + 20);
  await drag(app, details.getByRole("separator", { name: "Resize the task details" }), -40);
  const grown = await box(details);
  expect(grown.width).toBeCloseTo(widened.details.width + 40, 0);
  expect(grown.right).toBeCloseTo(widened.details.right, 0);

  await app.mouse.click(widened.chat.x + 60, widened.chat.y + 22);
  await drag(app, chat.getByRole("separator", { name: "Resize the chat's height" }), 0, -80);
  const taller = await box(chat);
  expect(taller.height).toBeCloseTo(widened.chat.height + 80, 0);
  expect(taller.bottom).toBeCloseTo(before.chat.bottom, 0);

  await app.reload();
  const again = await openBoth(app, task.title);
  expect((await box(again.chat)).width).toBeCloseTo(widened.chat.width, 0);
  expect((await box(again.chat)).height).toBeCloseTo(taller.height, 0);
  expect((await box(again.details)).width).toBeCloseTo(grown.width, 0);
});

test("resizes the chat's width and height together from its top-left corner and remembers both", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Stretch the chat diagonally" });
  await app.reload();
  const { chat, details } = await openBoth(app, task.title);
  const before = { chat: await box(chat), details: await box(details) };
  const corner = chat.getByRole("separator", { name: "Resize the chat's width and height" });
  await expect(corner).toHaveCSS("cursor", "nwse-resize");

  await drag(app, corner, -80, -60);
  const after = { chat: await box(chat), details: await box(details) };
  expect(after.chat.width).toBeCloseTo(before.chat.width + 80, 0);
  expect(after.chat.height).toBeCloseTo(before.chat.height + 60, 0);
  expect(after.chat.right).toBeCloseTo(before.chat.right, 0);
  expect(after.chat.bottom).toBeCloseTo(before.chat.bottom, 0);
  expect(after.details).toEqual(before.details);

  await app.reload();
  const again = await openBoth(app, task.title);
  expect((await box(again.chat)).width).toBeCloseTo(after.chat.width, 0);
  expect((await box(again.chat)).height).toBeCloseTo(after.chat.height, 0);
});

test("keeps both panels on screen and part of the list in view however far they are dragged", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Stretch the panels" });
  await app.reload();
  const { chat, details } = await openBoth(app, task.title);

  await drag(app, chat.getByRole("separator", { name: "Resize the chat", exact: true }), -2000);
  await drag(app, details.getByRole("separator", { name: "Resize the task details" }), -2000);
  await drag(app, chat.getByRole("separator", { name: "Resize the chat's height" }), 0, -2000);
  await drag(app, chat.getByRole("separator", { name: "Resize the chat's width and height" }), -2000, -2000);
  const stretched = { chat: await box(chat), details: await box(details) };
  // The sidebar is 16rem wide; past it at least 12rem of the list stays in view.
  expect(stretched.details.x).toBeGreaterThanOrEqual(448);
  expect(stretched.chat.y).toBeGreaterThanOrEqual(0);
  expect(stretched.chat.right).toBeLessThanOrEqual(1920);

  // Dragging back moves the edge at once, with no dead stretch past the limit.
  await drag(app, chat.getByRole("separator", { name: "Resize the chat", exact: true }), 50);
  expect((await box(chat)).width).toBeCloseTo(stretched.chat.width - 50, 0);
});

test("resizes the sidebar on desktop within its limits and remembers the width", async ({ app }) => {
  const handle = app.getByRole("separator", { name: "Resize the sidebar", exact: true });
  const sidebar = app.locator("aside");
  const width = async () => (await box(sidebar)).width;
  const start = await width();

  await drag(app, handle, 80);
  await expect.poll(width).toBeCloseTo(start + 80, 0);

  await drag(app, handle, 2000);
  await expect.poll(width).toBeCloseTo(448, 0);
  await drag(app, handle, -2000);
  await expect.poll(width).toBeCloseTo(192, 0);

  await drag(app, handle, 100);
  await expect.poll(width).toBeCloseTo(292, 0);
  await app.reload();
  await expect.poll(width).toBeCloseTo(292, 0);

  await handle.dblclick();
  await expect.poll(width).toBeCloseTo(256, 0);
});

async function openTaskFromChat(app: Page, sizes: Record<string, number>, viewport: { width: number; height: number }, title: string) {
  await app.evaluate((saved) => localStorage.setItem("toodo-panel-sizes", JSON.stringify(saved)), sizes);
  await app.setViewportSize(viewport);
  await app.reload();
  await app.getByRole("button", { name: /^alpha/ }).click();
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat).toBeVisible();
  await expect.poll(async () => (await chat.evaluate((element) => element.getAnimations().length))).toBe(0);
  const alone = await box(chat);
  // The open chat covers the row's middle; click its title where the list shows.
  await app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: title }).click({ position: { x: 8, y: 8 } });
  const details = app.getByRole("complementary", { name: "Task details" });
  // The loading frame matches the same role; the title shows only once the sheet has loaded and handles Escape.
  await expect(details.getByText(title, { exact: true })).toBeVisible();
  return { chat, details, alone };
}

for (const viewport of [
  { width: 1920, height: 1000 },
  { width: 1440, height: 900 },
]) {
  test(`keeps the chat's and the details' sizes when a task opens under the chat at ${viewport.width}px wide`, async ({ app, server }) => {
    const task = await createTask(server, { workspaceId: 1, title: "Open under the chat" });
    const sizes = { "chat-width": 800, "details-width": 560 };
    const { chat, details, alone } = await openTaskFromChat(app, sizes, viewport, task.title);
    const both = { chat: await box(chat), details: await box(details) };
    expect(alone.width).toBeCloseTo(800, 0);
    // Each keeps its own size and place: the chat at the bottom right, the details along the right edge.
    expect(both.chat).toEqual(alone);
    expect(both.details.width).toBeCloseTo(560, 0);
    expect(both.details.right).toBeCloseTo(viewport.width - 16, 0);
    overlap(both.chat, both.details);
    expect(await app.evaluate(() => localStorage.getItem("toodo-panel-sizes"))).toBe(JSON.stringify(sizes));

    await app.keyboard.press("Escape");
    await expect(details).toBeHidden();
    expect(await box(chat)).toEqual(alone);
  });
}

for (const viewport of [
  { width: 900, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`leaves the panels at their default sizes at ${viewport.width}px wide`, async ({ app, server }) => {
    const task = await createTask(server, { workspaceId: 1, title: "Check the tablet layout" });
    await app.evaluate(() =>
      localStorage.setItem("toodo-panel-sizes", JSON.stringify({ "chat-width": 900, "details-width": 700 })),
    );
    await app.setViewportSize(viewport);
    await app.reload();
    if (viewport.width < 768) await app.getByRole("button", { name: "Open menu" }).click();
    await app.getByRole("button", { name: /^alpha/ }).click();
    await app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: task.title }).click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await expect(details).toBeVisible();
    await expect(details.getByRole("separator", { name: "Resize the task details" })).toBeHidden();
    if (viewport.width >= 768) {
      await app.getByRole("button", { name: /^Open chat/ }).click();
      const chat = app.getByRole("dialog", { name: "Chat" });
      await expect(chat).toBeVisible();
      await expect(chat.getByRole("separator", { name: "Resize the chat's width and height" })).toBeHidden();
    }
    const expected = viewport.width >= 768 ? Math.min(480, Math.max(360, viewport.width * 0.4), viewport.width - 32) : viewport.width;
    expect((await box(details)).width).toBeCloseTo(expected, 0);
  });
}
