import { describe, expect, test } from "bun:test";

import { appUpdateCheck, channelOf, checkUpdate, compareVersions, fromReleases } from "./updates.ts";

describe("update check", () => {
  test("prereleases follow dev and releases latest", () => {
    expect(channelOf("1.3.2-dev.9")).toBe("dev");
    expect(channelOf("1.3.1")).toBe("latest");
  });

  test("versions compare by semver precedence", () => {
    expect(compareVersions("1.3.2-dev.1", "1.3.2-dev.8")).toBe(-1);
    expect(compareVersions("1.3.2-dev.11", "1.3.2-dev.9")).toBe(1);
    expect(compareVersions("1.3.2", "1.3.2-dev.11")).toBe(1);
    expect(compareVersions("1.3.1", "1.3.2-dev.1")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.3.1+b", "1.3.1")).toBe(0);
    expect(compareVersions("next", "1.3.1")).toBeNull();
  });

  /** A GitHub release object as the REST API lists it, with only the fields the check reads. */
  const release = (tag: string, fields: { draft?: boolean; prerelease?: boolean } = {}) => ({
    tag_name: tag, draft: false, prerelease: tag.includes("-"), assets: [{ name: "install.sh", state: "uploaded" }], ...fields,
  });
  /** Newest first, as GitHub lists them: a dev prerelease still a draft, the desktop updater feed, dev prereleases,
   * and two stable releases. */
  const listed = [
    release("v1.4.1-dev.3", { draft: true }),
    release("updater-dev", { prerelease: true }),
    release("v1.4.1-dev.2"),
    release("v1.3.3-dev.70"),
    release("v1.4.0"),
    release("v1.3.2"),
  ];

  test("the latest channel takes the newest stable release", () => {
    const check = fromReleases("1.3.2", listed);
    expect(check).toEqual({ current: "1.3.2", channel: "latest", latest: "1.4.0", newer: true, error: null });
    expect(fromReleases("1.4.0", listed).newer).toBe(false);
    expect(fromReleases("1.5.0", listed).newer).toBe(false);
  });

  test("the dev channel takes the highest version, a newer stable release included", () => {
    const dev = fromReleases("1.3.3-dev.9", listed);
    expect([dev.channel, dev.latest, dev.newer, dev.error]).toEqual(["dev", "1.4.1-dev.2", true, null]);
    const stable = fromReleases("1.3.3-dev.9", [release("v1.3.3-dev.70"), release("v1.4.0")]);
    expect([stable.latest, stable.newer]).toEqual(["1.4.0", true]);
  });

  test("drafts, the updater feed, and tags that are no version are ignored", () => {
    const check = fromReleases("1.3.3-dev.9", [
      release("v1.9.0-dev.1", { draft: true }),
      release("v1.9.0", { draft: true }),
      release("updater-dev", { prerelease: true }),
      release("nightly"),
      release("1.9.0"),
      { tag_name: "v1.9.1" },
    ]);
    expect(check.latest).toBeNull();
    expect(check.newer).toBe(false);
    expect(check.error).toBe("GitHub has no complete dev release of Toodo; see the releases at https://github.com/Dubusoft/toodo/releases");
    // A release that GitHub flags as a prerelease stays off the latest channel whatever its tag.
    expect(fromReleases("1.3.2", [release("v1.4.0", { prerelease: true })]).latest).toBeNull();
  });

  test("GitHub's releases decide, sent with its headers, and an HTTP error or a closed host is an error", async () => {
    const seen: { path: string; accept: string | null; agent: string | null; auth: string | null }[] = [];
    const api = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const url = new URL(request.url);
        const path = url.pathname + url.search;
        seen.push({ path, accept: request.headers.get("accept"), agent: request.headers.get("user-agent"), auth: request.headers.get("authorization") });
        if (path === "/repo/releases/latest") return Response.json(release("v1.12.0"));
        if (path === "/repo/releases?per_page=100") return Response.json([release("updater-dev", { prerelease: true }), release("v1.12.1-dev.3"), release("v1.12.0")]);
        return new Response("missing", { status: 404 });
      },
    });
    const url = `http://127.0.0.1:${api.port}`;
    const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      expect(await checkUpdate("1.11.0", `${url}/repo/`)).toEqual({
        current: "1.11.0", channel: "latest", latest: "1.12.0", newer: true, error: null,
      });
      expect(seen.at(-1)).toEqual({ path: "/repo/releases/latest", accept: "application/vnd.github+json", agent: "toodo", auth: null });
      process.env.GITHUB_TOKEN = "t0ken";
      expect(await checkUpdate("1.12.1-dev.1", `${url}/repo`)).toEqual({
        current: "1.12.1-dev.1", channel: "dev", latest: "1.12.1-dev.3", newer: true, error: null,
      });
      expect(seen.at(-1)).toEqual({ path: "/repo/releases?per_page=100", accept: "application/vnd.github+json", agent: "toodo", auth: "Bearer t0ken" });
      process.env.TOODO_RELEASES_API = `${url}/repo`;
      expect((await appUpdateCheck("1.11.0")).newer).toBe(true);
      const checkout = await appUpdateCheck("1.12.1-dev+2dc7be1");
      expect([checkout.channel, checkout.latest, checkout.newer]).toEqual(["dev", null, false]);
      expect(checkout.error).toContain("source checkout");
      // No stable release: GitHub answers 404 for the latest one.
      expect((await checkUpdate("1.11.0", `${url}/empty`)).error).toBe(
        "GitHub has no complete latest release of Toodo; see the releases at https://github.com/Dubusoft/toodo/releases",
      );
      expect((await checkUpdate("1.12.1-dev.1", `${url}/nested`)).error).toBe(
        `cannot reach GitHub releases ${url}/nested: GET ${url}/nested/releases?per_page=100 answered 404 Not Found; check the server's network`,
      );
    } finally {
      delete process.env.TOODO_RELEASES_API;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await api.stop(true);
    }
    const closed = await checkUpdate("1.11.0", url);
    expect(closed.latest).toBeNull();
    expect(closed.error).toBe(
      `cannot reach GitHub releases ${url}: error sending request for url (${url}/releases/latest); check the server's network`,
    );
  });
});
