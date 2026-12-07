// A terminal's screen with its colors, read the way a watch-only viewer sees it: `hc attach --observe` never types into
// or resizes the terminal, and starts by painting the screen it joins (after `--history N` lines of scrollback) before
// it streams the live output. `hc read` gives the same lines with every escape sequence stripped.
//
// hc paints in one shape: mode resets and `ESC[H ESC[2J`; the scrollback lines asked for, each ended by CRLF, then
// line feeds that scroll them off the screen; `ESC[H ESC[2J`, tab stops and `ESC[H` again; each screen row as text and
// SGR sequences ended by CRLF (trailing blank rows left out); last the cursor put back with `ESC[<row>;<col>H`. For a
// full-screen app the alternate screen follows (`ESC[?1049h`) in the same shape. The rows are what is kept; the cursor
// move, once no alternate screen follows it, ends the paint, so the viewer is stopped there instead of after a wait.
import { spawnArgv } from "./hc.ts";
import { HC_PANE_PREFIX } from "./types.ts";

/** How long a paint may take to arrive before the viewer is stopped with what it has. */
export const OBSERVE_LIMIT_MS = 3_000;

const ESC = "\x1b";
/** A CSI sequence at the start of the string: parameters, intermediates, final byte. */
const CSI = /^\x1b\[([0-?]*)([ -/]*)([@-~])/;
/** An OSC sequence (a title, a hyperlink), ended by BEL or ST. */
const OSC = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;
/** The private modes that switch to the alternate screen. */
const ALT_SCREEN = /^\?(?:1049|1047|47)$/;

/** The rows a paint has given so far, and whether it ended. Each row starts with the SGR state its first cell has. */
export type Paint = { readonly rows: readonly string[]; readonly complete: boolean };

/** Whether an SGR sequence's parameters start by resetting every attribute (`ESC[m`, `ESC[0m`, `ESC[0;1m`). */
const resets = (params: string): boolean => params === "" || /^0*(?:[;:]|$)/.test(params);

/** Parses the paint `hc attach --observe` starts with (see the top of this file). */
export const parsePaint = (paint: string): Paint => {
  let rows: string[] = [];
  let phase: "preamble" | "rows" | "ended" = "preamble";
  let row = "";
  /** The SGR sequences in force since the last reset, which the next row starts with. */
  let carry = "";
  let i = 0;
  while (i < paint.length) {
    const rest = paint.slice(i);
    if (rest[0] === ESC) {
      const csi = CSI.exec(rest);
      if (csi) {
        const [whole, params = "", , final] = csi;
        i += whole.length;
        if (final === "h" && ALT_SCREEN.test(params)) {
          // A full-screen app's screen is painted after the main one it hides: start over with it.
          rows = [];
          row = carry = "";
          phase = "preamble";
        } else if (phase === "ended") {
          if (final !== "m" && !/^\?/.test(params)) return { rows, complete: true };
        } else if ((final === "H" || final === "f") && params === "") {
          // A home starts the rows that follow; the rows before it are scrollback, less the blank lines that scrolled it.
          rows.push(row);
          while (rows.length > 0 && plainRow(rows.at(-1)!).trim() === "") rows.pop();
          row = carry = "";
          phase = "rows";
        } else if (phase === "preamble") {
          continue;
        } else if (final === "m") {
          carry = resets(params) ? whole : carry + whole;
          row += whole;
        } else if (final === "H" || final === "f") {
          rows.push(row);
          phase = "ended";
        } else if (final === "C") {
          row += " ".repeat(Math.max(1, Number(params) || 1));
        }
        continue;
      }
      const osc = OSC.exec(rest);
      if (osc) { i += osc[0].length; continue; }
      // A sequence still arriving: wait for the rest of it.
      if (rest.length < 2 || (rest[1] === "[" && !/[@-~]/.test(rest.slice(2))) || rest[1] === "]") break;
      i += 2;
      continue;
    }
    const char = rest.codePointAt(0)!;
    i += char > 0xffff ? 2 : 1;
    if (phase === "ended" && char >= 0x20) return { rows, complete: true };
    if (phase !== "rows") continue;
    if (char === 0x0a) {
      rows.push(row);
      row = carry;
    } else if (char >= 0x20 && char !== 0x7f) {
      row += String.fromCodePoint(char);
    }
  }
  if (phase === "ended") return { rows, complete: true };
  if (phase === "rows" && row !== "") rows.push(row);
  return { rows, complete: false };
};

export const plainRow = (row: string): string => row.replace(/\x1b\[[0-?]*[ -/]*m/g, "");

/** The last `lines` rows of a paint that hold some text, with their SGR sequences, one per line. */
export const lastRows = (rows: readonly string[], lines: number): string[] => {
  let end = rows.length;
  while (end > 0 && plainRow(rows[end - 1]!).trim() === "") end--;
  return rows.slice(Math.max(0, end - lines), end);
};

export type ObserveStream = { readonly stdout: ReadableStream<Uint8Array>; readonly kill: () => void };
export type ObserveSpawn = (argv: readonly string[]) => ObserveStream;

export const observeArgv = (pane: string, history: number): string[] =>
  ["hc", "attach", "--observe", "--history", String(history), pane.slice(HC_PANE_PREFIX.length)];

export const spawnObserve: ObserveSpawn = (argv) => {
  const child = Bun.spawn(spawnArgv(argv), { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  return { stdout: child.stdout, kill: () => { child.kill(); } };
};

/**
 * The last `lines` lines of `pane`'s scrollback and screen with their colors, one row per line: read from the paint of a
 * watch-only viewer, stopped as soon as the paint ends (or after `limitMs`). Undefined when no row arrived.
 */
export const readStyled = async (spawn: ObserveSpawn, pane: string, lines: number, limitMs = OBSERVE_LIMIT_MS): Promise<string | undefined> => {
  const viewer = spawn(observeArgv(pane, lines));
  const reader = viewer.stdout.getReader();
  const decoder = new TextDecoder();
  let paint = "";
  let parsed: Paint = { rows: [], complete: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolve) => { timer = setTimeout(() => resolve("expired"), limitMs); });
  try {
    while (!parsed.complete) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === "expired" || next.done) break;
      paint += decoder.decode(next.value, { stream: true });
      parsed = parsePaint(paint);
    }
  } finally {
    clearTimeout(timer);
    viewer.kill();
    await reader.cancel().catch(() => undefined);
  }
  const rows = lastRows(parsed.rows, lines);
  return rows.length === 0 ? undefined : rows.join("\n");
};
