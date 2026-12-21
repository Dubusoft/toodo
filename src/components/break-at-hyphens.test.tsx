import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { breakAtHyphens } from "@/components/break-at-hyphens";

const render = (text: string) => renderToStaticMarkup(<span>{breakAtHyphens(text)}</span>);

describe("breakAtHyphens", () => {
  it("adds a break opportunity after each hyphen", () => {
    expect(render("very-long-name")).toBe("<span>very-<wbr/>long-<wbr/>name</span>");
  });

  it("adds a break opportunity after slashes and backslashes", () => {
    expect(render("/var/lib/a.sqlite")).toBe("<span>/<wbr/>var/<wbr/>lib/<wbr/>a.sqlite</span>");
    expect(render("C:\\data\\b")).toBe("<span>C:\\<wbr/>data\\<wbr/>b</span>");
  });

  it("keeps Korean words whole and leaves text without separators unchanged", () => {
    expect(render("워크스페이스")).toBe("<span>워크스페이스</span>");
    expect(render("백업-파일")).toBe("<span>백업-<wbr/>파일</span>");
  });

  it("does not add a break after a trailing separator", () => {
    expect(render("name-")).toBe("<span>name-</span>");
  });
});
