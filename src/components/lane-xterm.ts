import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import {
  LANE_TERMINAL_MAX_SIZE,
  LANE_TERMINAL_MIN_SIZE,
  LANE_TERMINAL_SCROLLBACK_LINES,
  type LaneTerminalCloseReason,
  type LaneTerminalLease,
  type LaneTerminalOpen,
} from "@/lib/api";
import { paletteColor, TERMINAL_BACKGROUND, TERMINAL_FOREGROUND } from "@/lib/terminal-screen";
import { fromBase64, LaneTerminalSession, streamLaneTerminal } from "@/web/lane-terminal";

/** How long a room settles before it is measured again: dragging a panel's edge resizes it often. */
const SETTLE_MS = 100;

/** How far a finger moves, in CSS pixels, before its drag is told to go up and down or sideways. */
const TOUCH_SLOP = 6;

/** How far back, in milliseconds, a finger's moves tell how fast it was going when it lifted. */
const FLING_WINDOW_MS = 100;

/** How quickly a flung history slows: its speed falls by a factor of e every so many milliseconds, as iOS scrolling does. */
const FLING_DECAY_MS = 325;

/** The speeds, in pixels per millisecond, below which a fling stops and above which it goes no faster. */
const FLING_MIN_SPEED = 0.02;
const FLING_MAX_SPEED = 8;

/** xterm.js's own scrollbars: a finger on them drags the bar, not the screen. */
const SCROLLBAR = ".xterm-scrollable-element > .scrollbar";

/** A finger on the terminal: where it started, where it last was, and its recent moves (when, and where). */
type TouchDrag = {
  readonly id: number;
  readonly startX: number;
  readonly startY: number;
  y: number;
  claimed: boolean;
  samples: { readonly at: number; readonly y: number }[];
};

/** How many lines of output a lane's terminal keeps to scroll back through: as many as hc paints on attach. */
export const LANE_SCROLLBACK = LANE_TERMINAL_SCROLLBACK_LINES;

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
  #unscroll = () => {};

  constructor(
    element: HTMLElement,
    readonly laneKey: string,
    options: { readonly cursorBlink: boolean },
  ) {
    this.#element = element;
    const font = getComputedStyle(element);
    this.baseFontSize = parseFloat(font.fontSize);
    this.terminal = new Terminal({
      ...options,
      scrollback: LANE_SCROLLBACK,
      disableStdin: true,
      fontFamily: font.fontFamily,
      fontSize: this.baseFontSize,
      theme,
    });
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
   * Lets the wheel and the trackpad scroll the terminal's history (xterm.js would turn a wheel over a terminal that takes
   * no input into dropped arrow keys). Whole lines scroll, the rest of a trackpad's smooth movement carried to the next
   * event. With a `room` (a scrolling element around the terminal, as the watch has), the history sits above the screen:
   * the wheel always stays away from xterm.js, scrolls the room while it is not at its top going up, then the history,
   * and going down the history before the room. Without one (a writer), only the shift key, or an app that did not ask
   * for mouse reports, scrolls the history, and only where it can scroll; otherwise the app keeps the wheel. A finger
   * dragging up and down follows the same rules (dragging down goes back as the wheel going up does) and glides on once
   * flung; see `#scrollHistoryOnTouch`.
   */
  scrollHistory(options: { readonly room?: HTMLElement } = {}): void {
    const { room } = options;
    let carried = 0;
    const onWheel = (event: WheelEvent) => {
      const { terminal } = this;
      const buffer = terminal.buffer.active;
      const up = event.deltaY < 0;
      const lines = this.#wheelLines(event);
      const canScroll = lines !== undefined && event.deltaY !== 0 && (up ? buffer.viewportY > 0 : buffer.viewportY < buffer.baseY);
      const claims =
        canScroll && (room === undefined ? event.shiftKey || terminal.modes.mouseTrackingMode === "none" : !up || room.scrollTop <= 0);
      if (room !== undefined || claims) event.stopPropagation();
      if (!claims) {
        carried = 0;
        return;
      }
      event.preventDefault();
      const total = carried + lines;
      const whole = Math.trunc(total);
      carried = total - whole;
      if (whole !== 0) terminal.scrollLines(whole);
    };
    this.#element.addEventListener("wheel", onWheel, { capture: true, passive: false });
    const untouch = this.#scrollHistoryOnTouch(room);
    this.#unscroll = () => {
      this.#element.removeEventListener("wheel", onWheel, { capture: true });
      untouch();
    };
  }

  /**
   * Lets one finger dragging up and down scroll the history by the wheel's rules, and returns what stops it. A drag is
   * told once it moved a few pixels: one going sideways, starting on xterm.js's scrollbar, or joined by a second finger
   * is left to the browser. One going up and down is taken only if the lane can scroll that way (with a `room`, the room
   * or the history; without one, the history of an app that did not ask for mouse reports); otherwise the browser
   * scrolls the page around it. A taken drag moves the room and the history together in the wheel's order, the pixels
   * one cannot take going on to the next, and a finger lifted while moving glides on, slowing down, until it stops, the
   * lane can scroll no further, or another touch starts.
   */
  #scrollHistoryOnTouch(room: HTMLElement | undefined): () => void {
    const element = this.#element;
    const { terminal } = this;
    let carried = 0;
    let drag: TouchDrag | null = null;
    let fling = 0;
    /** How many pixels `room` can scroll toward its top (`older`) or its bottom. */
    const roomSpace = (older: boolean) => {
      if (room === undefined) return 0;
      const space = older ? room.scrollTop : room.scrollHeight - room.clientHeight - room.scrollTop;
      return space >= 1 ? space : 0;
    };
    /** How many lines the history can scroll toward its oldest output (`older`) or its newest. */
    const historySpace = (older: boolean) => {
      const buffer = terminal.buffer.active;
      if (this.#lineHeight() === undefined) return 0;
      return older ? buffer.viewportY : buffer.baseY - buffer.viewportY;
    };
    const canScroll = (older: boolean) =>
      room === undefined
        ? terminal.modes.mouseTrackingMode === "none" && historySpace(older) > 0
        : roomSpace(older) > 0 || historySpace(older) > 0;
    const scrollRoom = (pixels: number) => {
      if (room === undefined) return pixels;
      const taken = Math.sign(pixels) * Math.min(Math.abs(pixels), roomSpace(pixels < 0));
      room.scrollTop += taken;
      return pixels - taken;
    };
    const scrollLines = (pixels: number) => {
      const height = this.#lineHeight();
      if (height === undefined || historySpace(pixels < 0) === 0) {
        carried = 0;
        return pixels;
      }
      const buffer = terminal.buffer.active;
      const lines = carried + pixels / height;
      const whole = Math.max(-buffer.viewportY, Math.min(buffer.baseY - buffer.viewportY, Math.trunc(lines)));
      if (whole !== 0) terminal.scrollLines(whole);
      if (whole !== Math.trunc(lines)) {
        carried = 0;
        return (lines - whole) * height;
      }
      carried = lines - whole;
      return 0;
    };
    /** Scrolls by `pixels` (negative toward older output) in the wheel's order, returning the pixels nothing took. */
    const scrollBy = (pixels: number) => {
      const order = pixels < 0 ? [scrollRoom, scrollLines] : [scrollLines, scrollRoom];
      return order.reduce((left, scroll) => (left === 0 ? 0 : scroll(left)), pixels);
    };
    const stopFling = () => {
      cancelAnimationFrame(fling);
      fling = 0;
    };
    const startFling = (speed: number, from: number) => {
      let velocity = Math.max(-FLING_MAX_SPEED, Math.min(FLING_MAX_SPEED, speed));
      let last = from;
      const step = (now: number) => {
        const elapsed = Math.max(0, now - last);
        last = now;
        const left = canScroll(velocity < 0) ? scrollBy(velocity * elapsed) : velocity;
        velocity *= Math.exp(-elapsed / FLING_DECAY_MS);
        fling = left === 0 && Math.abs(velocity) >= FLING_MIN_SPEED ? requestAnimationFrame(step) : 0;
      };
      if (Math.abs(velocity) >= FLING_MIN_SPEED) fling = requestAnimationFrame(step);
    };
    const touchOf = (event: TouchEvent, id: number) => Array.from(event.changedTouches).find((touch) => touch.identifier === id);
    const onStart = (event: TouchEvent) => {
      stopFling();
      carried = 0;
      const touch = event.touches.length === 1 ? event.touches.item(0) : null;
      const onScrollbar = event.target instanceof Element && event.target.closest(SCROLLBAR) !== null;
      drag =
        touch === null || onScrollbar
          ? null
          : {
              id: touch.identifier,
              startX: touch.clientX,
              startY: touch.clientY,
              y: touch.clientY,
              claimed: false,
              samples: [{ at: event.timeStamp, y: touch.clientY }],
            };
    };
    const onMove = (event: TouchEvent) => {
      if (drag === null) return;
      if (event.touches.length !== 1) {
        drag = null;
        return;
      }
      const touch = touchOf(event, drag.id);
      if (touch === undefined) return;
      if (!drag.claimed) {
        const dx = touch.clientX - drag.startX;
        const dy = touch.clientY - drag.startY;
        if (Math.hypot(dx, dy) < TOUCH_SLOP) return;
        if (!event.cancelable || Math.abs(dy) <= Math.abs(dx) || !canScroll(dy > 0)) {
          drag = null;
          return;
        }
        drag.claimed = true;
      }
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      scrollBy(drag.y - touch.clientY);
      drag.y = touch.clientY;
      drag.samples = [...drag.samples, { at: event.timeStamp, y: touch.clientY }].filter(
        (sample) => event.timeStamp - sample.at <= FLING_WINDOW_MS,
      );
    };
    const onEnd = (event: TouchEvent) => {
      const ended = drag;
      if (ended === null || touchOf(event, ended.id) === undefined) return;
      drag = null;
      const [first] = ended.samples;
      const last = ended.samples.at(-1);
      if (!ended.claimed || first === undefined || last === undefined || last.at <= first.at) return;
      // A finger that rested before it lifted flings nothing.
      if (event.timeStamp - last.at > FLING_WINDOW_MS) return;
      startFling((first.y - last.y) / (last.at - first.at), event.timeStamp);
    };
    const onCancel = () => {
      stopFling();
      drag = null;
    };
    const passive = { capture: true, passive: true };
    element.addEventListener("touchstart", onStart, passive);
    element.addEventListener("touchmove", onMove, { capture: true, passive: false });
    element.addEventListener("touchend", onEnd, passive);
    element.addEventListener("touchcancel", onCancel, passive);
    return () => {
      stopFling();
      element.removeEventListener("touchstart", onStart, { capture: true });
      element.removeEventListener("touchmove", onMove, { capture: true });
      element.removeEventListener("touchend", onEnd, { capture: true });
      element.removeEventListener("touchcancel", onCancel, { capture: true });
    };
  }

  /** How many lines `event` scrolls by, or undefined when a pixel delta cannot be told in lines yet (nothing is drawn). */
  #wheelLines(event: WheelEvent): number | undefined {
    switch (event.deltaMode) {
      case WheelEvent.DOM_DELTA_LINE:
        return event.deltaY;
      case WheelEvent.DOM_DELTA_PAGE:
        return event.deltaY * this.terminal.rows;
      default: {
        const height = this.#lineHeight();
        return height === undefined ? undefined : event.deltaY / height;
      }
    }
  }

  /** How many CSS pixels high a line of the screen is, or undefined while nothing is drawn. */
  #lineHeight(): number | undefined {
    const height = this.#element.querySelector(".xterm-screen")?.getBoundingClientRect().height ?? 0;
    return height > 0 ? height / this.terminal.rows : undefined;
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
    this.#unscroll();
    if (this.#attached && !this.#over) {
      this.#session?.close().catch((error: unknown) => console.warn("toodo: closing the lane terminal failed", error));
    }
    this.#over = true;
    this.#controller.abort();
    this.terminal.dispose();
  }
}
