import { describe, expect, it } from "vitest";
import { splitReportTag } from "@/components/chat/report-tag";

describe("splitReportTag", () => {
  it("splits a known kind off the front", () => {
    expect(splitReportTag("[progress] ap-7 Tests pass")).toEqual({ kind: "progress", rest: "ap-7 Tests pass" });
  });

  it("keeps an unknown bracket as is", () => {
    expect(splitReportTag("[wip] ap-7")).toEqual({ kind: null, rest: "[wip] ap-7" });
  });

  it("keeps text without a tag as is", () => {
    expect(splitReportTag("ap-7 [done] later")).toEqual({ kind: null, rest: "ap-7 [done] later" });
  });
});
