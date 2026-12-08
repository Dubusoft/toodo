import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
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
 * owner's terminal font, `font-terminal`), measuring its cell again once that font loaded, takes no input until a
 * writer turns it on, fits itself to a room, and runs the lease from its opening to its end, writing the stream's output into the terminal and crediting it once xterm rendered it.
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
  #settle = () => this.fitToRoom();

  constructor(
    element: HTMLElement,
    readonly laneKey: string,
    options: { readonly cursorBlink: boolean },
  ) {
    this.#element = element;
    const { fontFamily, fontSize } = getComputedStyle(element);
    this.baseFontSize = parseFloat(fontSize);
    this.terminal = new Terminal({
      ...options,
      scrollback: LANE_SCROLLBACK,
      disableStdin: true,
      fontFamily,
      fontSize: this.baseFontSize,
      theme,
    });
    this.terminal.loadAddon(this.#fit);
    this.terminal.open(element);
    this.#drawWithWebgl();
    void this.#measureOnceFontLoads(fontFamily);
  }

  /**
   * Measures the terminal's cell again once `family` has loaded, then settles the terminal in its room as a new room
   * size does. xterm.js measures the cell only as it opens and when `fontFamily` or `fontSize` changes, and the bundled
   * font may still be loading then, leaving the cell, and the glyphs WebGL keeps in its atlas, the fallback's. Both
   * weights are loaded, as WebGL draws each bold glyph into its atlas once too. They are loaded even when
   * `document.fonts.check` passes, as it does for an installed font while its bold face is still unloaded. A terminal
   * whose lease or view ended meanwhile is left alone.
   */
  async #measureOnceFontLoads(family: string): Promise<void> {
    // jsdom has no font set.
    const fonts = document.fonts as FontFaceSet | undefined;
    const faces = [`${this.baseFontSize}px ${family}`, `bold ${this.baseFontSize}px ${family}`];
    if (fonts === undefined) return;
    try {
      await Promise.all(faces.map((face) => fonts.load(face)));
    } catch (error) {
      console.warn("toodo: the lane terminal's font did not load", error);
      return;
    }
    if (this.#controller.signal.aborted) return;
    // xterm.js measures again only for a new option value: a generic fallback appended changes no glyph, but makes
    // `CharSizeService` measure the cell and the WebGL renderer draw into a new atlas, keyed by the font family.
    this.terminal.options.fontFamily = `${family}, monospace`;
    this.#settle();
  }

  /**
   * Draws the terminal with WebGL, which the terminal disposes of with itself. Without WebGL2, or once its context is
   * lost, xterm.js draws with the DOM.
   */
  #drawWithWebgl(): void {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.terminal.loadAddon(webgl);
    } catch (error) {
      console.warn("toodo: the lane terminal draws without WebGL", error);
    }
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

  /**
   * Calls `settle` each time `room` has settled at a new size, and once the terminal's font loaded (in place of fitting
   * the terminal to its room), until this is disposed of.
   */
  observeRoom(room: Element, settle: () => void): void {
    this.#settle = settle;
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
   * event. In the watch, the room scrolls natively through a spacer for the history, then through the overflow of the
   * newest screen. Without a room (a writer), only the shift key, or an app that did not ask for mouse reports, scrolls
   * the history, and only where it can scroll; otherwise the app keeps the wheel. A finger can drag and fling a
   * writer's history when the app has not asked for mouse reports; see `#scrollHistoryOnTouch`.
   */
  scrollHistory(watch?: { readonly room: HTMLElement; readonly spacer: HTMLElement }): void {
    if (watch !== undefined) {
      this.#scrollRoomHistory(watch);
      return;
    }
    let carried = 0;
    const onWheel = (event: WheelEvent) => {
      const { terminal } = this;
      const buffer = terminal.buffer.active;
      const up = event.deltaY < 0;
      const lines = this.#wheelLines(event);
      const canScroll = lines !== undefined && event.deltaY !== 0 && (up ? buffer.viewportY > 0 : buffer.viewportY < buffer.baseY);
      if (!canScroll || (!event.shiftKey && terminal.modes.mouseTrackingMode !== "none")) {
        carried = 0;
        return;
      }
      event.stopPropagation();
      event.preventDefault();
      const total = carried + lines;
      const whole = Math.trunc(total);
      carried = total - whole;
      if (whole !== 0) terminal.scrollLines(whole);
    };
    this.#element.addEventListener("wheel", onWheel, { capture: true, passive: false });
    const untouch = this.#scrollHistoryOnTouch();
    this.#unscroll = () => {
      this.#element.removeEventListener("wheel", onWheel, { capture: true });
      untouch();
    };
  }

  /**
   * Makes `room` the watch's one vertical scroller: `spacer`, below the terminal pinned at the room's top, is as tall as
   * the history, and the room's scroll through it picks the history line the terminal shows; past it, the room reveals
   * the rest of the newest screen. Each change of the terminal (output, its own scroll, a new line height) sizes the
   * spacer again and keeps the room on the line shown, or, at the newest screen, as far into it as it was. The line
   * height is measured once and again only when the screen's size changes, never per write. The wheel and a finger are
   * kept from xterm.js, unprevented, so the room scrolls natively; see `#scrollAlternateScreen` for the alternate screen.
   */
  #scrollRoomHistory({ room, spacer }: { readonly room: HTMLElement; readonly spacer: HTMLElement }): void {
    const { terminal } = this;
    const screen = this.#element.querySelector(".xterm-screen");
    let lineHeight = 0;
    /** The screen's line height as last measured: 0 while nothing is drawn, undefined until measured. */
    let measured: number | undefined;
    let spacerHeight = 0;
    let scrollingTerminal = false;
    const roomLine = (baseY: number) => Math.max(0, Math.min(baseY, Math.round(room.scrollTop / lineHeight)));
    const fromRoom = () => {
      if (lineHeight === 0) return;
      const { baseY, viewportY } = terminal.buffer.active;
      const line = roomLine(baseY);
      if (line === viewportY) return;
      scrollingTerminal = true;
      terminal.scrollToLine(line);
      scrollingTerminal = false;
    };
    const fromTerminal = () => {
      if (scrollingTerminal) return;
      measured ??= this.#lineHeight();
      const height = measured;
      if (height === undefined || height === 0) return;
      const { baseY, viewportY } = terminal.buffer.active;
      const nextSpacer = baseY * height;
      if (height === lineHeight && nextSpacer === spacerHeight && viewportY === roomLine(baseY)) return;
      const screenOffset = Math.max(0, room.scrollTop - spacerHeight);
      lineHeight = height;
      spacerHeight = nextSpacer;
      spacer.style.height = `${spacerHeight}px`;
      room.scrollTop = viewportY >= baseY ? spacerHeight + screenOffset : viewportY * lineHeight;
    };
    const observer = new ResizeObserver(([entry]) => {
      measured = (entry?.borderBoxSize[0]?.blockSize ?? 0) / terminal.rows;
      fromTerminal();
    });
    if (screen !== null) observer.observe(screen);
    const scroll = terminal.onScroll(fromTerminal);
    const write = terminal.onWriteParsed(fromTerminal);
    const stop = (event: Event) => event.stopPropagation();
    const inputs = ["wheel", "touchstart", "touchmove", "touchend", "touchcancel"] as const;
    for (const input of inputs) this.#element.addEventListener(input, stop, { capture: true, passive: true });
    room.addEventListener("scroll", fromRoom);
    fromTerminal();
    const unscrollAlternate = this.#scrollAlternateScreen(room);
    this.#unscroll = () => {
      unscrollAlternate();
      room.removeEventListener("scroll", fromRoom);
      for (const input of inputs) this.#element.removeEventListener(input, stop, true);
      observer.disconnect();
      scroll.dispose();
      write.dispose();
    };
  }

  /**
   * Lets the wheel and one finger dragging up and down scroll the agent's own history while the watched terminal is on
   * the alternate screen, which keeps no history of its own here, and returns what stops it. The room still moves
   * first: a screen taller than the room (scaled to its width only) scrolls natively to reveal its overflow, and only a
   * step the room can go no further in is taken from it (prevented) and sent as whole wheel steps through the lease's
   * session (`LaneTerminalSession.scroll`), the rest of a trackpad's or a finger's movement carried to the next: down
   * the wheel, or a finger going up, toward newer output. The room's scroll position is read only as the wheel or a
   * finger moves. A drag is told once it moved a few pixels; one going sideways or joined by a second finger is left to
   * the room, as is a mostly sideways wheel, and a finger lifted glides no further. On the main screen, before the
   * lease is granted, and once its server refused scrolls, the room scrolls natively as ever. Which screen shows is
   * followed as xterm.js switches buffers, never read per write.
   */
  #scrollAlternateScreen(room: HTMLElement): () => void {
    const element = this.#element;
    const { terminal } = this;
    let carried = 0;
    let drag: Omit<TouchDrag, "samples"> | null = null;
    const forwarding = () => this.#session?.scrollable === true;
    /** Whether the room can still scroll toward the newer output (down), or the older (up). */
    const roomMoves = (newer: boolean) =>
      newer ? room.scrollTop + room.clientHeight < room.scrollHeight - 1 : room.scrollTop > 0;
    /** Sends `lines` unless the room can still move that way, and tells whether it took them from the room. */
    const scrollBy = (lines: number) => {
      if (lines === 0 || roomMoves(lines > 0)) {
        carried = 0;
        return false;
      }
      const total = carried + lines;
      const whole = Math.trunc(total);
      carried = total - whole;
      if (whole !== 0) this.#session?.scroll(whole);
      return true;
    };
    const onWheel = (event: WheelEvent) => {
      const lines = this.#wheelLines(event);
      if (!forwarding() || lines === undefined || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        carried = 0;
        return;
      }
      if (scrollBy(lines)) event.preventDefault();
    };
    const onStart = (event: TouchEvent) => {
      carried = 0;
      const touch = event.touches.length === 1 ? event.touches[0] : undefined;
      drag =
        touch === undefined || !forwarding()
          ? null
          : { id: touch.identifier, startX: touch.clientX, startY: touch.clientY, y: touch.clientY, claimed: false };
    };
    const onMove = (event: TouchEvent) => {
      if (drag === null) return;
      if (event.touches.length !== 1) {
        drag = null;
        return;
      }
      const id = drag.id;
      const touch = Array.from(event.changedTouches).find((changed) => changed.identifier === id);
      if (touch === undefined) return;
      if (!drag.claimed) {
        const dx = touch.clientX - drag.startX;
        const dy = touch.clientY - drag.startY;
        if (Math.hypot(dx, dy) < TOUCH_SLOP) return;
        if (!event.cancelable || Math.abs(dy) <= Math.abs(dx) || !forwarding()) {
          drag = null;
          return;
        }
        drag.claimed = true;
      }
      const height = this.#lineHeight();
      if (height !== undefined && scrollBy((drag.y - touch.clientY) / height)) event.preventDefault();
      drag.y = touch.clientY;
    };
    const onEnd = () => {
      drag = null;
    };
    const passive = { capture: true, passive: true };
    const active = { capture: true, passive: false };
    /** Takes the wheel and the finger while the alternate screen shows, leaving the room alone on the main screen. */
    const follow = (type: "normal" | "alternate") => {
      carried = 0;
      drag = null;
      element.removeEventListener("wheel", onWheel, true);
      element.removeEventListener("touchstart", onStart, true);
      element.removeEventListener("touchmove", onMove, true);
      element.removeEventListener("touchend", onEnd, true);
      element.removeEventListener("touchcancel", onEnd, true);
      if (type !== "alternate") return;
      element.addEventListener("wheel", onWheel, active);
      element.addEventListener("touchstart", onStart, passive);
      element.addEventListener("touchmove", onMove, active);
      element.addEventListener("touchend", onEnd, passive);
      element.addEventListener("touchcancel", onEnd, passive);
    };
    follow(terminal.buffer.active.type);
    const buffers = terminal.buffer.onBufferChange((buffer) => follow(buffer.type));
    return () => {
      buffers.dispose();
      follow("normal");
    };
  }

  /**
   * Lets one finger dragging up and down scroll a writer's history, and returns what stops it. A drag is
   * told once it moved a few pixels: one going sideways, starting on xterm.js's scrollbar, or joined by a second finger
   * is left to the browser. One going up and down is taken only if the history can scroll that way and the app did not
   * ask for mouse reports. A finger lifted while moving glides on until it stops, the history can scroll no further,
   * or another touch starts.
   */
  #scrollHistoryOnTouch(): () => void {
    const element = this.#element;
    const { terminal } = this;
    let carried = 0;
    let drag: TouchDrag | null = null;
    let fling = 0;
    /** How many lines the history can scroll toward its oldest output (`older`) or its newest. */
    const historySpace = (older: boolean) => {
      const buffer = terminal.buffer.active;
      if (this.#lineHeight() === undefined) return 0;
      return older ? buffer.viewportY : buffer.baseY - buffer.viewportY;
    };
    const canScroll = (older: boolean) => terminal.modes.mouseTrackingMode === "none" && historySpace(older) > 0;
    const scrollBy = (pixels: number) => {
      if (pixels === 0) return true;
      const height = this.#lineHeight();
      if (height === undefined || historySpace(pixels < 0) === 0) {
        carried = 0;
        return false;
      }
      const buffer = terminal.buffer.active;
      const lines = carried + pixels / height;
      const whole = Math.max(-buffer.viewportY, Math.min(buffer.baseY - buffer.viewportY, Math.trunc(lines)));
      if (whole !== 0) terminal.scrollLines(whole);
      const tookAll = whole === Math.trunc(lines);
      carried = tookAll ? lines - whole : 0;
      return tookAll;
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
        const tookAll = canScroll(velocity < 0) && scrollBy(velocity * elapsed);
        velocity *= Math.exp(-elapsed / FLING_DECAY_MS);
        fling = tookAll && Math.abs(velocity) >= FLING_MIN_SPEED ? requestAnimationFrame(step) : 0;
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
