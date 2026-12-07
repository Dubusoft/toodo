// A watch-only observer of a lane whose runner the supervisor's hc cannot reach (no hc machine mapping): it polls
// the runner's styled screen read and repaints the whole screen when it changed, within the credit it was granted.
import { LANE_TERMINAL_MAX_SIZE, LANE_TERMINAL_MIN_SIZE } from "../../../../../src/lib/api.ts";
import type { LaneOps, PaneRef } from "./lane-ops.ts";
import { SCREEN_MAX_LINES } from "./runner/queries.ts";
import { HC_INITIAL_CREDIT, type HcObserver } from "./runtime/hc-terminal.ts";

type Size = { readonly cols: number; readonly rows: number };

export const RUNNER_SCREEN_POLL_MS = 1000;

const clampSize = (value: number): number => Math.min(Math.max(value, LANE_TERMINAL_MIN_SIZE), LANE_TERMINAL_MAX_SIZE);

/** Resolves once the first screen was read; rejects when it could not be. */
export const watchRunnerScreen = async (ops: Pick<LaneOps, "styledScreen">, ref: PaneRef, request: Size,
    pollMs = RUNNER_SCREEN_POLL_MS): Promise<HcObserver> => {
  const lines = Math.min(Math.max(1, request.rows), SCREEN_MAX_LINES);
  const encoder = new TextEncoder();
  const dataHandlers: ((bytes: Uint8Array) => void)[] = [];
  const resizeHandlers: ((size: Size) => void)[] = [];
  const closeHandlers: (() => void)[] = [];
  let size: Size | undefined;
  let latest = "";
  let emitted: string | undefined;
  let sent = 0;
  let credit = HC_INITIAL_CREDIT;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const paint = (): void => {
    if (stopped || !dataHandlers.length || latest === emitted) return;
    const bytes = encoder.encode(latest);
    // Never send past the credit: the latest screen goes out once the browser has caught up.
    if (sent + bytes.length > credit) return;
    sent += bytes.length;
    emitted = latest;
    for (const fn of dataHandlers) fn(bytes);
  };
  const show = (screen: { readonly text: string; readonly styled?: string }): void => {
    const plain = screen.text.split("\n");
    const rows = (screen.styled ?? screen.text).split("\n");
    const widest = Math.max(0, ...plain.map((row) => Bun.stringWidth(row)));
    const next = { cols: clampSize(Math.max(request.cols, widest)), rows: clampSize(lines) };
    if (!size || size.cols !== next.cols || size.rows !== next.rows) {
      const changed = size !== undefined;
      size = next;
      if (changed) for (const fn of resizeHandlers) fn(next);
    }
    latest = `\x1b[H\x1b[2J${rows.map((row) => `${row}\x1b[0m`).join("\r\n")}`;
    paint();
  };
  const close = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const fn of closeHandlers) fn();
  };
  const poll = (): void => {
    timer = setTimeout(() => {
      void ops.styledScreen(ref, lines).then((screen) => {
        if (stopped) return;
        show(screen);
        poll();
      }, close);
    }, pollMs);
  };

  show(await ops.styledScreen(ref, lines));
  poll();
  return {
    get size() { return size; },
    onResize: (fn) => { resizeHandlers.push(fn); },
    onData: (fn) => {
      dataHandlers.push(fn);
      paint();
    },
    onClose: (fn) => {
      if (stopped) fn();
      else closeHandlers.push(fn);
    },
    credit: (delta) => {
      credit += delta;
      paint();
    },
    detach: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};
