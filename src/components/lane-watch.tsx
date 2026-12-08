import { useEffect, useEffectEvent, useRef } from "react";
import { LaneXterm, type TerminalEnding } from "@/components/lane-xterm";
import { openLaneWatch } from "@/web/lane-terminal";

/** The smallest font a lane's screen shrinks to, to fit the room's width; a screen wider than that scrolls sideways. */
const MIN_FONT_SIZE = 7;
/** How many times the element's own font a lane's screen grows to, to fill a room wider than it; past that it stays narrower. */
const MAX_FONT_SCALE = 2;
/** The steps the screen's font is sized in, so the same room and screen always settle at the same font. */
const FONT_STEP = 0.25;

/**
 * A working lane's terminal, live and watch-only. Mounting it opens a watch of the terminal for the room it is given,
 * streams the terminal's output into xterm.js and credits what xterm rendered; unmounting it closes the watch. It never
 * types into the terminal or resizes it: it takes the size the lane's terminal reports (until then, the room's), drawn
 * in the largest font at which it fits the room's width, so it fills the room without overflowing it. Cells are whole
 * device pixels, so the screen can still leave the room a remainder; it is split evenly to the screen's left and right
 * (xterm.js maps the pointer from the screen's own position, so selection stays true). The room scrolls
 * through history with the screen pinned at its top, then reveals any overflow of the newest screen; a wide screen can
 * still scroll sideways. While the agent draws on the alternate screen, which keeps no history here, the wheel and a
 * finger scroll the agent's own history through the watch once the room can scroll no further their way, so a screen
 * taller than the room is still revealed first (a server that does not know scrolls leaves them to the room).
 * `onReady` tells that the terminal is attached; `onEnd` that the watch ended without an unmount, after which nothing
 * more is sent.
 */
export function LaneWatch({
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
  const room = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const ready = useEffectEvent(onReady);
  const end = useEffectEvent(onEnd);

  useEffect(() => {
    const box = room.current;
    const element = container.current;
    const history = spacer.current;
    if (box === null || element === null || history === null) return;
    const view = new LaneXterm(element, laneKey, { cursorBlink: false });
    view.scrollHistory({ room: box, spacer: history });
    const { terminal } = view;
    let sized = false;
    const maxFontSize = MAX_FONT_SCALE * view.baseFontSize;
    let fontSize = view.baseFontSize;
    const setFontSize = (size: number) => {
      fontSize = Math.min(maxFontSize, Math.max(MIN_FONT_SIZE, Math.floor(size / FONT_STEP) * FONT_STEP));
      terminal.options.fontSize = fontSize;
    };
    /** The room's and the screen's widths the font was last fitted to: the same pair again needs no new fit. */
    let fitted = { room: 0, screen: 0 };
    /**
     * Sets the largest font, in steps, at which the screen is no wider than the room. xterm.js lays the screen out
     * again as soon as its size or font is set, so each step reads the width it gives. A cell is a whole number of
     * device pixels, which grows by jumps with the font, so a screen that fits can still leave the room a little wider.
     */
    const fitFont = () => {
      const screen = element.querySelector(".xterm-screen");
      const room = box.clientWidth;
      const width = () => screen?.getBoundingClientRect().width ?? 0;
      if (screen === null || width() === 0 || room === 0) return;
      if (room === fitted.room && width() === fitted.screen) return;
      // The width of a column at this font gives the first guess; the screen's own widths settle it.
      setFontSize((fontSize * room) / width());
      while (fontSize < maxFontSize && width() <= room) setFontSize(fontSize + FONT_STEP);
      while (fontSize > MIN_FONT_SIZE && width() > room) setFontSize(fontSize - FONT_STEP);
      fitted = { room, screen: width() };
    };
    view.fitToRoom();
    view.observeRoom(box, () => (sized ? fitFont() : view.fitToRoom()));
    void view.run(openLaneWatch, {
      ready: () => ready(),
      size: (cols, rows) => {
        sized = true;
        terminal.resize(cols, rows);
        fitFont();
      },
      end: (ending) => end(ending),
    });
    return () => view.dispose();
  }, [laneKey]);

  return (
    // The room keeps a scrollbar's gutter, so one appearing does not narrow it and shrink the font again.
    <div ref={room} className="size-full overflow-auto [overflow-anchor:none] [scrollbar-gutter:stable]">
      <div
        ref={container}
        role="group"
        aria-label={label}
        className="sticky top-0 min-h-full w-full font-terminal text-xs [&_.xterm-scrollable-element>.scrollbar]:hidden [&_.xterm-viewport]:overflow-clip! [&_.xterm-screen]:mx-auto"
      />
      <div ref={spacer} aria-hidden="true" />
    </div>
  );
}
