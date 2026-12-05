import { describe, expect, it } from "vitest";
import { parseRoute, routeSearch, type Route } from "@/lib/route";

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
      [{ page: "agents", task: null }, "?view=agents"],
      [{ page: "agents", task: 5 }, "?view=agents&task=5"],
      [{ page: "work", lane: null }, "?view=work"],
      [{ page: "work", lane: "ap-7-1" }, "?view=work&lane=ap-7-1"],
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

  it("opens no task on the work page, and no lane for an empty one", () => {
    expect(parseRoute("?view=work&lane=&task=3")).toEqual({ page: "work", lane: null });
  });

  it("falls back to the timeline for parameters it does not understand", () => {
    expect(parseRoute("?workspace=abc&task=-1&view=graph")).toEqual({ page: "all", view: "timeline", task: null });
  });
});
