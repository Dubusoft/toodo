import { useEffect, useEffectEvent, useRef } from "react";
import { LaneXterm, type TerminalEnding } from "@/components/lane-xterm";
import { openLaneWatch } from "@/web/lane-terminal";

/** The smallest font a lane's screen shrinks to, to fit the room's width; a screen wider than that scrolls sideways. */
const MIN_FONT_SIZE = 7;
const FONT_STEP = 0.25;

/**
 * A working lane's terminal, live and watch-only. Mounting it opens a watch of the terminal for the room it is given,
 * streams the terminal's output into xterm.js and credits what xterm rendered; unmounting it closes the watch. It never
 * types into the terminal or resizes it: it takes the size the lane's terminal reports (until then, the room's), drawn
 * in a font scaled down to fit the room's width, and the room scrolls what still does not fit; the wheel and a finger
 * scroll back through the output above the screen. `onReady` tells that the terminal is attached; `onEnd` that the
 * watch ended without an unmount, after which nothing more is sent.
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
  const ready = useEffectEvent(onReady);
  const end = useEffectEvent(onEnd);

  useEffect(() => {
    const box = room.current;
    const element = container.current;
    if (box === null || element === null) return;
    // The terminal's history scrolls above its screen, and the room scrolls a screen larger than itself.
    const view = new LaneXterm(element, laneKey, { cursorBlink: false });
    view.scrollHistory({ room: box });
    const { terminal } = view;
    let sized = false;
    let fontSize = view.baseFontSize;
    const setFontSize = (size: number) => {
      fontSize = size;
      terminal.options.fontSize = size;
    };
    const fitFont = () => {
      const screen = element.querySelector(".xterm-screen");
      const width = screen?.getBoundingClientRect().width ?? 0;
      if (screen === null || width === 0 || box.clientWidth === 0) return;
      setFontSize(Math.min(view.baseFontSize, Math.max(MIN_FONT_SIZE, (fontSize * box.clientWidth) / width)));
      // Glyphs do not widen quite in proportion to the font: shrink on while the screen is still wider than the room.
      while (fontSize > MIN_FONT_SIZE && screen.getBoundingClientRect().width > box.clientWidth) {
        setFontSize(Math.max(MIN_FONT_SIZE, fontSize - FONT_STEP));
      }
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
    <div ref={room} className="size-full overflow-auto [scrollbar-gutter:stable]">
      <div ref={container} role="group" aria-label={label} className="size-full font-mono text-xs" />
    </div>
  );
}
