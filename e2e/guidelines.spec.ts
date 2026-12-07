import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { workspaces, type ScratchServer } from "./server";

type Guideline = { id: number; workspaceId: number | null; kind: "rule" | "memory"; body: string };

/** Opens Settings on AI guidelines from the account menu, listed once an agent has read them over MCP. */
async function openGlobalGuidelines(app: Page, server: ScratchServer) {
  await server.mcp("get_guidelines", { scope: "global" });
  await app.getByRole("button", { name: /^Account/ }).click();
  await app.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = app.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Advanced" }).click();
  await dialog.getByRole("tab", { name: "AI guidelines" }).click();
  return dialog.getByRole("region", { name: "AI guidelines" });
}

/** Opens the workspace `name` and its guidelines, which rest folded to their counts. */
async function workspaceGuidelines(app: Page, name: string, summary: string) {
  await app.getByRole("button", { name: new RegExp(`^${name}`) }).click();
  await expect(app.getByRole("heading", { name, exact: true })).toBeVisible();
  const section = app.getByRole("region", { name: "Guidelines", exact: true });
  await section.getByRole("button", { name: `Guidelines ${summary}` }).click();
  return section;
}

test("adds, edits, and deletes a global guideline in Settings", async ({ app, server }) => {
  const panel = await openGlobalGuidelines(app, server);
  await expect(panel.getByText("No AI guidelines yet.")).toBeVisible();

  await panel.getByRole("button", { name: "Add guideline" }).click();
  const add = panel.getByRole("form", { name: "Add guideline" });
  await add.getByRole("textbox", { name: "Guideline" }).fill("Write everything in English.");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  const rule = panel.getByRole("listitem", { name: "Rule 1", exact: true });
  await expect(rule).toContainText("Write everything in English.");
  // Global: no workspace holds it.
  expect(await server.rpc<Guideline[]>("list_effective_guidelines")).toMatchObject([
    { workspaceId: null, kind: "rule", body: "Write everything in English." },
  ]);
  expect(await server.rpc<Guideline[]>("list_guidelines", { workspaceId: 1 })).toEqual([]);

  await rule.getByRole("button", { name: "Edit rule 1" }).click();
  const edit = panel.getByRole("form", { name: "Edit rule 1" });
  await edit.getByRole("textbox", { name: "Guideline" }).fill("Write everything in plain English.");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(rule).toContainText("Write everything in plain English.");
  expect(await server.rpc<Guideline[]>("list_effective_guidelines")).toMatchObject([
    { workspaceId: null, body: "Write everything in plain English." },
  ]);

  await rule.getByRole("button", { name: "Delete rule 1" }).click();
  await panel.getByRole("button", { name: "Confirm delete rule 1" }).click();
  await expect(panel.getByText("No AI guidelines yet.")).toBeVisible();
  expect(await server.rpc<Guideline[]>("list_effective_guidelines")).toEqual([]);
});

test("keeps a guideline edited in a workspace there, below the global ones it shows read-only", async ({ app, server }) => {
  await server.rpc("add_global_guideline", { guideline: { kind: "rule", body: "Write everything in English." } });
  await app.reload();

  const section = await workspaceGuidelines(app, "alpha", "1 rule");
  const global = section.getByRole("listitem", { name: "Global rule 1" });
  await expect(global).toContainText("Write everything in English.");
  await expect(global.getByRole("button")).toHaveCount(0);

  await section.getByRole("button", { name: "Add guideline" }).click();
  const add = section.getByRole("form", { name: "Add guideline" });
  await add.getByRole("textbox", { name: "Guideline" }).fill("Run the tests before review.");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  const own = section.getByRole("listitem", { name: "Rule 1", exact: true });
  await expect(own).toContainText("Run the tests before review.");

  await own.getByRole("button", { name: "Edit rule 1" }).click();
  const edit = section.getByRole("form", { name: "Edit rule 1" });
  await edit.getByRole("textbox", { name: "Guideline" }).fill("Run the full test suite before review.");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(own).toContainText("Run the full test suite before review.");
  await expect(section.getByRole("button", { name: "Guidelines 2 rules" })).toBeVisible();

  expect(await server.rpc<Guideline[]>("list_guidelines", { workspaceId: 1 })).toMatchObject([
    { workspaceId: 1, kind: "rule", body: "Run the full test suite before review." },
  ]);
  expect(await server.rpc<Guideline[]>("list_effective_guidelines")).toMatchObject([
    { workspaceId: null, kind: "rule", body: "Write everything in English." },
  ]);
  expect(await server.rpc<Guideline[]>("list_guidelines", { workspaceId: 2 })).toEqual([]);
});

test("shows a global guideline added in Settings in every workspace", async ({ app, server }) => {
  await app.getByRole("button", { name: /^alpha/ }).click();
  const panel = await openGlobalGuidelines(app, server);
  await panel.getByRole("button", { name: "Add guideline" }).click();
  const add = panel.getByRole("form", { name: "Add guideline" });
  await add.getByRole("combobox", { name: "Kind" }).click();
  await app.getByRole("option", { name: "Memory", exact: true }).click();
  await add.getByRole("textbox", { name: "Guideline" }).fill("The owner reviews pull requests on Fridays.");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  await expect(panel.getByRole("listitem", { name: "Memory 1", exact: true })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(app.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

  for (const name of workspaces) {
    const section = await workspaceGuidelines(app, name, "1 memory");
    await expect(section.getByRole("listitem", { name: "Global memory 1" })).toContainText(
      "The owner reviews pull requests on Fridays.",
    );
  }
  // Agents read it with the guidelines of either workspace.
  for (const id of workspaces.keys()) {
    const listed = await server.mcp<{ guidelines: Guideline[] }>("get_guidelines", { workspace_id: id + 1 });
    expect(listed.guidelines).toMatchObject([{ workspaceId: null, kind: "memory", body: "The owner reviews pull requests on Fridays." }]);
  }
});
