import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { ScratchServer } from "./server";

type StickyNote = { id: number; workspaceId: number | null; body: string; status: string; closeNote: string | null };

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("not shown");
  return { ...found, right: found.x + found.width, bottom: found.y + found.height };
}

/**
 * Shows the app as on a host with Dori set up, where the sticky notes button sits beside the chat's:
 * the scratch server runs without the host, so it has no Dori config to answer with.
 */
async function withDori(app: Page) {
  await app.route("**/api/dori/config", (route) =>
    route.fulfill({ json: { path: "/home/a/.dori/config.json", present: true, error: null, entries: [] } }),
  );
  await app.reload();
}

/** Posts a note and hands it to the lead at once, letting go the hold a new note gets. */
async function postTaken(server: ScratchServer, body: string, clientId: string): Promise<StickyNote> {
  const note = await server.rpc<StickyNote>("create_sticky_note", { note: { workspaceId: null, body, clientId } });
  await server.rpc("hold_sticky_note", { id: note.id, held: false });
  await server.mcp("take_sticky_notes");
  return note;
}

test("posts a note from the board, then edits and removes it while it waits for the lead", async ({ app, server }) => {
  await withDori(app);
  await app.getByRole("button", { name: /^Open sticky notes/ }).click();
  const board = app.getByRole("dialog", { name: "Sticky notes" });
  await expect(board.getByText("No open notes.")).toBeVisible();

  const form = board.getByRole("form", { name: "Post" });
  await form.getByRole("combobox", { name: "Workspace" }).click();
  await app.getByRole("option", { name: "beta" }).click();
  await form.getByRole("textbox", { name: "Note" }).fill("Add a dark theme to the settings");
  await form.getByRole("textbox", { name: "Note" }).press("ControlOrMeta+Enter");

  const note = board.getByRole("listitem", { name: /^Note #\d+$/ });
  await expect(note).toContainText("Add a dark theme to the settings");
  await expect(note).toContainText("Waiting");
  await expect(note).toContainText("beta");
  await expect(form.getByRole("textbox", { name: "Note" })).toHaveValue("");
  expect(await server.rpc<StickyNote[]>("list_sticky_notes", { filter: { open: true } })).toMatchObject([
    { workspaceId: 2, body: "Add a dark theme to the settings", status: "posted" },
  ]);
  await expect(app.getByRole("button", { name: "Close sticky notes" }).first()).toBeVisible();

  const name = (await note.getAttribute("aria-label")) ?? "";
  const id = Number(name.replace("Note #", ""));
  // The lead could take it now, but not once the owner opens it for editing, and then gets the saved text.
  await server.rpc("hold_sticky_note", { id, held: false });
  expect(await server.mcp<StickyNote[]>("peek_sticky_notes")).toMatchObject([{ id }]);
  await note.getByRole("button", { name: `Edit ${name}` }).click();
  await expect.poll(() => server.mcp<StickyNote[]>("peek_sticky_notes")).toEqual([]);
  expect(await server.mcp<StickyNote[]>("take_sticky_notes")).toEqual([]);
  const edit = note.getByRole("form", { name: `Edit ${name}` });
  await edit.getByRole("textbox", { name: "Note" }).fill("Add a dark theme everywhere");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(note).toContainText("Add a dark theme everywhere");
  expect(await server.mcp<StickyNote[]>("take_sticky_notes")).toMatchObject([
    { id, body: "Add a dark theme everywhere", status: "taken" },
  ]);

  await note.getByRole("button", { name: `Remove ${name}` }).click();
  await note.getByRole("group", { name: `Remove ${name}?` }).getByRole("button", { name: "Delete" }).click();
  await expect(board.getByText("No open notes.")).toBeVisible();
  expect(await server.rpc<StickyNote[]>("list_sticky_notes", { filter: { open: false } })).toMatchObject([
    { body: "Add a dark theme everywhere", status: "dismissed" },
  ]);

  await expect(board.getByRole("list", { name: "Past notes" }).getByRole("listitem", { name }).getByText("Dismissed")).toBeVisible();
});

test("hands the edit of a note the lead has to the lead as a new note, and removes one the lead has", async ({ app, server }) => {
  const note = await postTaken(server, "Make the export faster", "e2e-taken");
  await withDori(app);

  await app.getByRole("button", { name: /^Open sticky notes/ }).click();
  const board = app.getByRole("dialog", { name: "Sticky notes" });
  const openNotes = board.getByRole("list", { name: "Open notes" });
  const taken = openNotes.getByRole("listitem", { name: `Note #${note.id}` });
  await expect(taken).toContainText("Delivered");
  await taken.getByRole("button", { name: `Edit Note #${note.id}` }).click();
  const edit = taken.getByRole("form", { name: `Edit Note #${note.id}` });
  await expect(edit).toContainText("saving withdraws it and hands your edit to Dori as a new note");
  await edit.getByRole("textbox", { name: "Note" }).fill("Make the CSV export faster");
  await edit.getByRole("button", { name: "Save" }).click();

  await expect(taken).toHaveCount(0);
  const replacement = openNotes.getByRole("listitem", { name: /^Note #\d+$/ });
  await expect(replacement).toContainText("Make the CSV export faster");
  await expect(replacement).toContainText("Waiting");
  const [closed] = await server.rpc<StickyNote[]>("list_sticky_notes", { filter: { open: false } });
  const [handed] = await server.mcp<StickyNote[]>("take_sticky_notes");
  expect(handed).toMatchObject({ body: "Make the CSV export faster", status: "taken" });
  expect(closed).toMatchObject({ id: note.id, status: "dismissed", closeNote: `replaced by sticky note #${handed!.id}` });

  await expect(replacement).toContainText("Delivered");
  await replacement.getByRole("button", { name: `Remove Note #${handed!.id}` }).click();
  const confirm = replacement.getByRole("group", { name: `Remove Note #${handed!.id}?` });
  await expect(confirm).toContainText("Dori has this note already");
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(board.getByText("No open notes.")).toBeVisible();
  expect(await server.rpc<StickyNote[]>("list_sticky_notes", { filter: { open: false } })).toMatchObject([
    { id: handed!.id, status: "dismissed", closeNote: "removed by owner" },
    { id: note.id, status: "dismissed" },
  ]);
});

test("opens the chat at the thread the lead asks about a note in", async ({ app, server }) => {
  const note = await postTaken(server, "Make the export faster", "e2e-asking");
  await server.mcp("create_thread", { sticky_note_id: note.id, title: "Which export do you mean?" });
  await withDori(app);

  await app.getByRole("button", { name: /^Open sticky notes/ }).click();
  const board = app.getByRole("dialog", { name: "Sticky notes" });
  const item = board.getByRole("listitem", { name: `Note #${note.id}` });
  await expect(item).toContainText("Asking you");
  await item.getByRole("button", { name: "View question" }).click();

  const chat = app.getByRole("dialog", { name: "Chat" });
  await expect(chat.getByRole("heading", { name: "Which export do you mean?" })).toBeVisible();
  await expect(board).toHaveCount(0);
});

for (const viewport of [
  { name: "desktop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 844 },
]) {
  test(`keeps the sticky notes button beside the chat's without overlap on a ${viewport.name}`, async ({ app }) => {
    await app.setViewportSize(viewport);
    await withDori(app);
    const sticky = await box(app.getByRole("button", { name: /^Open sticky notes/ }));
    const chat = await box(app.getByRole("button", { name: /^Open chat/ }));
    expect(sticky.right).toBeLessThanOrEqual(chat.x);
    expect(Math.abs(sticky.bottom - chat.bottom)).toBeLessThan(1);
    expect(sticky.bottom).toBeLessThanOrEqual(viewport.height);
  });
}
