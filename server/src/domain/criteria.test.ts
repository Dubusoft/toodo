import { describe, expect, test } from "bun:test";

import {
  type CheckKind,
  type Criterion,
  type CriterionState,
  InvalidCriterion,
  criterionId,
  decide,
  parseNewCriterion,
} from "./criteria.ts";

function criterion(kind: CheckKind, state: CriterionState): Criterion {
  return {
    id: criterionId(1),
    text: "x",
    kind,
    target: null,
    state,
    evidence: null,
    checkedBy: null,
    checkedAt: null,
  };
}

describe("criteria", () => {
  test("all met automatic criteria complete and a manual one needs confirmation", () => {
    expect(decide([])).toBe("wait");
    expect(decide([criterion("url", "met"), criterion("url", "met")])).toBe("complete");
    expect(decide([criterion("url", "met"), criterion("manual", "met")])).toBe(
      "await_confirmation",
    );
    expect(decide([criterion("url", "met"), criterion("manual", "pending")])).toBe("wait");
    expect(decide([criterion("url", "failed")])).toBe("wait");
  });

  test("new criteria need a text and a target only where one is checked", () => {
    const parse = (kind: CheckKind, target: string | null) =>
      parseNewCriterion(" Works ", kind, target);
    expect(parse("url", " https://example.com/health ")).toEqual({
      text: "Works",
      kind: "url",
      target: "https://example.com/health",
    });
    expect(parse("manual", "  ").target).toBeNull();
    const rejected: readonly (readonly [CheckKind, string | null])[] = [
      ["url", null],
      ["url", "ftp://example.com"],
      ["url", "https://exa mple.com"],
      ["manual", "x"],
    ];
    for (const [kind, target] of rejected) {
      expect(() => parse(kind, target)).toThrow(InvalidCriterion);
    }
    expect(() => parseNewCriterion(" ", "manual", null)).toThrow(InvalidCriterion);
  });

});
