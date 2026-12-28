import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { ScratchServer } from "./server";

// The scratch server is plain HTTP/1.1, so all tabs of one browser share at most six connections to it.

/**
 * Shows the app as on a host with Dori set up: the scratch server runs without the host, so it has no
 * Dori config to answer with.
 */
async function withDori(app: Page) {
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
  await app.reload();
}

/**
 * Adds a task to alpha the way an agent does. A write over the HTTP API, such as the form of another tab,
 * sends no event to the open tabs; a change over MCP does, and they then load their tasks again.
 */
function agentTask(server: ScratchServer, title: string) {
  return server.mcp("create_task", { workspace_id: 1, title, task_type: "feat", description: "" });
}

async function openTab(app: Page, url: string) {
  const tab = await app.context().newPage();
  await tab.goto(url);
  await expect(tab.getByRole("button", { name: /^alpha/ })).toBeVisible();
  return tab;
}

async function openAlpha(tab: Page) {
  await tab.getByRole("button", { name: /^alpha/ }).click();
  await expect(tab.getByRole("heading", { name: "alpha", exact: true })).toBeVisible();
}

function taskRow(tab: Page, title: string) {
  return tab.getByRole("region", { name: "Tasks" }).getByRole("listitem").filter({ hasText: title });
}

test("saves a task with many tabs open", async ({ app, server }) => {
  await withDori(app);
  await app.getByRole("button", { name: /^Account/ }).click();
  await app.getByRole("menuitem", { name: "Settings" }).click();
  const settings = app.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Advanced" }).click();
  await settings.getByRole("tab", { name: "Dori" }).click();
  await expect(settings.getByRole("region", { name: "Dori", exact: true })).toBeVisible();

  const watching = await openTab(app, server.url);
  await openAlpha(watching);
  for (let count = 0; count < 3; count++) await openTab(app, server.url);
  const last = await openTab(app, server.url);
  await openAlpha(last);

  await last.getByLabel("Task title").fill("Saved from the sixth tab");
  await last.getByRole("button", { name: "Add task" }).click();

  await expect(taskRow(last, "Saved from the sixth tab")).toBeVisible();
  await agentTask(server, "Added by an agent meanwhile");
  await expect(taskRow(watching, "Added by an agent meanwhile")).toBeVisible();
  await expect(taskRow(watching, "Saved from the sixth tab")).toBeVisible();
});

test("keeps the other tabs live after the tab that connected first is gone", async ({ app, server }) => {
  await openAlpha(app);
  const second = await openTab(app, server.url);
  await openAlpha(second);
  const third = await openTab(app, server.url);
  await openAlpha(third);

  await app.close();
  await agentTask(server, "Created after the first tab closed");
  await expect(taskRow(second, "Created after the first tab closed")).toBeVisible();
  await expect(taskRow(third, "Created after the first tab closed")).toBeVisible();

  await second.reload();
  await agentTask(server, "Created after the second tab reloaded");
  await expect(taskRow(third, "Created after the second tab reloaded")).toBeVisible();
  await openAlpha(second);
  await expect(taskRow(second, "Created after the second tab reloaded")).toBeVisible();
});
