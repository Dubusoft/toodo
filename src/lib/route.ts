import { useEffect, useRef, useState } from "react";
import type { TaskId, WorkspaceId } from "@/lib/bindings";
import { entryState } from "@/lib/close-on-back";

/**
 * What the main area shows, kept in the address so a copied link, a reload, and the
 * browser's back and forward buttons all return to it:
 *
 * - `?view=review`: the review page.
 * - `?workspace=<id>`: a workspace's task list.
 * - neither: every workspace, on the timeline or, with `view=list`, in the list, or, with
 *   `view=plan`, as the work planned per quarter or year.
 *
 * `task=<id>` adds the task selected there, whose details are open.
 */
export type Route =
  | { page: "review" }
  | { page: "all"; view: AllView; task: TaskId | null }
  | { page: "workspace"; workspace: WorkspaceId; task: TaskId | null };

/** How the tasks of every workspace are shown. */
export type AllView = "timeline" | "list" | "plan";

function idParam(value: string | null): number | null {
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}

/** The route of an address's query string; anything it does not name falls back to the timeline. */
export function parseRoute(search: string): Route {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  if (view === "review") {
    return { page: "review" };
  }
  const task = idParam(params.get("task"));
  const workspace = idParam(params.get("workspace"));
  if (workspace !== null) {
    return { page: "workspace", workspace, task };
  }
  return { page: "all", view: view === "list" || view === "plan" ? view : "timeline", task };
}

/** The query string of `route`, empty for the timeline without a selected task. */
export function routeSearch(route: Route): string {
  const params = new URLSearchParams();
  if (route.page === "review") {
    params.set("view", "review");
  } else if (route.page === "workspace") {
    params.set("workspace", String(route.workspace));
  } else if (route.view !== "timeline") {
    params.set("view", route.view);
  }
  if (route.page !== "review" && route.task !== null) {
    params.set("task", String(route.task));
  }
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}

/** The history state of a route's entry: the address it was opened from. */
interface RouteState {
  routeFrom?: string;
}

/**
 * The route of the address, and the function that moves to another one as a new history entry.
 * Closing the task a route entry opened goes back to the entry it was opened from instead, so
 * closing details leaves no entry behind that back would open them again from.
 * `onEnter` is called with the route the page opened at and with each one back or forward
 * returns to, but not for routes passed to `navigate`.
 */
export function useRoute(onEnter: (route: Route) => void): [Route, (next: Route) => void] {
  const [route, setRoute] = useState(() => parseRoute(location.search));
  const enter = useRef(onEnter);
  enter.current = onEnter;
  // The address shown, which back past a window's history entry leaves as it is.
  const shown = useRef(location.search);
  useEffect(() => {
    enter.current(parseRoute(location.search));
    const onPopState = () => {
      if (location.search === shown.current) return;
      shown.current = location.search;
      const next = parseRoute(location.search);
      setRoute(next);
      enter.current(next);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const navigate = (next: Route) => {
    const search = routeSearch(next);
    // Compared with the address shown, not `route` or `location`: a second call for the same change
    // before the next render (a click beside the timeline's bars both clicks its pane and lets go
    // of the bar) finds the move made already, instead of going back once more and leaving the page.
    if (search !== shown.current) {
      const closingTask = next.page !== "review" && next.task === null && route.page !== "review" && route.task !== null;
      if (closingTask && (history.state as RouteState | null)?.routeFrom === search) {
        history.back();
      } else {
        const state: RouteState = { ...entryState(), routeFrom: location.search };
        history.pushState(state, "", `${location.pathname}${search}${location.hash}`);
      }
      shown.current = search;
    }
    setRoute(next);
  };
  return [route, navigate];
}
