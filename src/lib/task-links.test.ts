import { describe, expect, it } from "vitest";

import { plainTaskTextParts, taskIdsOf, taskTextParts } from "./task-links";

const ids = (text: string) => taskIdsOf(taskTextParts(text));

describe("task numbers", () => {
  it("are found standing alone, before punctuation, and in parentheses", () => {
    expect(taskTextParts("see #12, then (#7)")).toEqual([
      "see ",
      { id: 12, text: "#12" },
      ", then (",
      { id: 7, text: "#7" },
      ")",
    ]);
    expect(ids("#3 first")).toEqual([3]);
  });

  it("are not found inside words, entities, paths, or repeated hashes", () => {
    for (const text of ["a#12", "&#12;", "##12", "#12abc", "issue/#12", "#12_x", "#"]) {
      expect(ids(text), text).toEqual([]);
    }
  });

  it("take at most nine digits", () => {
    expect(ids("#123456789")).toEqual([123456789]);
    expect(ids("#1234567890")).toEqual([]);
  });

  it("count once however often they appear", () => {
    expect(ids("#4 and #4 and #5")).toEqual([4, 5]);
  });

  it("are not found in web addresses of plain text", () => {
    expect(plainTaskTextParts("see https://example.com/page#12 and #12")).toEqual([
      "see ",
      "https://example.com/page#12",
      " and ",
      { id: 12, text: "#12" },
    ]);
  });
});
