import { describe, expect, it } from "vitest";
import { rowHeight, rowsTop, timelineRowBand } from "@/components/timeline/geometry";

/** The vertical translation that puts `row` at the top of the rows. */
const atRow = (row: number) => -(rowsTop + row * rowHeight);

describe("timelineRowBand", () => {
  it("draws four chunks of at least 20 rows from the top, even in an unmeasured panel", () => {
    expect(timelineRowBand(0, 0)).toEqual({ first: 0, last: 80 });
    expect(timelineRowBand(atRow(19), 0)).toEqual({ first: 0, last: 80 });
  });

  it("moves a chunk at a time, keeping one chunk above the top row", () => {
    expect(timelineRowBand(atRow(20), 0)).toEqual({ first: 0, last: 80 });
    expect(timelineRowBand(atRow(39), 0)).toEqual({ first: 0, last: 80 });
    expect(timelineRowBand(atRow(40), 0)).toEqual({ first: 20, last: 100 });
    expect(timelineRowBand(atRow(250), 0)).toEqual({ first: 220, last: 300 });
  });

  it("counts a translation or height that is not a number as the top of an unmeasured panel", () => {
    expect(timelineRowBand(Number.NaN, Number.NaN)).toEqual({ first: 0, last: 80 });
  });

  it("takes a screen of rows as a chunk in a tall panel", () => {
    // 1000 / 40 = 25 rows a chunk.
    expect(timelineRowBand(0, 1000)).toEqual({ first: 0, last: 100 });
    expect(timelineRowBand(atRow(60), 1001)).toEqual({ first: 26, last: 130 });
  });
});
