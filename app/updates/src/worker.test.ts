import { describe, expect, test } from "bun:test";
import worker, { type Env } from "./worker.ts";

const MANIFEST = {
  version: "2.0.3+efda64db0c1a",
  nativeVersion: "1.0.1",
  file: "bundle-efda64db0c1a.zip",
  checksum: "checksum-value",
  sessionKey: "iv:session",
};

/** An ASSETS binding over an in-memory map of path to body. */
function assets(files: Record<string, string>): Env {
  return {
    ASSETS: {
      async fetch(request) {
        const { pathname } = new URL(typeof request === "string" ? request : request.url);
        const body = files[pathname];
        return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
      },
    },
  };
}

const published = assets({ "/mobile-updates/production/manifest.json": JSON.stringify(MANIFEST) });

function post(body: unknown, env: Env = published): Promise<Response> {
  const request = new Request("https://app.toodo.dev/mobile-updates/check", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return worker.fetch(request, env);
}

const device = { app_id: "com.dubusoft.toodo", version_build: "1.0.1", version_name: "builtin" };

async function expectNoUpdate(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as { kind: string; error: string };
  expect(body.kind).toBe("up_to_date");
  expect(body.error).toBe("no_new_version_available");
}

describe("mobile update check", () => {
  test("offers the bundle when the native version matches and the bundle differs", async () => {
    const response = await post(device);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      version: MANIFEST.version,
      url: "https://app.toodo.dev/mobile-updates/production/bundle-efda64db0c1a.zip",
      checksum: MANIFEST.checksum,
      session_key: MANIFEST.sessionKey,
    });
  });

  test("offers nothing when the device already runs the bundle", async () => {
    await expectNoUpdate(await post({ ...device, version_name: MANIFEST.version }));
  });

  test("offers nothing to another native version", async () => {
    await expectNoUpdate(await post({ ...device, version_build: "1.0.0" }));
  });

  test("offers nothing to another app", async () => {
    await expectNoUpdate(await post({ ...device, app_id: "com.example.other" }));
  });

  test("offers nothing on an invalid channel", async () => {
    await expectNoUpdate(await post({ ...device, defaultChannel: "../Production" }));
  });

  test("offers nothing on a channel without a manifest", async () => {
    await expectNoUpdate(await post({ ...device, defaultChannel: "dev" }));
  });

  test("offers nothing when the production manifest is missing", async () => {
    await expectNoUpdate(await post(device, assets({})));
  });

  test("reads the channel the app names", async () => {
    const env = assets({ "/mobile-updates/beta/manifest.json": JSON.stringify(MANIFEST) });
    const response = await post({ ...device, defaultChannel: "beta" }, env);
    const body = (await response.json()) as { url: string };
    expect(body.url).toBe("https://app.toodo.dev/mobile-updates/beta/bundle-efda64db0c1a.zip");
  });

  test("keeps store apps and the dev test app on their own channel's bundle", async () => {
    const dev = {
      ...MANIFEST,
      version: "2.0.4+0123456789ab",
      nativeVersion: "1.0.1-dev",
      file: "bundle-0123456789ab.zip",
    };
    const env = assets({
      "/mobile-updates/production/manifest.json": JSON.stringify(MANIFEST),
      "/mobile-updates/dev/manifest.json": JSON.stringify(dev),
    });

    const store = (await (await post({ ...device, defaultChannel: "production" }, env)).json()) as { version: string };
    expect(store.version).toBe(MANIFEST.version);
    // A store build's version name has no -dev suffix, so even naming the dev channel matches nothing.
    await expectNoUpdate(await post({ ...device, defaultChannel: "dev" }, env));

    const testApp = { ...device, version_build: "1.0.1-dev", defaultChannel: "dev" };
    const offered = (await (await post(testApp, env)).json()) as { version: string; url: string };
    expect(offered.version).toBe(dev.version);
    expect(offered.url).toBe("https://app.toodo.dev/mobile-updates/dev/bundle-0123456789ab.zip");
  });

  test("rejects other methods", async () => {
    const response = await worker.fetch(new Request("https://app.toodo.dev/mobile-updates/check"), published);
    expect(response.status).toBe(405);
  });

  test("rejects a body that is not JSON", async () => {
    expect((await post("not json")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
  });

  test("hands other paths to the assets", async () => {
    const response = await worker.fetch(
      new Request("https://app.toodo.dev/mobile-updates/production/manifest.json"),
      published,
    );
    expect(await response.json()).toEqual(MANIFEST);
  });
});
