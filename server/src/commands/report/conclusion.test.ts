import { expect, test } from "bun:test";
import { conclusion } from "./conclusion.ts";
import { csv } from "./csv.ts";
import { completed, local, render, week } from "./report-fixtures.ts";

const of = (completionNote: string | null) => conclusion({ id: 12, title: "Add search", completionNote });

test("takes the first sentence, past periods that end none", () => {
  expect(of("Search works. Ranking is unchanged.")).toBe("Search works.");
  expect(of("검색이 됩니다. 순위는 그대로입니다.")).toBe("검색이 됩니다.");
  expect(of("検索できます。順位は同じです。")).toBe("検索できます。");
  expect(of("Does it scale? Not yet.")).toBe("Does it scale?");
  expect(of("Requests are 1.5 times faster in v2.0.1. Memory is unchanged.")).toBe("Requests are 1.5 times faster in v2.0.1.");
  expect(of("Stores, e.g. SQLite vs. Postgres, were compared by Dr. Kim. Both fit.")).toBe(
    "Stores, e.g. SQLite vs. Postgres, were compared by Dr. Kim.",
  );
  expect(of("Logs, traces, etc. stay local. Metrics do not.")).toBe("Logs, traces, etc. stay local.");
  expect(of("It took 5 ms. Then it was cached.")).toBe("It took 5 ms.");
  expect(of("See https://example.com/a.b?q=1.2 for the numbers. Done.")).toBe("See https://example.com/a.b?q=1.2 for the numbers.");
  expect(of("**Search works.** Ranking is unchanged.")).toBe("**Search works.**");
});

test("reads the first paragraph or list item of Markdown, and all of it without a sentence end", () => {
  expect(of("## Result\n\n- Search works. Fast.\n- Ranking is unchanged")).toBe("Search works.");
  expect(of("1. Search works\n2. Ranking is unchanged.")).toBe("Search works");
  expect(of("Cut login time\n  in half, finally\n\nMore.")).toBe("Cut login time in half, finally");
  expect(of("Changed:\n- the index.")).toBe("Changed:");
  expect(of(null)).toBe("");
  expect(of("## Result\n\n")).toBe("");
});

test("passes over a first line that only names the task and its result when text follows", () => {
  expect(of("Add search: merged.\nSearch works. Fast.")).toBe("Search works.");
  expect(of("Task #12: merged.\n\nSearch works.")).toBe("Search works.");
  expect(of("Add search: merged.")).toBe("Add search: merged.");
  expect(of("Add search: merged.\nhttps://example.com/pull/1")).toBe("Add search: merged.");
});

test("the Markdown report and the CSV give each task's conclusion as the same first sentence", () => {
  const done = completed(1, local(2026, 10, 13, 15));
  done.task.taskType = "rnd";
  done.task.completionNote = "Task 1: merged.\nA cache is not needed, i.e. reads are fast. Writes were not measured.";
  const report = render(week(), [done]);
  const sentence = "A cache is not needed, i.e. reads are fast.";

  expect(report.markdown()).toContain(`  - Conclusion: ${sentence}\n`);
  expect(report.markdown()).not.toContain("Writes were not measured");
  const [header, row] = csv(report).split("\r\n");
  expect(header).toEndWith(",Completion note,Conclusion");
  // The whole note stays in its own column.
  expect(row).toEndWith(`Writes were not measured.","${sentence}"`);
});
