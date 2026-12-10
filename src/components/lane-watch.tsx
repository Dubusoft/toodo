import { useEffect, useEffectEvent, useRef } from "react";
import { LaneXterm, type TerminalEnding } from "@/components/lane-xterm";
import { openLaneWatch } from "@/web/lane-terminal";

/** The smallest font a lane's screen shrinks to, to fit a pane size another client set into the room. */
const MIN_FONT_SIZE = 7;
/** The steps the screen's font is sized in, so the same room and pane size always settle at the same font. */
const FONT_STEP = 0.25;

/**
 * A working lane's terminal, live and watch-only. Mounting it opens a watch of the terminal at the size that fits the
 * room it is given, streams the terminal's output into xterm.js and credits what xterm rendered; unmounting it closes
 * the watch. It never types into the terminal. Like Take over, it fits the lane's pane to its room, sending each new
 * size the room settles at, but the supervisor ignores those resizes while a writer holds the lane. When the pane is
 * at another size, because a writer holds the lane or another watcher's room changed later, it adopts the size the
 * lane's terminal reports without sending it back, so lines wrap as the pane draws them and no two views resize each
 * other in turn; its own room settling at a new size fits the pane to it again, at the base font. A reported size that
 * does not fit the room at the base font is drawn in the largest font, in steps down to a floor, at which the whole
 * screen fits the room's width and height, so no row is cut off; one that fits is drawn at the base font, never larger.
 * The font is fitted again as the room settles and once the font loaded. The screen is centered in any width it leaves
 * the room. A screen that does not fit even at the floor scrolls in the room, both ways, and the room stays scrolled to
 * its last rows, where the agent takes input and shows its status, as output arrives and the font is fitted, until the
 * owner scrolls it up; scrolling back to the bottom keeps it there again. The wheel and a finger first reveal that
 * overflow, then scroll the terminal's history, and while the agent draws on the alternate screen, which keeps no
 * history here, they scroll the agent's own history through the watch. `onReady` tells that the terminal is attached; `onEnd` that the watch ended
 * without an unmount, after which nothing more is sent.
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
  const container = useRef<HTMLDivElement>(null);
  const ready = useEffectEvent(onReady);
  const end = useEffectEvent(onEnd);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    const view = new LaneXterm(element, laneKey, { cursorBlink: false });
    view.scrollHistory("watch");
    const { terminal } = view;
    view.fitToRoom();
    // Set while the terminal takes the size the pane reports, which another client caused and must not be sent back.
    let adopting = false;
    terminal.onResize(({ cols, rows }) => {
      if (!adopting && view.attached) view.session?.resize(cols, rows);
    });
    let fontSize = view.baseFontSize;
    const setFontSize = (size: number) => {
      fontSize = Math.min(view.baseFontSize, Math.max(MIN_FONT_SIZE, Math.floor(size / FONT_STEP) * FONT_STEP));
      terminal.options.fontSize = fontSize;
    };
    /**
     * Sets the largest font, in steps up to the base font, at which the screen fits the room both ways. xterm.js lays the
     * screen out again as soon as its font is set, so each step reads the size it gives.
     */
    const fitFont = () => {
      const screen = element.querySelector(".xterm-screen");
      const room = { width: element.offsetWidth, height: element.offsetHeight };
      if (screen === null || room.width === 0 || room.height === 0) return;
      setFontSize(view.baseFontSize);
      const fits = () => {
        const { width, height } = screen.getBoundingClientRect();
        return width <= room.width && height <= room.height;
      };
      const { width, height } = screen.getBoundingClientRect();
      if (width === 0 || height === 0 || fits()) return;
      // The screen's size at the base font gives the first guess; the screen's own sizes settle it.
      setFontSize(fontSize * Math.min(room.width / width, room.height / height));
      while (fontSize > MIN_FONT_SIZE && !fits()) setFontSize(fontSize - FONT_STEP);
      while (fontSize < view.baseFontSize) {
        setFontSize(fontSize + FONT_STEP);
        if (fits()) continue;
        setFontSize(fontSize - FONT_STEP);
        break;
      }
    };
    // Whether the room shows the screen's last rows, which it keeps showing while the screen overflows it.
    let pinned = true;
    const atBottom = () => element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
    const pin = () => {
      if (pinned && !atBottom()) element.scrollTop = element.scrollHeight - element.clientHeight;
    };
    const onScroll = () => {
      pinned = atBottom();
    };
    element.addEventListener("scroll", onScroll);
    terminal.onWriteParsed(pin);
    // The size sent for the room is measured at the base font; the font is then fitted to the size the pane has.
    view.observeRoom(element, () => {
      setFontSize(view.baseFontSize);
      view.fitToRoom();
      fitFont();
      pin();
    });
    void view.run(openLaneWatch, {
      ready: (opened) => {
        if (terminal.cols !== opened.cols || terminal.rows !== opened.rows) view.session?.resize(terminal.cols, terminal.rows);
        ready();
      },
      size: (cols, rows) => {
        adopting = true;
        try {
          terminal.resize(cols, rows);
        } finally {
          adopting = false;
        }
        fitFont();
        pin();
      },
      end: (ending) => end(ending),
    });
    return () => {
      element.removeEventListener("scroll", onScroll);
      view.dispose();
    };
  }, [laneKey]);

  return <div ref={container} role="group" aria-label={label} className="size-full overflow-auto font-terminal text-xs [&_.xterm-screen]:mx-auto" />;
}
