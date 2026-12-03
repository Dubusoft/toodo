import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkServer, compareVersions, featuresOf, MIN_SERVER_VERSION } from "@/platform/server-compat";
import { setToken } from "@/web/session";

describe("compareVersions", () => {
  it("orders by major, minor, then patch numerically", () => {
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("2.0.1", "2.0.0")).toBeGreaterThan(0);
    expect(compareVersions("2.10.0", "2.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.99.99", "2.0.0")).toBeLessThan(0);
  });

  it("puts a prerelease below its release and above the previous release", () => {
    expect(compareVersions("2.0.1-dev.389", "2.0.1")).toBeLessThan(0);
    expect(compareVersions("2.0.1-dev.389", "2.0.0")).toBeGreaterThan(0);
    expect(compareVersions("2.0.1-dev.389", "2.0.1-dev.40")).toBeGreaterThan(0);
    expect(compareVersions("2.0.1-dev", "2.0.1-dev.1")).toBeLessThan(0);
  });

  it("ignores build metadata and a leading v", () => {
    expect(compareVersions("2.0.1-dev+2dc7be1", "2.0.1-dev+ffffff")).toBe(0);
    expect(compareVersions("v2.0.0", "2.0.0")).toBe(0);
  });

  it("sorts a string that is not a version below every version", () => {
    expect(compareVersions("garbage", "0.0.1")).toBeLessThan(0);
  });
});

describe("featuresOf", () => {
  it("has the features whose first version the server reached", () => {
    expect(featuresOf("2.0.0")).toEqual(new Set(["devices", "push", "relay"]));
    expect(featuresOf("1.9.0").size).toBe(0);
  });
});

function answer(body: string, status = 200) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
}

describe("checkServer", () => {
  beforeEach(() => setToken("secret"));
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("is compatible with a server at or above the minimum, and reads its features", async () => {
    answer(JSON.stringify({ name: "toodo", version: "2.0.1-dev.389" }));

    const check = await checkServer();

    expect(check.status).toBe("compatible");
    expect(check.version).toBe("2.0.1-dev.389");
    expect(check.features).toEqual(new Set(["devices", "push", "relay"]));
    const [url] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as unknown as [string];
    expect(url).toBe("/api/rpc/app_info");
  });

  it("is too old below the minimum and keeps the version", async () => {
    answer(JSON.stringify({ name: "toodo", version: "1.9.3" }));

    expect(await checkServer()).toEqual({ status: "too-old", version: "1.9.3", features: new Set() });
    expect(compareVersions("1.9.3", MIN_SERVER_VERSION)).toBeLessThan(0);
  });

  it("is unreachable when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));

    expect(await checkServer()).toEqual({ status: "unreachable", version: null, features: new Set() });
  });

  it("is not toodo when the answer is another service's", async () => {
    answer("<html>hello</html>");
    expect((await checkServer()).status).toBe("not-toodo");

    answer(JSON.stringify({ name: "other", version: "9.0.0" }));
    expect((await checkServer()).status).toBe("not-toodo");

    answer(JSON.stringify({ name: "toodo", version: "latest" }));
    expect((await checkServer()).status).toBe("not-toodo");
  });
});
