import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createTask } from "./server";

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("not shown");
  return { ...found, right: found.x + found.width, bottom: found.y + found.height };
}

/**
 * Shows the app as on a host with Dori set up, where the chat is offered: the scratch server runs
 * without the host, so it has no Dori config to answer with. Each test reloads before it opens the chat.
 */
test.beforeEach(async ({ app }) => {
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
});

async function openChat(app: Page) {
  await app.getByRole("button", { name: /^Open chat/ }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat).toBeVisible();
  // The chat opens with an animation; measure it at rest.
  await expect.poll(async () => await chat.evaluate((element) => element.getAnimations().length)).toBe(0);
  return chat;
}

/** The input box around the composer's input, attach and send buttons, which the `#` menu opens above. */
function composer(input: Locator) {
  return input.locator("xpath=ancestor::div[contains(@class, 'rounded-2xl')][1]");
}

/** The menu opens just above the composer's input box, as wide as it, wherever the `#` is typed. */
async function expectAboveComposer(menu: Locator, input: Locator) {
  const shown = await box(menu);
  const target = await box(composer(input));
  expect(shown.bottom).toBeLessThanOrEqual(target.y);
  expect(shown.x).toBeCloseTo(target.x, 0);
  expect(shown.width).toBeCloseTo(target.width, 0);
}

/** The task numbers the `#` menu lists, in order. */
async function listedNumbers(menu: Locator) {
  const texts = await menu.getByRole("option").allTextContents();
  return texts.map((text) => Number(/^#(\d+)/.exec(text)?.[1]));
}

/** The composer's draft, with the trailing space a completion leaves. */
async function draft(input: Locator) {
  return (await input.evaluate((element) => element.textContent ?? "")).replace(/\u00a0/g, " ");
}

for (const { name, width, height } of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`completes a task number typed after # in the chat on ${name}`, async ({ app, server }, testInfo) => {
    await app.setViewportSize({ width, height });
    for (let index = 1; index <= 12; index += 1) await createTask(server, { workspaceId: 1, title: `Mention target ${index}` });
    await app.reload();
    const chat = await openChat(app);
    const input = chat.getByRole("combobox", { name: "Message input" });
    const menu = app.getByRole("listbox", { name: "Tasks" });

    await input.click();
    await app.keyboard.type("#");
    await expect(menu).toBeVisible();
    // The latest ten, newest first, with their titles and status, above the input.
    await expect.poll(() => listedNumbers(menu)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    await expect(menu.getByRole("option").first()).toContainText("Mention target 12");
    await expect(menu.getByRole("option").first()).toContainText("Ready");
    await expectAboveComposer(menu, input);
    expect((await box(menu)).x).toBeGreaterThanOrEqual(0);
    expect((await box(menu)).right).toBeLessThanOrEqual(width);
    await testInfo.attach(`# menu on ${name}`, { body: await app.screenshot(), contentType: "image/png" });

    // Digits keep the numbers starting with them, the number itself first.
    await app.keyboard.type("1");
    await expect.poll(() => listedNumbers(menu)).toEqual([1, 12, 11, 10]);
    await testInfo.attach(`#1 filtered on ${name}`, { body: await app.screenshot(), contentType: "image/png" });

    // Arrow keys and Enter complete the number.
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect.poll(() => draft(input)).toBe("#12 ");

    // So does a click, and Tab.
    await app.keyboard.type("#11");
    await expect.poll(() => listedNumbers(menu)).toEqual([11]);
    await menu.getByRole("option").first().click();
    await expect.poll(() => draft(input)).toBe("#12 #11 ");
    await app.keyboard.type("#10");
    await expect.poll(() => listedNumbers(menu)).toEqual([10]);
    await app.keyboard.press("Tab");
    await expect.poll(() => draft(input)).toBe("#12 #11 #10 ");

    // Escape closes the menu and leaves the chat and the draft as they were.
    await app.keyboard.type("#");
    await expect(menu).toBeVisible();
    await app.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(chat).toBeVisible();
    await app.keyboard.press("Backspace");
    await expect.poll(() => draft(input)).toBe("#12 #11 #10 ");

    // With the menu closed, Enter sends the message.
    await app.keyboard.press("Enter");
    await expect(chat.getByText("#12 #11 #10", { exact: true })).toBeVisible();
    await expect.poll(() => draft(input)).toBe("");
    await testInfo.attach(`sent on ${name}`, { body: await app.screenshot(), contentType: "image/png" });
  });
}

/** Whether the caret is collapsed at the end of the composer's text. */
async function caretAtEnd(input: Locator) {
  return await input.evaluate((element) => {
    const page = element.ownerDocument;
    const selection = page.getSelection();
    if (selection === null || selection.rangeCount === 0 || !selection.isCollapsed) return false;
    const caret = selection.getRangeAt(0);
    if (!element.contains(caret.endContainer)) return false;
    const before = page.createRange();
    before.selectNodeContents(element);
    before.setEnd(caret.endContainer, caret.endOffset);
    return before.toString().length === (element.textContent ?? "").length;
  });
}

for (const { name, width, height } of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`follows a finished task's thread up in the channel on ${name}`, async ({ app, server }, testInfo) => {
    await app.setViewportSize({ width, height });
    const task = await createTask(server, { workspaceId: 1, title: "Ship the mention button" });
    await server.mcp("start_task", { id: task.id, reason: "Working on it" });
    const thread = await server.rpc<{ id: number; channelId: number }>("create_chat_thread", {
      thread: { title: "Mention button", taskId: task.id },
    });
    await server.mcp("complete_task", { id: task.id, note: "Shipped" });
    // The chat opens on the finished task's thread, as a notification of it opens it.
    await app.evaluate(
      (place) => localStorage.setItem("toodo-chat-place", JSON.stringify(place)),
      { channel: thread.channelId, thread: thread.id },
    );
    await app.reload();
    const chat = await openChat(app);
    await expect(chat.getByRole("heading", { name: new RegExp(`^#${task.id} `) })).toBeVisible();

    // The thread takes no more messages: a button to mention the task in the channel replaces the composer.
    const mention = chat.getByRole("button", { name: "Mention in channel" });
    await expect(mention).toBeVisible();
    await expect(chat.getByRole("combobox", { name: "Message input" })).toHaveCount(0);
    expect((await box(mention)).right).toBeLessThanOrEqual(width);
    await testInfo.attach(`finished thread on ${name}`, { body: await app.screenshot(), contentType: "image/png" });

    // It opens the default room with the task's number typed, the caret after it, ready to go on.
    await mention.click();
    await expect(chat.getByRole("heading", { name: "#general" })).toBeVisible();
    const input = chat.getByRole("combobox", { name: "Message input" });
    await expect.poll(() => draft(input)).toBe(`#${task.id} `);
    await expect(input).toBeFocused();
    await expect.poll(() => caretAtEnd(input)).toBe(true);
    await testInfo.attach(`mention in the channel on ${name}`, { body: await app.screenshot(), contentType: "image/png" });

    // Back in the thread, the button again leaves the one mention the unsent draft already has.
    await app.evaluate(
      (place) => localStorage.setItem("toodo-chat-place", JSON.stringify(place)),
      { channel: thread.channelId, thread: thread.id },
    );
    await app.reload();
    const again = await openChat(app);
    await again.getByRole("button", { name: "Mention in channel" }).click();
    await expect(again.getByRole("heading", { name: "#general" })).toBeVisible();
    await expect.poll(() => draft(input)).toBe(`#${task.id} `);
    await expect(input).toBeFocused();
    await expect.poll(() => caretAtEnd(input)).toBe(true);
    await testInfo.attach(`mentioned once on ${name}`, { body: await app.screenshot(), contentType: "image/png" });
    await app.keyboard.type("needs a follow-up");
    await expect.poll(() => draft(input)).toBe(`#${task.id} needs a follow-up`);
  });
}

/** A finished task with a thread in the default room, and a second channel named `work`. */
async function finishedTaskBesideTwoChannels(server: Parameters<typeof createTask>[0], title: string) {
  const task = await createTask(server, { workspaceId: 1, title });
  await server.mcp("start_task", { id: task.id, reason: "Working on it" });
  const thread = await server.rpc<{ id: number; channelId: number }>("create_chat_thread", {
    thread: { title: "Pick a channel", taskId: task.id },
  });
  await server.mcp("complete_task", { id: task.id, note: "Shipped" });
  await server.rpc("create_chat_channel", { name: "work" });
  return { task, thread };
}

for (const { name, width, height, touch } of [
  { name: "desktop", width: 1440, height: 900, touch: false },
  { name: "phone", width: 390, height: 844, touch: true },
]) {
  test.describe(`with several channels on ${name}`, () => {
    test.use({ hasTouch: touch });

    test(`picks the channel a finished task is mentioned in on ${name}`, async ({ app, server }, testInfo) => {
      await app.setViewportSize({ width, height });
      const { task, thread } = await finishedTaskBesideTwoChannels(server, "Mention in a chosen channel");
      await app.evaluate(
        (place) => localStorage.setItem("toodo-chat-place", JSON.stringify(place)),
        { channel: thread.channelId, thread: thread.id },
      );
      await app.reload();
      const chat = await openChat(app);

      // The button offers every channel instead of going to the default room.
      await chat.getByRole("button", { name: "Mention in channel" }).click();
      // An anchored menu under a mouse, a bottom sheet of the channels under a finger.
      const channel = (named: string) =>
        touch
          ? app.getByRole("dialog", { name: "Mention in channel" }).getByRole("button", { name: named })
          : app.getByRole("menuitem", { name: named });
      const work = channel("#work");
      await expect(work).toBeVisible();
      await expect(channel("#general")).toBeVisible();
      // The menu or the sheet comes in with an animation; take it at rest.
      await expect.poll(() => app.locator("body").evaluate((body) => body.ownerDocument.getAnimations().length)).toBe(0);
      expect((await box(work)).right).toBeLessThanOrEqual(width);
      await testInfo.attach(`channel menu on ${name}`, { body: await app.screenshot(), contentType: "image/png" });

      // The chosen channel opens with the task's number typed, the caret after it.
      await work.click();
      await expect(chat.getByRole("heading", { name: "#work" })).toBeVisible();
      const input = chat.getByRole("combobox", { name: "Message input" });
      await expect.poll(() => draft(input)).toBe(`#${task.id} `);
      await expect(input).toBeFocused();
      await expect.poll(() => caretAtEnd(input)).toBe(true);
      await testInfo.attach(`mention in #work on ${name}`, { body: await app.screenshot(), contentType: "image/png" });
    });
  });
}

test("picks the channel a finished task in its details is mentioned in", async ({ app, server }, testInfo) => {
  await app.setViewportSize({ width: 1440, height: 900 });
  const { task } = await finishedTaskBesideTwoChannels(server, "Mention from the details in a channel");
  await app.goto(`${server.url}/?task=${task.id}`);
  const details = app.getByRole("complementary", { name: "Task details" });
  await details
    .getByRole("list", { name: `Threads of #${task.id}` })
    .getByRole("button", { name: `#${task.id} Mention from the details in a channel` })
    .click();

  await details.getByRole("button", { name: "Mention in channel" }).click();
  await app.getByRole("menuitem", { name: "#work" }).click();
  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat.getByRole("heading", { name: "#work" })).toBeVisible();
  const input = chat.getByRole("combobox", { name: "Message input" });
  await expect.poll(() => draft(input)).toBe(`#${task.id} `);
  await testInfo.attach("mention from details in #work", { body: await app.screenshot(), contentType: "image/png" });

  // Chat floats over the details; pressing an exposed part of the details brings them forward.
  await details.getByRole("heading", { name: "Task details", exact: true }).click();
  // Mentioned again from the details, the draft keeps its one mention.
  await details.getByRole("button", { name: "Mention in channel" }).click();
  await app.getByRole("menuitem", { name: "#work" }).click();
  await expect.poll(() => draft(input)).toBe(`#${task.id} `);
});

for (const { name, width, height } of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`follows a finished task's thread in its details up in the channel on ${name}`, async ({ app, server }, testInfo) => {
    await app.setViewportSize({ width, height });
    const task = await createTask(server, { workspaceId: 1, title: "Mention from the details" });
    await server.mcp("start_task", { id: task.id, reason: "Working on it" });
    await server.rpc("create_chat_thread", { thread: { title: "Details thread", taskId: task.id } });
    await server.mcp("complete_task", { id: task.id, note: "Shipped" });
    await app.goto(`${server.url}/?task=${task.id}`);
    const details = app.getByRole("complementary", { name: "Task details" });
    await details
      .getByRole("list", { name: `Threads of #${task.id}` })
      .getByRole("button", { name: `#${task.id} Mention from the details` })
      .click();

    // The thread takes no more messages: a button to mention the task in the channel replaces the composer.
    const mention = details.getByRole("button", { name: "Mention in channel" });
    await expect(mention).toBeVisible();
    await expect(details.getByRole("combobox", { name: "Message input" })).toHaveCount(0);
    expect((await box(mention)).right).toBeLessThanOrEqual(width);
    await testInfo.attach(`finished thread in details on ${name}`, { body: await app.screenshot(), contentType: "image/png" });

    // It opens the chat on the default room with the task's number typed, the caret after it.
    await mention.click();
    const chat = app.getByRole("dialog", { name: "Chat" });
    await expect(chat.getByRole("heading", { name: "#general" })).toBeVisible();
    const input = chat.getByRole("combobox", { name: "Message input" });
    await expect.poll(() => draft(input)).toBe(`#${task.id} `);
    await expect(input).toBeFocused();
    await expect.poll(() => caretAtEnd(input)).toBe(true);
    await testInfo.attach(`mention from details on ${name}`, { body: await app.screenshot(), contentType: "image/png" });
  });
}

test("completes a task number in a task's thread", async ({ app, server }, testInfo) => {
  await app.setViewportSize({ width: 1440, height: 900 });
  const task = await createTask(server, { workspaceId: 1, title: "Discuss the mention menu" });
  const other = await createTask(server, { workspaceId: 1, title: "Referenced from the thread" });
  // A lane at work on the task lists it, with its thread, under Opened.
  await server.mcp("start_task", { id: task.id, reason: "Working on it", refs: ["lane:mention-menu"] });
  await server.rpc("create_chat_thread", { thread: { title: "Mention menu", taskId: task.id } });
  // Wide enough that the list shows beside the conversation.
  await app.evaluate(() => localStorage.setItem("toodo-panel-sizes", JSON.stringify({ "chat-width": 800 })));
  await app.reload();
  const chat = await openChat(app);
  await chat.getByRole("list", { name: "Opened" }).getByRole("button", { name: new RegExp(`^#${task.id} `) }).click();
  await expect(chat.getByRole("heading", { name: new RegExp(`^#${task.id} `) })).toBeVisible();
  const input = chat.getByRole("combobox", { name: "Message input" });
  const menu = app.getByRole("listbox", { name: "Tasks" });

  await input.click();
  // A # typed after other words still opens the menu over the whole input box.
  await app.keyboard.type(`See #${other.id}`);
  await expect.poll(() => listedNumbers(menu)).toEqual([other.id]);
  await expect(menu.getByRole("option").first()).toContainText(other.title);
  await expectAboveComposer(menu, input);
  await testInfo.attach("# menu in a task thread", { body: await app.screenshot(), contentType: "image/png" });
  await app.keyboard.press("Enter");
  await expect.poll(() => draft(input)).toBe(`See #${other.id} `);
  await app.keyboard.press("Enter");
  await expect(chat.getByText(`See #${other.id}`, { exact: true })).toBeVisible();
});
