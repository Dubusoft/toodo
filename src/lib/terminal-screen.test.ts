import { describe, expect, it } from "vitest";
import { cellWidth, paletteColor, parsePlainScreen, parseStyledScreen, TERMINAL_BACKGROUND, TERMINAL_FOREGROUND, wrapRows } from "@/lib/terminal-screen";

const styles = (line: string) => parseStyledScreen(line)[0]!.runs.map((run) => [run.text, run.style]);

describe("parseStyledScreen", () => {
  it("reads the base, 256-color and truecolor foregrounds and backgrounds, in semicolon and colon forms", () => {
    expect(styles("\x1b[31ma\x1b[38;5;208mb\x1b[38;2;10;200;255mc\x1b[38:2::1:2:3md\x1b[48:5:4me\x1b[0mf")).toEqual([
      ["a", { color: "#cc6666" }],
      ["b", { color: "#ff8700" }],
      ["c", { color: "#0ac8ff" }],
      ["d", { color: "#010203" }],
      ["e", { color: "#010203", background: "#81a2be" }],
      ["f", { color: TERMINAL_FOREGROUND }],
    ]);
  });

  it("keeps bold, dim, italic, underline and strike until they are turned off, and swaps the colors for inverse", () => {
    expect(styles("\x1b[1;3;4;9mon\x1b[22;23;24;29moff\x1b[2mdim\x1b[0;7minv\x1b[32;7mgreen\x1b[27mback")).toEqual([
      ["on", { color: TERMINAL_FOREGROUND, bold: true, italic: true, underline: true, strike: true }],
      ["off", { color: TERMINAL_FOREGROUND }],
      ["dim", { color: TERMINAL_FOREGROUND, dim: true }],
      ["inv", { color: TERMINAL_BACKGROUND, background: TERMINAL_FOREGROUND }],
      ["green", { color: TERMINAL_BACKGROUND, background: "#b5bd68" }],
      ["back", { color: "#b5bd68" }],
    ]);
  });

  it("counts a wide character as two cells and a row's cells up to its last character or colored cell", () => {
    const [plain, colored] = parseStyledScreen("한a   \n\x1b[44mx  \x1b[0m  ");
    expect(plain!.runs.map((run) => [run.text, run.wide])).toEqual([["한", true], ["a   ", false]]);
    expect(plain!.cells).toBe(3);
    expect(colored!.cells).toBe(3);
  });
});

describe("wrapRows", () => {
  const texts = (rows: ReturnType<typeof wrapRows>) => rows.map((row) => [row.runs.map((run) => run.text).join("|"), row.cells]);

  it("folds a row at the width keeping each run's style, drops its blank tail first, and keeps blank rows", () => {
    expect(texts(wrapRows(parseStyledScreen("\x1b[31mabcdef\x1b[0mgh      \n\nxy    "), 4))).toEqual([
      ["abcd", 4], ["ef|gh", 4], ["", 0], ["xy", 2],
    ]);
    expect(wrapRows(parseStyledScreen("\x1b[31mabcdef"), 4)[1]!.runs[0]!.style).toEqual({ color: "#cc6666" });
  });

  it("moves a wide character that would straddle the edge to the next line", () => {
    expect(texts(wrapRows(parseStyledScreen("abc한글"), 4))).toEqual([["abc", 3], ["한|글", 4]]);
  });
});

describe("terminal colors", () => {
  it("maps the color cube and the gray ramp", () => {
    expect([paletteColor(16), paletteColor(196), paletteColor(231), paletteColor(232), paletteColor(255)]).toEqual([
      "#000000", "#ff0000", "#ffffff", "#080808", "#eeeeee",
    ]);
  });

  it("measures cells like a terminal", () => {
    expect(["a", "한", "漢", "🙂", "\u0301"].map(cellWidth)).toEqual([1, 2, 2, 2, 0]);
  });
});

it("shows a plain screen in the terminal's default colors", () => {
  expect(parsePlainScreen("$ npm test\nok").map((row) => row.runs.map((run) => [run.text, run.style]))).toEqual([
    [["$ npm test", { color: TERMINAL_FOREGROUND }]],
    [["ok", { color: TERMINAL_FOREGROUND }]],
  ]);
});
