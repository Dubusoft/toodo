import { expect, test } from "bun:test";
import { lastRows, type ObserveSpawn, parsePaint, readStyled } from "../src/runtime/hc-paint.ts";
import { queryScreen } from "../src/runner/queries.ts";
import type { Runner } from "../src/run.ts";

// The shape `hc attach --observe --history N` paints (captured from hc 0.1.22): mode resets and a clear, the scrollback
// lines, line feeds that scroll them off, the clear and tab stops again, the screen rows, the cursor put back.
const PREAMBLE = "\x18\x1b[!p\x1b[?2026l\x1b[?1004h\x1b[=0;1u\x1b[?1049l\x1b[H\x1b[2J";
const TABS = "\x1b[H\x1b[2J\x1b[3g\x1b[9G\x1bH\x1b[17G\x1bH\x1b[H";
const SCREEN = "\x1b[0m\x1b[48;5;4m blue \x1b[0m\r\n\x1b[1m\x1b[38;5;1mbold red\r\nstill red\x1b[0m end\r\n";
const PAINT = `${PREAMBLE}old 1\r\nold 2\r\n${"\n".repeat(5)}${TABS}${SCREEN}\x1b[120;1H\x1b[0m`;

const BLUE = "\x1b[0m\x1b[48;5;4m blue \x1b[0m";
const BOLD_RED = "\x1b[0m\x1b[1m\x1b[38;5;1mbold red";
const STILL_RED = "\x1b[0m\x1b[1m\x1b[38;5;1mstill red\x1b[0m end";

test("a paint gives its scrollback and screen rows, each starting with the style in force, and ends at the cursor move", () => {
  expect(parsePaint(PAINT)).toEqual({ rows: ["old 1", "old 2", BLUE, BOLD_RED, STILL_RED, "\x1b[0m"], complete: true });
  expect(lastRows(parsePaint(PAINT).rows, 3)).toEqual([BLUE, BOLD_RED, STILL_RED]);
});

test("a full-screen app's paint gives the alternate screen drawn after the main one, and output after the paint is left out", () => {
  const alt = `${PREAMBLE}${TABS}main title\x1b[2;1H\x1b[0m\x1b]2;title\x1b\\\x1b[?1049h\x1b[!p\x1b[?25l${TABS}\x1b[38;2;181;152;189mapp\r\nrow 2\x1b[0m\r\n\x1b[40;3H\x1b[0m\x1b]7501;state=idle\x07`;
  const app = "\x1b[38;2;181;152;189mapp";
  expect(parsePaint(alt)).toEqual({ rows: [app, `${app.slice(0, -3)}row 2\x1b[0m`, "\x1b[0m"], complete: true });
  expect(parsePaint(`${PAINT}\x1b[Hlive redraw`).rows).toEqual(parsePaint(PAINT).rows);
});

test("a paint cut short, even inside an escape sequence, is not complete", () => {
  expect(parsePaint(PAINT.slice(0, PAINT.indexOf("still"))).complete).toBe(false);
  expect(parsePaint(PAINT.slice(0, PAINT.indexOf("\x1b[120;1H") + 4))).toMatchObject({ complete: false });
});

/** A viewer whose output arrives in `chunks` and then stays open, as `hc attach --observe` does. */
const viewer = (chunks: readonly string[]) => {
  const seen: { argv?: readonly string[]; killed: boolean } = { killed: false };
  const spawn: ObserveSpawn = (argv) => {
    seen.argv = argv;
    return {
      stdout: new ReadableStream<Uint8Array>({
        start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); },
      }),
      kill: () => { seen.killed = true; },
    };
  };
  return { spawn, seen };
};

test("the styled screen is read from a watch-only viewer that is stopped once its paint ends", async () => {
  const { spawn, seen } = viewer([PAINT.slice(0, 40), PAINT.slice(40)]);
  expect(await readStyled(spawn, "hc:t7", 3)).toBe([BLUE, BOLD_RED, STILL_RED].join("\n"));
  expect(seen).toEqual({ argv: ["hc", "attach", "--observe", "--history", "3", "t7"], killed: true });
});

test("q.screen styled answers the plain lines with the styled ones, and the plain read alone when the viewer painted nothing", async () => {
  const reads: string[][] = [];
  const run: Runner = async (argv) => { reads.push([...argv]); return { code: 0, out: JSON.stringify({ text: "plain\n" }), err: "" }; };
  const styled = await queryScreen({ run, observe: viewer([PAINT]).spawn }, { pane: "hc:t7", lines: 40, source: "styled" });
  expect(styled).toEqual({ text: "old 1\nold 2\n blue\nbold red\nstill red end", styled: ["old 1", "old 2", BLUE, BOLD_RED, STILL_RED].join("\n") });
  expect(reads).toEqual([]);
  expect(await queryScreen({ run, observe: viewer([`${PREAMBLE}\x1b[1;1H`]).spawn }, { pane: "hc:t7", lines: 40, source: "styled" }))
    .toEqual({ text: "plain" });
  expect(reads).toEqual([["hc", "--json", "read", "t7", "--lines", "40"]]);
});
