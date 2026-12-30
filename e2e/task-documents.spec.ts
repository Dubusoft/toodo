import { expect, test } from "./fixtures";
import { createTask } from "./server";

/** A report long enough to be read in more than one part, with a word only its end holds. */
function longReport(): string {
  const round = (n: number) =>
    `## Round ${n}\n\n${"The app waited for its next retry instead of reconnecting at once. ".repeat(12)}\n\n`;
  return `# Reconnect report\n\n${Array.from({ length: 30 }, (_, index) => round(index + 1)).join("")}The quokka probe confirmed the cap.\n\nEnd of the report.\n`;
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
]) {
  test(`finds a task by a word only its document holds and reads the document to its end at ${width}px`, async ({ app, server }) => {
    const task = await createTask(server, { workspaceId: 1, title: "Measure the reconnect delay" });
    await server.mcp("put_task_document", { task_id: task.id, name: "report.md", source: "lane:reconnect", body: longReport() });
    await app.setViewportSize({ width, height });
    await app.reload();
    if (width < 768) await app.getByRole("button", { name: "Open menu" }).click();
    await app.getByRole("button", { name: /^alpha/ }).click();

    // A phone folds the filters, the search among them, behind a button.
    const filters = app.getByRole("button", { name: "Filters", exact: true });
    if (await filters.isVisible()) await filters.click();
    const search = app.getByRole("searchbox", { name: "Search tasks" });
    await search.fill("quokka");
    const found = app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: /^report\.md.*quokka probe/ });
    await found.click();

    const viewer = app.getByRole("dialog", { name: "report.md" });
    await expect(viewer.getByRole("heading", { name: "Reconnect report" })).toBeVisible();
    const end = viewer.getByText("End of the report.");
    await end.scrollIntoViewIfNeeded();
    await expect(end).toBeInViewport();

    await viewer.getByRole("button", { name: "Close" }).click();
    await expect(viewer).toBeHidden();
    await expect(search).toHaveValue("quokka");
    await expect(found).toBeVisible();

    // The document opens from its task too.
    await app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: task.title }).click();
    const details = app.getByRole("complementary", { name: "Task details" });
    await details.getByRole("list", { name: `Documents of #${task.id}` }).getByRole("button", { name: /^report\.md/ }).click();
    await expect(viewer.getByRole("heading", { name: "Reconnect report" })).toBeVisible();
  });
}

test("folds a replaced decision below the decisions in force, naming the one that replaced it", async ({ app, server }) => {
  const task = await createTask(server, { workspaceId: 1, title: "Cap the reconnect delay" });
  await server.mcp("start_task", { id: task.id, reason: "Picked up" });
  const first = await server.mcp<{ note: { id: number } }>("add_progress_note", {
    task_id: task.id,
    kind: "decision",
    note: "Cap the delay at 60 seconds",
  });
  await server.mcp("add_progress_note", { task_id: task.id, kind: "decision", supersedes: first.note.id, note: "Cap the delay at 30 seconds" });
  await app.reload();
  await app.getByRole("button", { name: /^alpha/ }).click();
  await app.getByRole("region", { name: "Tasks" }).getByRole("button", { name: task.title }).click();

  const details = app.getByRole("complementary", { name: "Task details" });
  const notes = details.getByRole("group", { name: "Notes (2)" });
  await notes.getByText("Notes", { exact: true }).click();
  const standing = details.getByRole("list", { name: `Notes of #${task.id}` });
  await expect(standing).toContainText("Cap the delay at 30 seconds");
  await expect(standing).not.toContainText("60 seconds");
  await notes.getByText("Former decisions (1)", { exact: true }).click();
  await expect(details.getByRole("list", { name: `Resolved blockers and former decisions of #${task.id}` })).toContainText(
    /Cap the delay at 60 seconds.*Superseded .+ by \u201cCap the delay at 30 seconds\u201d/,
  );
});
