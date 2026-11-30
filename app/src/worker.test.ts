import { expect, test } from "bun:test";
import worker, { type Env, handleOf } from "./worker.ts";

const HOST = "abcdefghijklmnopqrstuvwxya";
const APP = '<!doctype html><html><head><title>Toodo</title></head><body></body></html>';

function env(site: (url: string) => Response): Env & { readonly lookups: string[] } {
  const lookups: string[] = [];
  return {
    lookups,
    REMOTE_SUFFIX: "toodo.dev",
    ASSETS: { fetch: async (input: RequestInfo | URL) => new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith(".js")
      ? new Response("console.log(1)", { headers: { "Content-Type": "text/javascript" } })
      : new Response(APP, { headers: { "Content-Type": "text/html", "Cache-Control": "public, max-age=0" } }) } as Env["ASSETS"],
    SITE: { fetch: async (input: RequestInfo | URL) => { const url = String(input); lookups.push(url); return site(url); } } as Env["SITE"],
  };
}

const get = (url: string, bindings: Env) => worker.fetch(new Request(url), bindings);
const found = () => Response.json({ hostId: HOST });

test("a handle's hostname names in each page the host it opens, looked up on toodo.dev", async () => {
  const bindings = env(found);
  const page = await get("https://ada-k3x9.toodo.dev/tasks/12", bindings);
  expect(page.status).toBe(200);
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  expect(await page.text()).toContain(`<head><title>Toodo</title><meta name="toodo-relay-host" content="${HOST}"></head>`);
  expect(bindings.lookups).toEqual(["https://toodo.dev/api/v1/handles/ada-k3x9/host"]);
});

test("app.toodo.dev and the app's files are served as they are, with no lookup", async () => {
  const bindings = env(found);
  expect(await (await get("https://app.toodo.dev/", bindings)).text()).toBe(APP);
  expect(await (await get("https://ada-k3x9.toodo.dev/assets/index.js", bindings)).text()).toBe("console.log(1)");
  expect(bindings.lookups).toEqual([]);
});

test("a handle whose hostname is off answers 404, and a failed lookup leaves the page as it is", async () => {
  const off = await get("https://ada-k3x9.toodo.dev/", env(() => Response.json({ error: "not_found" }, { status: 404 })));
  expect(off.status).toBe(404);
  expect(await off.text()).toContain("No Toodo answers at ada-k3x9.toodo.dev");
  const down = await get("https://ada-k3x9.toodo.dev/", env(() => new Response(null, { status: 500 })));
  expect(down.status).toBe(200);
  expect(await down.text()).toBe(APP);
  const odd = await get("https://ada-k3x9.toodo.dev/", env(() => Response.json({ hostId: '"><script>' })));
  expect(await odd.text()).toBe(APP);
});

test("only a single label under the suffix is a handle", () => {
  expect(handleOf("ada-k3x9.toodo.dev", "toodo.dev")).toBe("ada-k3x9");
  for (const hostname of ["app.toodo.dev", "toodo.dev", "a.b.toodo.dev", "ada.example.com", "eviltoodo.dev"]) {
    expect(handleOf(hostname, "toodo.dev")).toBeNull();
  }
});
