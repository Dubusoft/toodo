/** Height of the axis header: a row of coarse ticks above a row of fine ticks. */
export const axisRowHeight = 18;
export const axisHeight = 2 * axisRowHeight;
export const rowsTop = axisHeight + 8;
export const rowHeight = 40;
export const barHeight = 30;

/** Rows of the timeline whose bars are drawn: from `first` up to, but not including, `last`. */
export interface RowBand {
  first: number;
  last: number;
}

/** Least number of rows in a chunk of the row band, so a short (or unmeasured) panel still draws enough. */
const rowChunkMin = 20;

/**
 * The rows whose bars the timeline hands React Flow, for a vertical translation `viewportY` of
 * the rows and a panel `panelHeight` tall. Every bar on screen re-renders on each horizontal pan
 * frame, for its label, so only the rows near the screen are drawn: the chunk the top visible row
 * falls in, one chunk above it, and two below, four chunks in all (the first four at the top).
 * A chunk is at least a screen of rows, so the band covers the screen wherever it is in the
 * chunk, and the band changes only when the view crosses a chunk boundary, not on every frame.
 * A translation or height that is not a number (React Flow's store holds NaN after an animated
 * pan where nothing is laid out, as in jsdom) counts as the top row and an unmeasured panel, so
 * the bars never all vanish.
 */
export function timelineRowBand(viewportY: number, panelHeight: number): RowBand {
  const chunk = Math.max(rowChunkMin, Number.isFinite(panelHeight) ? Math.ceil(panelHeight / rowHeight) : 0);
  const top = Number.isFinite(viewportY) ? -viewportY : 0;
  const firstVisibleRow = Math.max(0, Math.floor((top - rowsTop) / rowHeight));
  const first = Math.max(0, (Math.floor(firstVisibleRow / chunk) - 1) * chunk);
  return { first, last: first + 4 * chunk };
}

/**
 * Width of the floating task details sheet, and its distance from the window edges. In a narrow
 * window the sheet takes at most `sheetShare` of it, but never less than `sheetMinWidth`.
 */
export const sheetWidth = 480;
export const sheetMinWidth = 360;
export const sheetShare = 0.4;
export const sheetMargin = 16;

export function sheetWidthIn(windowWidth: number): number {
  return Math.min(sheetWidth, Math.max(sheetMinWidth, windowWidth * sheetShare), windowWidth - 2 * sheetMargin);
}

/** How long the view takes to pan, which is no time at all for a user who asks for less motion. */
export function panDuration(): number {
  return (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false) ? 0 : 200;
}
