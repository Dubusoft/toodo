import { render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { describe, expect, it } from "vitest";
import { loadMarkdown, Markdown } from "@/components/task-common";

describe("Markdown", () => {
  it("renders in its first commit once its renderer has loaded", async () => {
    await loadMarkdown();
    render(
      <Suspense fallback="Loading">
        <Markdown source="**Done**" />
      </Suspense>,
    );
    expect(screen.getByText("Done").tagName).toBe("STRONG");
  });
});
