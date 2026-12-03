import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import {
  LANE_TERMINAL_MAX_SIZE,
  LANE_TERMINAL_MIN_SIZE,
  type LaneTerminalCloseReason,
  type LaneTerminalLease,
  type LaneTerminalOpen,
} from "@/lib/api";
import { paletteColor, TERMINAL_BACKGROUND, TERMINAL_FOREGROUND } from "@/lib/terminal-screen";
import { fromBase64, LaneTerminalSession, streamLaneTerminal } from "@/web/lane-terminal";

/** How long a room settles before it is measured again: dragging a panel's edge resizes it often. */
const SETTLE_MS = 100;

/** The colors the recent screen draws lanes in (`terminal-screen.ts`), so a live terminal changes none of them. */
const theme: ITheme = {
  foreground: TERMINAL_FOREGROUND,
  background: TERMINAL_BACKGROUND,
  cursor: TERMINAL_FOREGROUND,
  cursorAccent: TERMINAL_BACKGROUND,
  black: paletteColor(0),
  red: paletteColor(1),
  green: paletteColor(2),
  yellow: paletteColor(3),
  blue: paletteColor(4),
  magenta: paletteColor(5),
  cyan: paletteColor(6),
  white: paletteColor(7),
  brightBlack: paletteColor(8),
  brightRed: paletteColor(9),
  brightGreen: paletteColor(10),
  brightYellow: paletteColor(11),
  brightBlue: paletteColor(12),
  brightMagenta: paletteColor(13),
  brightCyan: paletteColor(14),
  brightWhite: paletteColor(15),
};

const clampSize = (n: number) => Math.min(LANE_TERMINAL_MAX_SIZE, Math.max(LANE_TERMINAL_MIN_SIZE, n));

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

/**
 * How a lease of a lane's terminal ended other than by its view closing: the server `closed` it and said why; it was
 * `refused` (the lease or its stream was refused, or the server not reached); or it `failed` when an input, resize or
 * credit was refused.
 */
export type TerminalEnding =
  | { readonly kind: "closed"; readonly reason: LaneTerminalCloseReason }
  | { readonly kind: "refused" | "failed"; readonly error: Error };

/** What `LaneXterm.run` tells of its lease. */
export type LeaseEvents = {
  readonly ready: (opened: LaneTerminalOpen) => void;
  readonly size?: (cols: number, rows: number) => void;
  readonly end: (ending: TerminalEnding) => void;
};

/**
 * xterm.js in `element` showing a lease of lane `laneKey`'s terminal: what the writer (`ManualTerminal`) and the
 * watcher (`LaneWatch`) share. It draws in the recent screen's colors and the font the element's classes give it (the
 * app's monospace text), takes no input until a writer turns it on, fits itself to a room, and runs the lease from its
 * opening to its end, writing the stream's output into the terminal and crediting it once xterm rendered it.
 */
export class LaneXterm {
  readonly terminal: Terminal;
  readonly baseFontSize: number;
  readonly #element: HTMLElement;
  readonly #fit = new FitAddon();
  readonly #controller = new AbortController();
  #session: LaneTerminalSession | null = null;
  #attached = false;
  #over = false;
  #unobserve = () => {};

  constructor(
    element: HTMLElement,
    readonly laneKey: string,
    options: { readonly cursorBlink: boolean; readonly scrollback?: number },
  ) {
    this.#element = element;
    const font = getComputedStyle(element);
    this.baseFontSize = parseFloat(font.fontSize);
    this.terminal = new Terminal({ ...options, disableStdin: true, fontFamily: font.fontFamily, fontSize: this.baseFontSize, theme });
    this.terminal.loadAddon(this.#fit);
    this.terminal.open(element);
  }

  get session(): LaneTerminalSession | null {
    return this.#session;
  }

  get attached(): boolean {
    return this.#attached;
  }

  /** Fits the terminal to the element's room. A view that does not show has no room; it is fitted once it shows. */
  fitToRoom(): void {
    if (this.#element.offsetWidth === 0 || this.#element.offsetHeight === 0) return;
    const proposed = this.#fit.proposeDimensions();
    if (proposed === undefined || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return;
    const cols = clampSize(proposed.cols);
    const rows = clampSize(proposed.rows);
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.terminal.resize(cols, rows);
  }

  /** Calls `settle` each time `room` has settled at a new size, until this is disposed of. */
  observeRoom(room: Element, settle: () => void): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(settle, SETTLE_MS);
    });
    observer.observe(room);
    this.#unobserve = () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }

  /**
   * Asks for the lease with `open` at the terminal's size and streams its output into the terminal until it ends:
   * `on.ready` is told once the stream attached the terminal (opened at the size it is given), `on.size` each size the
   * lane's terminal reports (a watch hears it before the first output and on each resize), and `on.end`, once, how
   * the lease ended, unless this was disposed of first; nothing more is sent after it. The session (`session`), which
   * credits rendered output, exists once the lease was granted, and a writer sends input through it.
   */
  async run(open: (key: string, size: LaneTerminalOpen) => Promise<LaneTerminalLease>, on: LeaseEvents): Promise<void> {
    const opened = { cols: this.terminal.cols, rows: this.terminal.rows };
    const finish = (ending: TerminalEnding) => {
      if (this.#over) return;
      this.#over = true;
      this.#session?.stop();
      this.#controller.abort();
      on.end(ending);
    };
    try {
      const lease = await open(this.laneKey, opened);
      if (this.#over) return;
      this.#session = new LaneTerminalSession(this.laneKey, lease.id, (error) =>
        finish(error instanceof TypeError ? { kind: "closed", reason: "lost" } : { kind: "failed", error: asError(error) }),
      );
      await streamLaneTerminal(this.laneKey, lease, this.#controller.signal, (event) => {
        switch (event.type) {
          case "ready":
            this.#attached = true;
            on.ready(opened);
            break;
          case "size":
            on.size?.(event.cols, event.rows);
            break;
          case "data": {
            const bytes = fromBase64(event.bytesB64);
            const through = event.offset + bytes.length;
            this.terminal.write(bytes, () => this.#session?.rendered(through));
            break;
          }
          case "closed":
            finish({ kind: "closed", reason: event.reason });
            break;
        }
      });
      finish({ kind: "closed", reason: "lost" });
    } catch (error) {
      finish(this.#attached ? { kind: "closed", reason: "lost" } : { kind: "refused", error: asError(error) });
    }
  }

  /** Lets the lease go, closing it if it attached and has not ended, and frees the terminal: its view closed. */
  dispose(): void {
    this.#unobserve();
    if (this.#attached && !this.#over) {
      this.#session?.close().catch((error: unknown) => console.warn("toodo: closing the lane terminal failed", error));
    }
    this.#over = true;
    this.#controller.abort();
    this.terminal.dispose();
  }
}
