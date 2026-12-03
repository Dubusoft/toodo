import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  DORI_SECRET_MASK_SHORT,
  type DoriSecretEdit,
  type DoriSecretsPage,
  type DoriSecretStore,
  type DoriSecretsView,
} from "../../../src/lib/dori-secrets.ts";
import { PASSWORD_ATTEMPTS_PER_PEER } from "./devices.ts";
import { NEEDS_ENCRYPTION, NEEDS_PASSWORD, WRONG_PASSWORD } from "./dori-secrets.ts";
import { signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { hashPassword, WEB_PASSWORD_FILE, writePasswordHash } from "./password.ts";

const PASSWORD = "correct horse battery";
/** A fake value no answer may ever hold. */
const CANARY = "CANARY_ce1f0d9a7b3e";
const STORE_DIR = "/home/a/.dori/secrets";

/** A store in memory with Dori's refusals, keeping the values it is given so the test can tell they arrived. */
function memoryStore(): { store: DoriSecretStore; values: Map<string, string> } {
  const values = new Map<string, string>([["GH_TOKEN", CANARY]]);
  const view = async (): Promise<DoriSecretsView> => ({
    dir: STORE_DIR,
    error: null,
    entries: [...values.keys()].sort().map((name) => ({ name, updatedAt: 1, masked: DORI_SECRET_MASK_SHORT, repos: [], lanes: [] })),
  });
  const store: DoriSecretStore = {
    view,
    add: async ({ name, value }: DoriSecretEdit) => {
      if (values.has(name)) return { status: 409, message: "SECRET_EXISTS: a secret with this name exists" };
      values.set(name, value);
      return view();
    },
    replace: async ({ name, value }: DoriSecretEdit) => {
      if (!values.has(name)) return { status: 404, message: "SECRET_MISSING: no secret has this name" };
      values.set(name, value);
      return view();
    },
    remove: async (name: string) => {
      if (!values.delete(name)) return { status: 404, message: "SECRET_MISSING: no secret has this name" };
      return view();
    },
  };
  return { store, values };
}

let servers: TestServer[] = [];

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

async function start(options: { password?: boolean; store?: boolean } = {}) {
  const memory = memoryStore();
  const server = await startTestServer(options.store === false ? {} : { doriSecrets: memory.store });
  servers.push(server);
  if (options.password !== false) writePasswordHash(join(server.dir, WEB_PASSWORD_FILE), await hashPassword(PASSWORD));
  return { server, values: memory.values };
}

type Via = "local" | "https" | "relayed" | "plain" | "lan";
const VIA: Record<Exclude<Via, "relayed">, Record<string, string>> = {
  local: {},
  https: { "x-forwarded-for": "203.0.113.40", "x-forwarded-proto": "https" },
  plain: { "x-forwarded-for": "203.0.113.30", "x-forwarded-proto": "http" },
  lan: { "x-forwarded-for": "192.168.1.20", "x-forwarded-proto": "http" },
};

async function call(server: TestServer, via: Via, method: string, path: string, body?: unknown, token = WEB): Promise<Response> {
  const init = {
    method,
    headers: { authorization: `Bearer ${token}`, ...(via === "relayed" ? {} : VIA[via]) },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  };
  const response = await fetch(`${via === "relayed" ? server.remoteUrl : server.url}${path}`, init);
  expect(await response.clone().text()).not.toContain(CANARY);
  for (const [name, value] of response.headers) expect(`${name}: ${value}`).not.toContain(CANARY);
  // A read-only device's change is refused by the gate before the route, which alone sets the header.
  if (token === WEB) expect(response.headers.get("cache-control")).toBe("no-store");
  return response;
}

const names = async (response: Response) => ((await response.json()) as DoriSecretsView).entries.map((e) => e.name);

describe("dori secrets", () => {
  test("is behind the web gate and missing without a store", async () => {
    const { server } = await start();
    expect((await server.fetch("GET", "/api/dori/secrets")).status).toBe(401);
    expect((await server.fetch("POST", "/api/dori/secrets", { body: JSON.stringify({ name: "A", value: CANARY }) })).status).toBe(401);
    const without = (await start({ store: false })).server;
    expect((await without.fetch("GET", "/api/dori/secrets", { token: WEB })).status).toBe(404);
    expect((await without.fetch("DELETE", "/api/dori/secrets/GH_TOKEN", { token: WEB })).status).toBe(404);
  });

  test("a local connection adds, replaces and deletes without a password, and gets the store's refusals", async () => {
    const { server, values } = await start({ password: false });
    const added = await call(server, "local", "POST", "/api/dori/secrets", { name: "NPM_TOKEN", value: "npm-value" });
    expect(added.status).toBe(201);
    expect(await names(added)).toEqual(["GH_TOKEN", "NPM_TOKEN"]);
    const replaced = await call(server, "local", "PUT", "/api/dori/secrets/GH_TOKEN", { value: "new-value", password: "ignored" });
    expect(replaced.status).toBe(200);
    expect(values.get("GH_TOKEN")).toBe("new-value");
    expect((await call(server, "local", "DELETE", "/api/dori/secrets/NPM_TOKEN")).status).toBe(200);
    expect([...values.keys()]).toEqual(["GH_TOKEN"]);

    const exists = await call(server, "local", "POST", "/api/dori/secrets", { name: "GH_TOKEN", value: CANARY });
    expect(exists.status).toBe(409);
    expect(await exists.text()).toStartWith("SECRET_EXISTS");
    expect((await call(server, "local", "PUT", "/api/dori/secrets/MISSING", { value: "x" })).status).toBe(404);
    expect((await call(server, "local", "DELETE", "/api/dori/secrets/MISSING")).status).toBe(404);
  });

  test("bad bodies, names and empty values are 400 and never repeat the value", async () => {
    const { server, values } = await start();
    for (const body of [`{"name": "NEW_ONE", "value": "${CANARY}"`, `["${CANARY}"]`, { name: "lower", value: CANARY }, { name: "NEW_ONE", value: "" }, { name: "NEW_ONE", value: 1 }]) {
      expect((await call(server, "local", "POST", "/api/dori/secrets", body)).status).toBe(400);
    }
    expect((await call(server, "local", "PUT", "/api/dori/secrets/bad-name", { value: CANARY })).status).toBe(400);
    expect((await call(server, "local", "POST", "/api/dori/secrets", `{"name":"BIG","value":"${"x".repeat(70_000)}"}`)).status).toBe(413);
    expect([...values.keys()]).toEqual(["GH_TOKEN"]);
  });

  for (const via of ["https", "relayed"] as const) {
    test(`a remote change over ${via} needs the right password, and wrong ones lock the address out`, async () => {
      const { server, values } = await start();
      const replace = (body: unknown) => call(server, via, "PUT", "/api/dori/secrets/GH_TOKEN", body);
      const none = await replace({ value: "v1" });
      expect(none.status).toBe(403);
      expect(await none.text()).toBe(WRONG_PASSWORD);
      const wrong = await call(server, via, "POST", "/api/dori/secrets", `{"name": "NEW_ONE", "value": "${CANARY}", "password": "nope"`);
      expect(wrong.status).toBe(403);
      expect(await wrong.text()).toBe(WRONG_PASSWORD);
      const right = await replace({ value: "v2", password: PASSWORD });
      expect(right.status).toBe(200);
      expect(values.get("GH_TOKEN")).toBe("v2");
      // Two wrong tries so far; a right password is not counted.
      for (let i = 2; i < PASSWORD_ATTEMPTS_PER_PEER; i += 1) expect((await replace({ value: CANARY, password: "nope" })).status).toBe(403);
      const locked = await replace({ value: CANARY, password: PASSWORD });
      expect(locked.status).toBe(429);
      expect(locked.headers.get("retry-after")).not.toBeNull();
      expect(values.get("GH_TOKEN")).toBe("v2");
    });
  }

  test("a remote change over plain HTTP from the internet, or without a web password, is refused", async () => {
    const { server, values } = await start();
    const plain = await call(server, "plain", "DELETE", "/api/dori/secrets/GH_TOKEN", { password: PASSWORD });
    expect(plain.status).toBe(403);
    expect(await plain.text()).toBe(NEEDS_ENCRYPTION);
    const unset = (await start({ password: false })).server;
    const refused = await call(unset, "https", "POST", "/api/dori/secrets", { name: "NEW_ONE", value: CANARY, password: PASSWORD });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe(NEEDS_PASSWORD);
    expect([...values.keys()]).toEqual(["GH_TOKEN"]);
  });

  test("a read-only device sees the list but cannot change it, local or remote", async () => {
    const { server, values } = await start();
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    const page = await call(server, "local", "GET", "/api/dori/secrets", undefined, reader);
    expect(page.status).toBe(200);
    expect(((await page.json()) as DoriSecretsPage).reauth).toBe("refused");
    for (const via of ["local", "https"] as const) {
      expect((await call(server, via, "PUT", "/api/dori/secrets/GH_TOKEN", { value: CANARY, password: PASSWORD }, reader)).status).toBe(403);
    }
    expect(values.get("GH_TOKEN")).toBe(CANARY);
  });

  test("the page tells each connection what a change needs", async () => {
    const { server } = await start();
    const reauth = async (target: TestServer, via: Via) => {
      const { reauth, reauthReason, dir } = (await (await call(target, via, "GET", "/api/dori/secrets")).json()) as DoriSecretsPage;
      expect(dir).toBe(STORE_DIR);
      return { reauth, reauthReason };
    };
    expect(await reauth(server, "local")).toEqual({ reauth: "none", reauthReason: null });
    expect(await reauth(server, "https")).toEqual({ reauth: "password", reauthReason: null });
    expect(await reauth(server, "relayed")).toEqual({ reauth: "password", reauthReason: null });
    expect(await reauth(server, "lan")).toEqual({ reauth: "password", reauthReason: null });
    expect(await reauth(server, "plain")).toEqual({ reauth: "refused", reauthReason: NEEDS_ENCRYPTION });
    const unset = (await start({ password: false })).server;
    expect(await reauth(unset, "local")).toEqual({ reauth: "none", reauthReason: null });
    expect(await reauth(unset, "https")).toEqual({ reauth: "refused", reauthReason: NEEDS_PASSWORD });
  });
});
