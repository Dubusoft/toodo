import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createTask, type ScratchServer } from "./server";

const taskCount = 30;

async function seedTasks(server: ScratchServer) {
  const ids: number[] = [];
  for (let n = 1; n <= taskCount; n += 1) {
    ids.push((await createTask(server, { workspaceId: 1, taskType: "chore", title: `Timeline row ${n}` })).id);
  }
  return ids;
}

function bar(page: Page, id: number): Locator {
  return page.locator(`.react-flow__nodes .react-flow__node[data-id="${id}"]`);
}

// Runs in the page: every horizontal offset the chart is painted at, from its first frame, in
// `window.chartOffsets`. A string, since the e2e sources are typed without the DOM.
const recordChartOffsets = `
  window.chartOffsets = [];
  const frame = () => {
    const x = /translate\\(([-\\d.]+)px/.exec(document.querySelector(".react-flow__viewport")?.style.transform ?? "")?.[1];
    if (x !== undefined && window.chartOffsets.at(-1) !== x) window.chartOffsets.push(x);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
`;

async function openTimeline(page: Page) {
  await page.getByRole("button", { name: "All workspaces" }).click();
  await expect(page.getByRole("region", { name: "Task timeline" })).toBeVisible();
}

async function withDori(page: Page) {
  // The scratch server runs without the host that normally answers this request.
  await page.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
}

for (const scale of ["Day", "Week"]) {
  test(`${scale} timeline opens at the first row with Now left of center, without moving`, async ({ app, server }) => {
    const ids = await seedTasks(server);
    await app.addInitScript(recordChartOffsets);
    await app.reload();
    await openTimeline(app);
    // Switching the scale draws a new chart, and only its frames count; the scale the timeline
    // opens on is checked from the chart drawn on load.
    const scaleButton = app.getByRole("button", { name: scale, exact: true });
    if ((await scaleButton.getAttribute("aria-pressed")) !== "true") {
      await app.evaluate("window.chartOffsets.length = 0");
      await scaleButton.click();
    }
    await expect(app.getByRole("button", { name: scale, exact: true })).toHaveAttribute("aria-pressed", "true");

    const canvas = app.locator(".react-flow");
    const now = app.getByText(/^Now \d\d:\d\d$/);
    const last = bar(app, ids[ids.length - 1]);
    const first = bar(app, ids[0]);

    await expect(first).toBeVisible();

    await expect
      .poll(async () => {
        const [area, line, row] = await Promise.all([canvas.boundingBox(), now.boundingBox(), first.boundingBox()]);
        if (!area || !line || !row) return null;
        return {
          nowLeftOfCenter: line.x - area.x >= 14 && line.x - area.x <= area.width / 3 + 8,
          firstRowInside: row.y >= area.y && row.y + row.height <= area.y + area.height,
          firstRowAtTop: row.y - area.y < 80,
        };
      })
      .toEqual({ nowLeftOfCenter: true, firstRowInside: true, firstRowAtTop: true });
    // It opened where it stays: no second jump after the first frame.
    expect(await app.evaluate("window.chartOffsets")).toHaveLength(1);

    const [area, bottom] = await Promise.all([canvas.boundingBox(), last.boundingBox()]);
    expect(bottom!.y).toBeGreaterThan(area!.y + area!.height);
  });
}

test("agent auto-start tasks carry the bot icon of the Agent auto-start filter", async ({ app, server }) => {
  const autopilot = await createTask(server, { workspaceId: 1, title: "Started by an agent", autopilot: true });
  const manual = await createTask(server, { workspaceId: 1, title: "Done by hand" });
  await withDori(app);
  await app.reload();
  await openTimeline(app);

  await expect(bar(app, autopilot.id).getByRole("img", { name: `#${autopilot.id} is set for agent auto-start` })).toBeVisible();
  await expect(bar(app, manual.id)).toBeVisible();
  await expect(bar(app, manual.id).locator("svg.lucide-bot")).toHaveCount(0);

  const filter = app.getByRole("button", { name: "Agent auto-start", exact: true });
  await expect(filter.locator("svg.lucide-bot")).toHaveCount(1);
  await filter.click();
  await expect(filter).toHaveAttribute("aria-pressed", "true");
  await expect(filter.locator("svg.lucide-bot")).toHaveCount(1);
  await expect(bar(app, manual.id)).toHaveCount(0);
});

test("selecting a bar dims the tasks it does not depend on or lead to", async ({ app, server }) => {
  const [before, middle, after, apart] = await Promise.all(
    ["Before", "Middle", "After", "Apart"].map((title) => createTask(server, { workspaceId: 1, title })),
  );
  await server.rpc("add_dependency", { taskId: middle.id, dependsOn: before.id, confirmPause: false });
  await server.rpc("add_dependency", { taskId: after.id, dependsOn: middle.id, confirmPause: false });
  await app.reload();
  await openTimeline(app);

  await bar(app, middle.id).click();

  await expect(app.getByRole("complementary", { name: "Task details" })).toBeVisible();
  await expect(bar(app, apart.id).locator("[data-dimmed]")).toHaveCount(1);
  await expect(bar(app, before.id).locator("[data-dimmed]")).toHaveCount(0);
  await expect(bar(app, after.id).locator("[data-dimmed]")).toHaveCount(0);
});

/** Top of the bar of task `id` relative to the timeline panel, or null while it is not drawn. */
async function barTop(page: Page, id: number): Promise<number | null> {
  const [area, row] = await Promise.all([page.locator(".react-flow").boundingBox(), bar(page, id).boundingBox()]);
  return area && row ? row.y - area.y : null;
}

test("a filter that leaves fewer rows shows them without another scroll", async ({ app, server }) => {
  const ids: number[] = [];
  for (let n = 1; n <= taskCount; n += 1) {
    const task = await createTask(server, { workspaceId: 1, taskType: "chore", title: `Timeline row ${n}`, autopilot: n <= 2 });
    ids.push(task.id);
  }
  await withDori(app);
  await app.reload();
  await openTimeline(app);
  await expect(bar(app, ids[0])).toBeVisible();

  // Scroll to the last rows, so the first ones are above the panel.
  await app.locator(".react-flow__pane").hover();
  await app.mouse.wheel(0, 2000);
  await expect.poll(() => barTop(app, ids[0])).toBeLessThan(0);

  await app.getByRole("button", { name: "Agent auto-start", exact: true }).click();
  await expect(bar(app, ids[2])).toHaveCount(0);
  await expect.poll(() => barTop(app, ids[0])).toBeGreaterThan(0);
  await expect.poll(() => barTop(app, ids[1])).toBeLessThan((await app.locator(".react-flow").boundingBox())!.height);
});

test("finished tasks a filter brings back above leave the top task in place", async ({ app, server }) => {
  const ids = await seedTasks(server);
  const finished = ids.slice(0, 10);
  for (const id of finished) {
    await server.mcp("start_task", { id, reason: "Working on it" });
    await server.mcp("complete_task", { id, note: "Shipped" });
  }
  await app.reload();
  await openTimeline(app);
  const top = ids[finished.length];
  await expect.poll(() => barTop(app, top)).not.toBeNull();
  await expect(bar(app, finished[0])).toHaveCount(0);
  const before = await barTop(app, top);

  // Finished tasks are older work, so their rows go above the open ones.
  await app.getByRole("button", { name: "Show finished", exact: true }).click();
  await expect(bar(app, finished[0])).toHaveCount(1);
  await expect.poll(() => barTop(app, top)).toBe(before);
  expect(await barTop(app, finished[finished.length - 1])).toBeLessThan(before!);
});

/** Clicks the timeline's empty background at its top left, left of the details panel. */
async function clickBeside(page: Page) {
  await page.locator(".react-flow__pane").click({ position: { x: 24, y: 24 } });
}

// On a phone the details fill the screen, so nothing lies beside them there.
test("a click beside the details closes them and stays on the page they opened on", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Opened from the timeline" });
  // The address the app opens at shows every workspace on the timeline.
  await app.reload();
  await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();
  const before = new URL(app.url());

  await bar(app, task.id).click();
  const details = app.getByRole("complementary", { name: "Task details" });
  await expect(details).toBeVisible();
  await expect(app).toHaveURL(new RegExp(`[?&]task=${task.id}`));

  await clickBeside(app);
  await expect(details).toBeHidden();
  await expect(app).toHaveURL(before.href);
  await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();

  // Back from there leaves the page as before, so nothing was taken off the history twice.
  await app.goBack();
  await expect(app).not.toHaveURL(before.href);
});

test("a click beside details opened from their address keeps the page", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Opened by its address" });
  await app.goto(`${server.url}/?task=${task.id}`);
  const details = app.getByRole("complementary", { name: "Task details" });
  await expect(details).toBeVisible();

  await clickBeside(app);
  await expect(details).toBeHidden();
  expect(new URL(app.url()).origin).toBe(new URL(server.url).origin);
  await expect(app).not.toHaveURL(/[?&]task=/);
  await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();
});

test("back closes the details and returns to the timeline they opened on", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Closed by back" });
  await app.reload();
  await openTimeline(app);
  const before = app.url();

  await bar(app, task.id).click();
  const details = app.getByRole("complementary", { name: "Task details" });
  await expect(details).toBeVisible();

  await app.goBack();
  await expect(details).toBeHidden();
  await expect(app).toHaveURL(before);
  await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();
});

for (const [width, height] of [
  [1280, 720],
  [390, 844],
]) {
  test(`details opened from a bar stay open and show done when the task is completed externally at ${width}px`, async ({ app, server }) => {
    const task = await createTask(server, { workspaceId: 1, title: "Completed by an agent" });
    // An open task keeps the timeline itself on screen once the finished one leaves it.
    await createTask(server, { workspaceId: 1, title: "Still open" });
    await app.setViewportSize({ width, height });
    await app.reload();
    await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();

    await bar(app, task.id).click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await expect(details).toBeVisible();

    await server.mcp("start_task", { id: task.id, reason: "Working on it" });
    await expect(details.getByRole("button", { name: `Complete #${task.id}` })).toBeVisible();
    await server.mcp("complete_task", { id: task.id, note: "Shipped" });

    // The default filter leaves finished tasks off the timeline, yet the details remain.
    await expect(bar(app, task.id)).toHaveCount(0);
    await expect(details).toContainText(new RegExp(`Completed\\s*#${task.id}`));
    await expect(details.getByRole("button", { name: `Complete #${task.id}` })).toHaveCount(0);
  });

  test(`details opened from a bar stay open and show done when the task is completed from them at ${width}px`, async ({ app, server }) => {
    const task = await createTask(server, { workspaceId: 1, title: "Completed from the details" });
    // An open task keeps the timeline itself on screen once the finished one leaves it.
    await createTask(server, { workspaceId: 1, title: "Still open" });
    await server.mcp("start_task", { id: task.id, reason: "Working on it" });
    await app.setViewportSize({ width, height });
    await app.reload();
    await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();

    await bar(app, task.id).click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await details.getByRole("button", { name: `Complete #${task.id}` }).click();

    await expect(bar(app, task.id)).toHaveCount(0);
    await expect(details).toContainText(new RegExp(`Completed\\s*#${task.id}`));
    await expect(details.getByRole("button", { name: `Complete #${task.id}` })).toHaveCount(0);
  });
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
]) {
  test(`details stay open when completing the only open task leaves no timeline task at ${width}px`, async ({ app, server }) => {
    const task = await createTask(server, { workspaceId: 1, title: "The only open task" });
    await app.setViewportSize({ width, height });
    await app.reload();
    await expect(app.getByRole("region", { name: "Task timeline" })).toBeVisible();

    await bar(app, task.id).click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await expect(details).toBeVisible();

    await server.mcp("start_task", { id: task.id, reason: "Working on it" });
    await server.mcp("complete_task", { id: task.id, note: "Shipped" });

    // The timeline is empty, but completing the task must not dismiss its details.
    await expect(bar(app, task.id)).toHaveCount(0);
    await expect(details).toBeVisible();
    await expect(details).toContainText(new RegExp(`Completed\\s*#${task.id}`));
    const noMatches = "No tasks match the search and filters.";
    await expect(app.getByRole("region", { name: "Task timeline" }).getByText(noMatches)).toHaveCount(1);

    await details.getByRole("button", { name: "Close details" }).click();
    await expect(details).toBeHidden();
    await expect(app.getByText(noMatches)).toBeVisible();
  });
}
