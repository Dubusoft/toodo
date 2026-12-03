import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import { useEffect, useEffectEvent, useRef } from "react";
import { LANE_TERMINAL_MAX_SIZE, LANE_TERMINAL_MIN_SIZE, type LaneTerminalCloseReason } from "@/lib/api";
import { paletteColor, TERMINAL_BACKGROUND, TERMINAL_FOREGROUND } from "@/lib/terminal-screen";
import { fromBase64, LaneTerminalSession, openLaneTerminal, streamLaneTerminal } from "@/web/lane-terminal";

/** How long the room settles before the terminal is fitted to it again: dragging a panel's edge resizes it often. */
const FIT_DEBOUNCE_MS = 100;

/** The colors the recent screen draws lanes in (`terminal-screen.ts`), so taking control changes none of them. */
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

const encoder = new TextEncoder();

const clampSize = (n: number) => Math.min(LANE_TERMINAL_MAX_SIZE, Math.max(LANE_TERMINAL_MIN_SIZE, n));

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

/**
 * How control of a lane's terminal ended other than by the owner releasing it: the server `closed` the lease and said
 * why; control was `refused` (the lease or its stream was refused, or the server not reached); or it `failed` when an
 * input, resize or credit was refused.
 */
export type TerminalEnding =
  | { readonly kind: "closed"; readonly reason: LaneTerminalCloseReason }
  | { readonly kind: "refused" | "failed"; readonly error: Error };

/**
 * A manual lane's live terminal to type into. Mounting it takes control of the lane, so only the owner's click mounts
 * it: it reserves the lane's writer at the size that fits the room it is given, streams the terminal's output into
 * xterm.js, credits what xterm rendered, and sends what is typed and each new size the room fits while it shows.
 * Unmounting it releases control. `onReady` tells that the terminal is attached; `onEnd` that control ended without
 * an unmount, after which nothing more is sent.
 */
export function ManualTerminal({
  laneKey,
  label,
  onReady,
  onEnd,
}: {
  laneKey: string;
  label: string;
  onReady: () => void;
  onEnd: (ending: TerminalEnding) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const ready = useEffectEvent(onReady);
  const end = useEffectEvent(onEnd);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    // The font of the app's monospace text, which the classes below give the element.
    const font = getComputedStyle(element);
    const terminal = new Terminal({ cursorBlink: true, disableStdin: true, fontFamily: font.fontFamily, fontSize: parseFloat(font.fontSize), theme });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const fitToRoom = () => {
      // A view that does not show has no room; it is fitted once it shows.
      if (element.offsetWidth === 0 || element.offsetHeight === 0) return;
      const proposed = fit.proposeDimensions();
      if (proposed === undefined || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) return;
      const cols = clampSize(proposed.cols);
      const rows = clampSize(proposed.rows);
      if (cols !== terminal.cols || rows !== terminal.rows) terminal.resize(cols, rows);
    };
    fitToRoom();

    const controller = new AbortController();
    let session: LaneTerminalSession | null = null;
    let attached = false;
    let over = false;
    const finish = (ending: TerminalEnding) => {
      if (over) return;
      over = true;
      session?.stop();
      controller.abort();
      end(ending);
    };

    terminal.onData((data) => session?.input(encoder.encode(data)));
    // Mouse reports that are not UTF-8: one byte per character.
    terminal.onBinary((data) => session?.input(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff)));
    terminal.onResize(({ cols, rows }) => {
      if (attached) session?.resize(cols, rows);
    });
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(fitToRoom, FIT_DEBOUNCE_MS);
    });
    observer.observe(element);

    void (async () => {
      const opened = { cols: terminal.cols, rows: terminal.rows };
      try {
        const lease = await openLaneTerminal(laneKey, opened);
        if (over) return;
        session = new LaneTerminalSession(laneKey, lease.id, (error) =>
          finish(error instanceof TypeError ? { kind: "closed", reason: "lost" } : { kind: "failed", error: asError(error) }),
        );
        await streamLaneTerminal(laneKey, lease, controller.signal, (event) => {
          switch (event.type) {
            case "ready":
              attached = true;
              terminal.options.disableStdin = false;
              // The room may have changed while the lease was opening.
              if (terminal.cols !== opened.cols || terminal.rows !== opened.rows) session?.resize(terminal.cols, terminal.rows);
              terminal.focus();
              ready();
              break;
            case "data": {
              const bytes = fromBase64(event.bytesB64);
              const through = event.offset + bytes.length;
              terminal.write(bytes, () => session?.rendered(through));
              break;
            }
            case "closed":
              finish({ kind: "closed", reason: event.reason });
              break;
          }
        });
        finish({ kind: "closed", reason: "lost" });
      } catch (error) {
        finish(attached ? { kind: "closed", reason: "lost" } : { kind: "refused", error: asError(error) });
      }
    })();

    return () => {
      clearTimeout(fitTimer);
      observer.disconnect();
      if (attached && !over) {
        session?.close().catch((error: unknown) => console.warn("toodo: releasing the lane terminal failed", error));
      }
      over = true;
      controller.abort();
      terminal.dispose();
    };
  }, [laneKey]);

  return <div ref={container} role="group" aria-label={label} className="size-full font-mono text-xs" />;
}
