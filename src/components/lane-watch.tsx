import { useEffect, useEffectEvent, useRef } from "react";
import { LaneXterm, type TerminalEnding } from "@/components/lane-xterm";
import { openLaneWatch } from "@/web/lane-terminal";

/**
 * A working lane's terminal, live and watch-only. Mounting it opens a watch of the terminal at the size that fits the
 * room it is given, streams the terminal's output into xterm.js and credits what xterm rendered; unmounting it closes
 * the watch. It never types into the terminal. Like Take over, it fits the lane's pane to its room, sending each new
 * size the room settles at, but the supervisor ignores those resizes while a writer holds the lane. When the pane is
 * at another size, because a writer holds the lane or another watcher's room changed later, it adopts the size the
 * lane's terminal reports without sending it back, so lines wrap as the pane draws them and no two views resize each
 * other in turn; its own room settling at a new size fits the pane to it again. The wheel and a finger scroll the
 * terminal's history, and while the agent draws on the alternate screen, which keeps no history here, they scroll the
 * agent's own history through the watch. `onReady` tells that the terminal is attached; `onEnd` that the watch ended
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
    view.observeRoom(element, () => view.fitToRoom());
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
      },
      end: (ending) => end(ending),
    });
    return () => view.dispose();
  }, [laneKey]);

  return <div ref={container} role="group" aria-label={label} className="size-full font-terminal text-xs" />;
}
