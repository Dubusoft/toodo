import { useEffect, useRef, useState } from "react";
import type { TaskId, WorkspaceId } from "@/lib/bindings";
import { entryState } from "@/lib/close-on-back";

/**
 * What the main area shows, kept in the address so a copied link, a reload, and the
 * browser's back and forward buttons all return to it:
 *
 * - `?view=review`: the review page.
 * - `?view=agents`: the Agents page, who is working on what, the phone's first screen.
 * - `?view=work`: the Agents page's live screens, the live terminal of each working lane, in tabs, beside its
 *   task; `lane=<key>` names the lane shown, else the first working one shows. Both need Dori: the app moves
 *   a server without it from them to the timeline.
 * - `?workspace=<id>`: a workspace's task list.
 * - neither: every workspace, on the timeline or, with `view=list`, in the list, or, with
 *   `view=plan`, as the work planned per quarter or year. The timeline is the default, and
 *   `view=timeline` names it explicitly, as a phone writes it, where an empty address opens
 *   the agents page instead.
 *
 * `task=<id>` adds the task selected there, whose details are open; the review and work pages select none.
 */
export type Route =
  | { page: "review" }
  | { page: "agents"; task: TaskId | null }
  | { page: "work"; lane: string | null }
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
  if (view === "work") {
    return { page: "work", lane: params.get("lane") || null };
  }
  const task = idParam(params.get("task"));
  if (view === "agents") {
    return { page: "agents", task };
  }
  const workspace = idParam(params.get("workspace"));
  if (workspace !== null) {
    return { page: "workspace", workspace, task };
  }
  return { page: "all", view: view === "list" || view === "plan" ? view : "timeline", task };
}

/**
 * The query string of `route`. The timeline without a selected task is the empty one, unless
 * `explicitTimeline` asks for `view=timeline`, as on a phone, whose empty address is the agents page.
 */
export function routeSearch(route: Route, explicitTimeline = false): string {
  const params = new URLSearchParams();
  if (route.page === "review" || route.page === "agents" || route.page === "work") {
    params.set("view", route.page);
  } else if (route.page === "workspace") {
    params.set("workspace", String(route.workspace));
  } else if (route.view !== "timeline" || explicitTimeline) {
    params.set("view", route.view);
  }
  if (route.page === "work" && route.lane !== null) {
    params.set("lane", route.lane);
  }
  if ("task" in route && route.task !== null) {
    params.set("task", String(route.task));
  }
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
}

/** The history state of a route's entry: the address it was opened from. */
interface RouteState {
  routeFrom?: string;
}

/** How `navigate` moves: `replace` takes the current history entry's place instead of adding one. */
export interface NavigateOptions {
  replace?: boolean;
}

/**
 * The route of the address, and the function that moves to another one as a new history entry,
 * or in the current entry's place with `replace`, so back never returns to the route left.
 * Closing the task a route entry opened goes back to the entry it was opened from instead, so
 * closing details leaves no entry behind that back would open them again from.
 * `onEnter` is called with the route the page opened at and with each one back or forward
 * returns to, but not for routes passed to `navigate`.
 *
 * On a `phone` the page opened at an empty address lands on the agents page, which takes that
 * entry's place, so back from it leaves the app; and the timeline is written as `view=timeline`,
 * so back to it and a reload keep it rather than landing on the agents page again.
 */
export function useRoute(
  onEnter: (route: Route) => void,
  { phone = false }: { phone?: boolean } = {},
): [Route, (next: Route, options?: NavigateOptions) => void] {
  const [route, setRoute] = useState(() => {
    if (phone && location.search === "") {
      history.replaceState(history.state, "", `${location.pathname}${routeSearch({ page: "agents", task: null })}${location.hash}`);
    }
    return parseRoute(location.search);
  });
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
  const navigate = (requested: Route, { replace = false }: NavigateOptions = {}) => {
    const closingTask = "task" in requested && requested.task === null && "task" in route && route.task !== null;
    const routeFrom = (history.state as RouteState | null)?.routeFrom;
    // On a phone, closing a task of every workspace that the app was opened at (a notification's
    // `?task=`) goes to the agents page in that entry's place, so back from there still leaves the app.
    const coldClose = phone && closingTask && requested.page === "all" && routeFrom === undefined;
    const next: Route = coldClose ? { page: "agents", task: null } : requested;
    const search = routeSearch(next, phone);
    // Compared with the address shown, not `route` or `location`: a second call for the same change
    // before the next render (a click beside the timeline's bars both clicks its pane and lets go
    // of the bar) finds the move made already, instead of going back once more and leaving the page.
    if (search !== shown.current) {
      if (coldClose || replace) {
        history.replaceState(history.state, "", `${location.pathname}${search}${location.hash}`);
      } else if (closingTask && routeFrom === search) {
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
