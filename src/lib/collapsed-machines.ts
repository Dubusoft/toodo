/**
 * The machines folded in the navigation, kept per device in localStorage as a JSON array of
 * machine labels so the choice survives a reload. A machine is expanded unless its label is here.
 */
import { useSyncExternalStore } from "react";

const storageKey = "toodo-collapsed-machines";

/** The labels in `raw`, a stored JSON array; none when it is missing or unreadable. */
export function parseCollapsedMachines(raw: string | null): ReadonlySet<string> {
  if (raw === null) return new Set();
  try {
    const labels: unknown = JSON.parse(raw);
    return new Set(Array.isArray(labels) ? labels.filter((label): label is string => typeof label === "string") : []);
  } catch {
    return new Set();
  }
}

let cache: { raw: string | null; labels: ReadonlySet<string> } = { raw: null, labels: new Set() };
const listeners = new Set<() => void>();

/** The folded machine labels; the same set while they do not change. */
function collapsedMachines(): ReadonlySet<string> {
  const raw = localStorage.getItem(storageKey);
  if (raw !== cache.raw) cache = { raw, labels: parseCollapsedMachines(raw) };
  return cache.labels;
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function toggle(label: string) {
  const labels = new Set(collapsedMachines());
  if (!labels.delete(label)) labels.add(label);
  if (labels.size === 0) localStorage.removeItem(storageKey);
  else localStorage.setItem(storageKey, JSON.stringify([...labels]));
  listeners.forEach((listener) => listener());
}

/** Whether each machine is folded, and a function that folds or unfolds one; kept in sync across the page and its tabs. */
export function useCollapsedMachines(): { collapsed: ReadonlySet<string>; toggle: (label: string) => void } {
  const collapsed = useSyncExternalStore(subscribe, collapsedMachines);
  return { collapsed, toggle };
}
