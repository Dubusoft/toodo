import { useEffect, useRef } from "react";

/**
 * Back (the Android back button or gesture, the iOS swipe, the browser's back button) closes the
 * topmost open window first, as in other mobile apps: a dialog, sheet, drawer, or the chat. Only
 * with none open does it go back a page, or leave the app.
 *
 * Each open window adds a history entry at the same address, its marker, one level deeper than
 * the entry it opened on; going back past a marker closes the windows above the level returned
 * to. A window closed another way (its close button, a click beside it) takes its marker back off
 * the history when it is the current entry. A marker left below a newer entry is dead and is
 * skipped when back reaches it, as is one from an earlier page load, so no back press lands on a
 * window that is no longer there.
 */

interface LayerState {
  /** How many windows are open over the page at this entry. */
  layerDepth?: number;
  /** The window this entry is the marker of. */
  layer?: string;
}

interface Layer {
  depth: number;
  close: () => void;
}

const layers = new Map<string, Layer>();
// Markers of an earlier page load are never open again.
const pageLoad = Math.random().toString(36).slice(2);
let nextLayer = 1;
let listening = false;
// A back this module asked for, whose popstate has not arrived yet.
let goingBack = false;
let settleQueued = false;

function stateOf(state: unknown): LayerState {
  return typeof state === "object" && state !== null ? (state as LayerState) : {};
}

function depthOf(state: unknown): number {
  const depth = stateOf(state).layerDepth;
  return typeof depth === "number" ? depth : 0;
}

function back() {
  goingBack = true;
  history.back();
}

/** Leaves a dead marker that is the current entry. */
function settle() {
  settleQueued = false;
  const marker = stateOf(history.state).layer;
  if (!goingBack && marker !== undefined && !layers.has(marker)) back();
}

function onPopState(event: PopStateEvent) {
  goingBack = false;
  const depth = depthOf(event.state);
  const above = [...layers].filter(([, layer]) => layer.depth > depth).sort(([, a], [, b]) => b.depth - a.depth);
  for (const [key, layer] of above) {
    layers.delete(key);
    layer.close();
  }
  settle();
}

function openLayer(close: () => void): () => void {
  if (!listening) {
    window.addEventListener("popstate", onPopState);
    listening = true;
  }
  const key = `${pageLoad}:${nextLayer++}`;
  const depth = depthOf(history.state) + 1;
  layers.set(key, { depth, close });
  history.pushState({ layerDepth: depth, layer: key } satisfies LayerState, "");
  return () => {
    // Back closed it already.
    if (!layers.delete(key)) return;
    // After the windows opened in the same change: one that opens as another closes (Settings
    // from the drawer) stacks over the dead marker instead of racing a back that would close it.
    if (settleQueued) return;
    settleQueued = true;
    queueMicrotask(() => queueMicrotask(settle));
  };
}

/**
 * The state of a new history entry that is no window's marker, such as another route: the
 * windows open below it stay open when back returns past it.
 */
export function entryState(): LayerState {
  return { layerDepth: depthOf(history.state) };
}

/**
 * Closes the window with `close` on back while `open`. Hooks called in one component stack in
 * the order they are called, so the window's own comes before the steps inside it.
 */
export function useCloseOnBack(open: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    // Deferred so the effects that Strict Mode runs twice add one entry, not two.
    let release: (() => void) | null = null;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) release = openLayer(() => latest.current());
    });
    return () => {
      cancelled = true;
      release?.();
    };
  }, [open]);
}
