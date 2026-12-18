import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseRoute, routeSearch, useRoute, type Route } from "@/lib/route";

describe("route", () => {
  it("writes each route to an address it reads back", () => {
    const routes: [Route, string][] = [
      [{ page: "all", view: "timeline", task: null }, ""],
      [{ page: "all", view: "timeline", task: 12 }, "?task=12"],
      [{ page: "all", view: "list", task: 3 }, "?view=list&task=3"],
      [{ page: "all", view: "plan", task: null }, "?view=plan"],
      [{ page: "workspace", workspace: 2, task: null }, "?workspace=2"],
      [{ page: "workspace", workspace: 2, task: 7 }, "?workspace=2&task=7"],
      [{ page: "review" }, "?view=review"],
      [{ page: "agents", lane: null, task: null }, "?view=agents"],
      [{ page: "agents", lane: null, task: 5 }, "?view=agents&task=5"],
      [{ page: "agents", lane: "ap-7-1", task: null }, "?view=agents&lane=ap-7-1"],
      [{ page: "agents", lane: "ap-7-1", task: 3 }, "?view=agents&lane=ap-7-1&task=3"],
    ];
    for (const [route, search] of routes) {
      expect(routeSearch(route)).toBe(search);
      expect(parseRoute(search)).toEqual(route);
    }
  });

  it("names the timeline explicitly when asked, as a phone does, and reads that back", () => {
    const timeline: Route = { page: "all", view: "timeline", task: null };
    expect(routeSearch(timeline, true)).toBe("?view=timeline");
    expect(routeSearch({ ...timeline, task: 4 }, true)).toBe("?view=timeline&task=4");
    expect(routeSearch({ page: "all", view: "list", task: null }, true)).toBe("?view=list");
    expect(parseRoute("?view=timeline")).toEqual(timeline);
    expect(parseRoute("?view=timeline&task=4")).toEqual({ ...timeline, task: 4 });
  });

  it("opens an old live screens link on the agents page, on the lane it names", () => {
    expect(parseRoute("?view=work&lane=ap-7-1")).toEqual({ page: "agents", lane: "ap-7-1", task: null });
    expect(parseRoute("?view=work")).toEqual({ page: "agents", lane: null, task: null });
    expect(parseRoute("?view=work&lane=&task=3")).toEqual({ page: "agents", lane: null, task: 3 });
    expect(routeSearch(parseRoute("?view=work&lane=ap-7-1"))).toBe("?view=agents&lane=ap-7-1");
  });

  it("falls back to the timeline for parameters it does not understand", () => {
    expect(parseRoute("?workspace=abc&task=-1&view=graph")).toEqual({ page: "all", view: "timeline", task: null });
  });
});

describe("useRoute", () => {
  it("moves as a new history entry, or in the current one's place when asked to replace it", () => {
    window.history.replaceState(null, "", "/?view=agents");
    const { result } = renderHook(() => useRoute(() => {}));
    const entries = window.history.length;

    act(() => result.current[1]({ page: "agents", lane: "ap-7-1", task: null }));
    expect(window.location.search).toBe("?view=agents&lane=ap-7-1");
    expect(window.history.length).toBe(entries + 1);

    act(() => result.current[1]({ page: "all", view: "timeline", task: null }, { replace: true }));
    expect(window.location.search).toBe("");
    expect(window.history.length).toBe(entries + 1);
    expect(result.current[0]).toEqual({ page: "all", view: "timeline", task: null });
  });
});
