import { useEffect, useEffectEvent, useRef } from "react";
import { LaneXterm, type TerminalEnding } from "@/components/lane-xterm";
import { openLaneTerminal } from "@/web/lane-terminal";

const encoder = new TextEncoder();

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
    const view = new LaneXterm(element, laneKey, { cursorBlink: true });
    const { terminal } = view;
    // An app that asked for mouse reports keeps a finger, and the wheel unless shift is held.
    view.scrollHistory();
    view.fitToRoom();
    terminal.onData((data) => view.session?.input(encoder.encode(data)));
    // Mouse reports that are not UTF-8: one byte per character.
    terminal.onBinary((data) => view.session?.input(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff)));
    terminal.onResize(({ cols, rows }) => {
      if (view.attached) view.session?.resize(cols, rows);
    });
    view.observeRoom(element, () => view.fitToRoom());
    void view.run(openLaneTerminal, {
      ready: (opened) => {
        terminal.options.disableStdin = false;
        // The room may have changed while the lease was opening.
        if (terminal.cols !== opened.cols || terminal.rows !== opened.rows) view.session?.resize(terminal.cols, terminal.rows);
        terminal.focus();
        ready();
      },
      end: (ending) => end(ending),
    });
    return () => view.dispose();
  }, [laneKey]);

  return <div ref={container} role="group" aria-label={label} className="size-full font-terminal text-xs" />;
}
