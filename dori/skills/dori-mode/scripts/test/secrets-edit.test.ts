import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DORI_SECRET_MASK_SHORT, type DoriSecretRefusal, type DoriSecretsView } from "../../../../../src/lib/dori-secrets.ts";
import type { SecretCommand } from "../src/config.ts";
import { SecretStore } from "../src/secret-store.ts";
import { doriSecretStore, maskSecret } from "../src/secrets-edit.ts";

const CANARY = "dori-test-canary-value-7f3a";
const CANARY_2 = "dori-test-canary-replaced-9c1e";

const rule = (secrets: string[], repos: string[], lanes: string[]): SecretCommand => ({ argv: ["true"], secrets, repos, lanes, timeoutSec: 300 });
const noRules = async () => ({ secretCommands: {} });

let home: string;
let dir: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "secrets-edit-")); dir = join(home, "secrets"); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const isView = (r: DoriSecretsView | DoriSecretRefusal): r is DoriSecretsView => "entries" in r;

describe("maskSecret", () => {
  test("hides every character below the minimum and shows two at each end from it", () => {
    expect(maskSecret("abcdefghijk")).toBe(DORI_SECRET_MASK_SHORT);
    expect(maskSecret("abcdefghwxyz")).toBe("ab…yz");
  });
});

test("view lists names with update time, mask and the union of the rules that use each", async () => {
  const store = new SecretStore({ dir });
  await store.add("GH_TOKEN", CANARY);
  await store.add("NPM_TOKEN", "short");
  await store.add("OTHER", CANARY_2);
  const secrets = doriSecretStore({
    store,
    config: async () => ({ secretCommands: {
      deploy: rule(["GH_TOKEN"], ["o/b", "o/a"], []),
      publish: rule(["GH_TOKEN", "NPM_TOKEN"], ["o/a"], ["release-*"]),
    } }),
  });
  const view = await secrets.view();
  expect(view.dir).toBe(dir);
  expect(view.error).toBeNull();
  expect(view.entries).toEqual([
    { name: "GH_TOKEN", updatedAt: expect.any(Number), masked: `${CANARY.slice(0, 2)}…${CANARY.slice(-2)}`, repos: ["o/a", "o/b"], lanes: ["release-*"] },
    { name: "NPM_TOKEN", updatedAt: expect.any(Number), masked: DORI_SECRET_MASK_SHORT, repos: ["o/a"], lanes: ["release-*"] },
    { name: "OTHER", updatedAt: expect.any(Number), masked: `${CANARY_2.slice(0, 2)}…${CANARY_2.slice(-2)}`, repos: [], lanes: [] },
  ]);
});

test("changes answer a fresh view, and each store refusal its status and code", async () => {
  const secrets = doriSecretStore({ store: new SecretStore({ dir }), config: noRules });
  const added = await secrets.add({ name: "API_KEY", value: CANARY });
  expect(isView(added) && added.entries.map((e) => e.name)).toEqual(["API_KEY"]);
  const replaced = await secrets.replace({ name: "API_KEY", value: CANARY_2 });
  expect(isView(replaced) && replaced.entries[0]?.masked).toBe(maskSecret(CANARY_2));
  const refusals = [
    await secrets.add({ name: "lower", value: CANARY }),
    await secrets.add({ name: "EMPTY", value: "" }),
    await secrets.add({ name: "API_KEY", value: CANARY }),
    await secrets.replace({ name: "MISSING", value: CANARY }),
    await secrets.remove("MISSING"),
  ];
  expect(refusals.map((r) => (isView(r) ? "view" : `${r.status} ${r.message.split(":")[0]}`))).toEqual([
    "400 SECRET_NAME_INVALID", "400 SECRET_VALUE_EMPTY", "409 SECRET_EXISTS", "404 SECRET_MISSING", "404 SECRET_MISSING",
  ]);
  const removed = await secrets.remove("API_KEY");
  expect(isView(removed) && removed.entries).toEqual([]);
});

test("an unsafe store directory is a view error code with no entries", async () => {
  const store = new SecretStore({ dir });
  await store.add("API_KEY", CANARY);
  chmodSync(dir, 0o755);
  expect(await doriSecretStore({ store, config: noRules }).view()).toEqual({ dir, error: "SECRET_DIR_UNSAFE", entries: [] });
});

test("no value reaches a view or a refusal, even from store errors that quote one", async () => {
  const real = new SecretStore({ dir });
  await real.add("API_KEY", CANARY);
  // A legacy decrypt's error text is what systemd-creds printed, so it may hold the value.
  writeFileSync(join(dir, "LEGACY.cred"), "x", { mode: 0o600 });
  const leaky = new SecretStore({ dir, run: async () => ({ code: 1, out: "", err: CANARY }) });
  const failing = {
    dir, list: () => real.list(), read: (name: string) => leaky.read(name),
    add: async () => { throw new Error(`disk full writing ${CANARY}`); },
    update: async () => { throw new Error(`disk full writing ${CANARY_2}`); },
    delete: () => { throw new Error(`cannot remove ${CANARY}`); },
  };
  const secrets = doriSecretStore({ store: failing, config: noRules });
  const results = [
    await secrets.view(),
    await secrets.add({ name: "NEW_KEY", value: CANARY }),
    await secrets.replace({ name: "API_KEY", value: CANARY_2 }),
    await secrets.remove("API_KEY"),
    await doriSecretStore({ store: real, config: noRules }).add({ name: "API_KEY", value: CANARY_2 }),
  ];
  const view = results[0] as DoriSecretsView;
  expect(view.entries.find((e) => e.name === "LEGACY")?.masked).toBe("");
  expect(results.slice(1, 4)).toEqual(Array(3).fill({ status: 500, message: "SECRET_STORE_FAILED: the secret store could not be changed" }));
  for (const result of results) {
    const json = JSON.stringify(result);
    expect(json).not.toContain(CANARY);
    expect(json).not.toContain(CANARY_2);
  }
});
