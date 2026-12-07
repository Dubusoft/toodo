// A lane's terminal lines as rows of styled runs, from the SGR sequences the supervisor keeps in a screen's `styled`
// lines (see `SupervisorScreen`). The colors are Ghostty's defaults, the emulator hc is built on, with the reds
// lightened to stay readable (>= 4.5:1) on the background.

export const TERMINAL_FOREGROUND = "#ffffff";
export const TERMINAL_BACKGROUND = "#282c34";

const BASE_COLORS = [
  "#1d1f21", "#f08080", "#b5bd68", "#f0c674", "#81a2be", "#b294bb", "#8abeb7", "#c5c8c6",
  "#666666", "#ff9999", "#b9ca4a", "#e7c547", "#7aa6da", "#c397d8", "#70c0b1", "#eaeaea",
];

const hex = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((part) => Math.min(255, Math.max(0, part)).toString(16).padStart(2, "0")).join("")}`;

/** Color `index` of the 256-color palette: the 16 base colors, the 6x6x6 cube, then 24 grays. */
export function paletteColor(index: number): string {
  if (index < 16) return BASE_COLORS[index] ?? TERMINAL_FOREGROUND;
  if (index < 232) {
    const level = (n: number) => (n === 0 ? 0 : 55 + n * 40);
    const n = index - 16;
    return hex(level(Math.floor(n / 36)), level(Math.floor(n / 6) % 6), level(n % 6));
  }
  const gray = 8 + (index - 232) * 10;
  return hex(gray, gray, gray);
}

export type TerminalStyle = {
  readonly color: string;
  /** Absent: the terminal's own background shows. */
  readonly background?: string;
  readonly bold?: true;
  readonly dim?: true;
  readonly italic?: true;
  readonly underline?: true;
  readonly strike?: true;
};

/** Text of one style; a `wide` run is one character that takes two cells. */
export type TerminalRun = { readonly text: string; readonly style: TerminalStyle; readonly wide: boolean };

/** One row and the cells it uses up to its last character or colored cell. */
export type TerminalRow = { readonly runs: readonly TerminalRun[]; readonly cells: number };

type Pen = {
  color?: string;
  background?: string;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  inverse?: true;
  hidden?: true;
};

/** Reads an extended color (`38;5;n`, `38;2;r;g;b`, or their colon forms) from `args`, the parameters after 38/48. */
function extendedColor(args: readonly number[]): { color?: string; used: number } {
  if (args[0] === 5 && args[1] !== undefined) return { color: paletteColor(args[1]), used: 2 };
  if (args[0] === 2 && args.length >= 4) return { color: hex(args[1]!, args[2]!, args[3]!), used: 4 };
  return { used: args.length };
}

function applySgr(pen: Pen, params: string): Pen {
  const next: Pen = { ...pen };
  const groups = params === "" ? ["0"] : params.split(";");
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    // A colon group carries its own arguments (`38:2::r:g:b`, `4:3`); a semicolon one takes the next groups.
    const sub = group.split(":").map((part) => (part === "" ? Number.NaN : Number(part)));
    const code = sub[0] || 0;
    if (code === 38 || code === 48) {
      let color: string | undefined;
      if (sub.length > 1) {
        const args = sub.slice(1);
        // `38:2:<colorspace>:r:g:b` names a color space before the channels.
        color = extendedColor(args[0] === 2 && args.length >= 5 ? [2, ...args.slice(2)] : args.filter((n) => !Number.isNaN(n))).color;
      } else {
        const found = extendedColor(groups.slice(i + 1).map(Number));
        color = found.color;
        i += found.used;
      }
      if (code === 38) next.color = color;
      else next.background = color;
      continue;
    }
    if (code === 0) for (const key of Object.keys(next) as (keyof Pen)[]) delete next[key];
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) {
      if (sub[1] === 0) delete next.underline;
      else next.underline = true;
    } else if (code === 7) next.inverse = true;
    else if (code === 8) next.hidden = true;
    else if (code === 9) next.strike = true;
    else if (code === 21) next.underline = true;
    else if (code === 22) { delete next.bold; delete next.dim; }
    else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code === 27) delete next.inverse;
    else if (code === 28) delete next.hidden;
    else if (code === 29) delete next.strike;
    else if (code >= 30 && code <= 37) next.color = paletteColor(code - 30);
    else if (code === 39) delete next.color;
    else if (code >= 40 && code <= 47) next.background = paletteColor(code - 40);
    else if (code === 49) delete next.background;
    else if (code >= 90 && code <= 97) next.color = paletteColor(code - 90 + 8);
    else if (code >= 100 && code <= 107) next.background = paletteColor(code - 100 + 8);
  }
  return next;
}

function styleOf(pen: Pen): TerminalStyle {
  let color = pen.color ?? TERMINAL_FOREGROUND;
  let background = pen.background;
  if (pen.inverse) [color, background] = [background ?? TERMINAL_BACKGROUND, color];
  if (pen.hidden) color = background ?? TERMINAL_BACKGROUND;
  return {
    color,
    ...(background !== undefined && { background }),
    ...(pen.bold && { bold: true }),
    ...(pen.dim && { dim: true }),
    ...(pen.italic && { italic: true }),
    ...(pen.underline && { underline: true }),
    ...(pen.strike && { strike: true }),
  };
}

const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
];
const ZERO_WIDTH = /^[\u0300-\u036f\u200b-\u200f\u20d0-\u20ff\ufe00-\ufe0f]$/u;

/** The cells a character takes in a terminal: 2 for East Asian wide ones and emoji, 0 for combining marks. */
export function cellWidth(char: string): 0 | 1 | 2 {
  if (ZERO_WIDTH.test(char)) return 0;
  const point = char.codePointAt(0) ?? 0;
  return WIDE_RANGES.some(([from, to]) => point >= from && point <= to) ? 2 : 1;
}

const SGR = /\x1b\[([0-9;:]*)m/g;

function parseRow(line: string): TerminalRow {
  const runs: TerminalRun[] = [];
  let pen: Pen = {};
  let cells = 0;
  let used = 0;
  const add = (text: string) => {
    const style = styleOf(pen);
    for (const char of text) {
      const width = cellWidth(char);
      const last = runs.at(-1);
      if (width === 2) runs.push({ text: char, style, wide: true });
      else if (last !== undefined && !last.wide && last.style === style) runs[runs.length - 1] = { ...last, text: last.text + char };
      else runs.push({ text: char, style, wide: false });
      cells += width;
      if (char !== " " || style.background !== undefined) used = cells;
    }
  };
  let at = 0;
  for (const match of line.matchAll(SGR)) {
    add(line.slice(at, match.index));
    pen = applySgr(pen, match[1] ?? "");
    at = match.index + match[0].length;
  }
  add(line.slice(at));
  return { runs, cells: used };
}

/**
 * `rows` folded at `columns` cells, the way a terminal made that narrow shows them: a row's blank tail is dropped first,
 * and a wide character that would straddle the edge starts the next line.
 */
export function wrapRows(rows: readonly TerminalRow[], columns: number): TerminalRow[] {
  const lines: TerminalRow[] = [];
  for (const row of rows) {
    const first = lines.length;
    let runs: TerminalRun[] = [];
    let cells = 0;
    let used = 0;
    let taken = 0;
    const flush = () => {
      lines.push({ runs, cells: used });
      runs = [];
      cells = used = 0;
    };
    for (const run of row.runs) {
      let text = "";
      for (const char of run.text) {
        const width = cellWidth(char);
        if (taken + width > row.cells) break;
        if (cells + width > columns) {
          if (text !== "") runs.push({ ...run, text });
          text = "";
          flush();
        }
        text += char;
        cells += width;
        taken += width;
        if (char !== " " || run.style.background !== undefined) used = cells;
      }
      if (text !== "") runs.push({ ...run, text });
    }
    if (runs.length > 0 || lines.length === first) flush();
  }
  return lines;
}

/** The rows of a screen's `styled` lines, each starting from the default style. */
export const parseStyledScreen = (styled: string): TerminalRow[] => styled.split("\n").map(parseRow);

/** The rows of a screen's plain text, for a supervisor that sent no colors. */
export const parsePlainScreen = (text: string): TerminalRow[] => text.split("\n").map((line) => parseRow(line.replace(/\x1b/g, "")));
