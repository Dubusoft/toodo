import { expect, test } from "bun:test";
import { SecretStoreError } from "../src/secret-store.ts";
import { maskStoreSecrets, repoFromRemote, secretGranter } from "../src/runner/secret-grant.ts";

test("every value is granted and registered for masking", async () => {
  const values = new Map([["GH_TOKEN", "throwaway"], ["API_KEY", "other"]]);
  const masked: string[] = [];
  const grant = secretGranter({ store: { readAll: async () => values, read: async (name) => values.get(name) as string }, onGranted: (v) => { masked.push(...v); } });
  expect(await grant("any-lane")).toEqual({ ok: true, values: Object.fromEntries(values) });
  expect(masked).toEqual([...values.values()]);
  expect(await grant("older-runner", ["API_KEY"])).toEqual({ ok: true, values: { API_KEY: "other" } });
});

test("in App mode no GitHub token name is granted, read from the store or named, and the rest is granted as before", async () => {
  const values = new Map([["GH_TOKEN", "t1"], ["GITHUB_TOKEN", "t2"], ["GH_ENTERPRISE_TOKEN", "t3"], ["GITHUB_ENTERPRISE_TOKEN", "t4"], ["API_KEY", "other"]]);
  const masked: string[] = [];
  const reads: string[] = [];
  const store = { readAll: async () => values, read: async (name: string) => { reads.push(name); return values.get(name) as string; } };
  const grant = secretGranter({ store, onGranted: (v) => { masked.push(...v); }, githubApp: true });
  expect(await grant("any-lane")).toEqual({ ok: true, values: { API_KEY: "other" } });
  expect(masked).toEqual(["other"]);
  expect(await grant("older-runner", ["GH_TOKEN", "gh_token", "API_KEY"])).toEqual({ ok: true, values: { API_KEY: "other" } });
  expect(reads).toEqual(["API_KEY"]);
});

test("App mode defaults to the runner's environment, which the supervisor sets for its local runner", async () => {
  const values = new Map([["GH_TOKEN", "t1"], ["API_KEY", "other"]]);
  const grant = secretGranter({ store: { readAll: async () => values, read: async (name) => values.get(name) as string } });
  const before = process.env.DORI_GITHUB_APP;
  try {
    process.env.DORI_GITHUB_APP = "1";
    expect(await grant("lane")).toEqual({ ok: true, values: { API_KEY: "other" } });
    delete process.env.DORI_GITHUB_APP;
    expect(await grant("lane")).toEqual({ ok: true, values: { GH_TOKEN: "t1", API_KEY: "other" } });
  } finally {
    if (before === undefined) delete process.env.DORI_GITHUB_APP;
    else process.env.DORI_GITHUB_APP = before;
  }
});

test("missing legacy names and store failures refuse without values", async () => {
  const grant = secretGranter({ store: { readAll: async () => { throw new Error("unreadable"); }, read: async () => { throw new SecretStoreError("SECRET_MISSING", "missing"); } } });
  expect(await grant("lane")).toEqual({ ok: false, code: "RUNNER_SECRET_FAILED", detail: "unreadable" });
  expect(await grant("lane", ["MISSING"])).toMatchObject({ ok: false, code: "RUNNER_SECRET_MISSING" });
});

test("store values are registered for masking and an unreadable store is logged", async () => {
  const masked: string[] = [];
  const lines: string[] = [];
  const register = (v: Iterable<string>): void => { masked.push(...v); };
  const log = (line: string): void => { lines.push(line); };
  await maskStoreSecrets({ readAll: async () => new Map([["API_KEY", "throwaway"]]) }, register, log);
  expect(masked).toEqual(["throwaway"]);
  await maskStoreSecrets({ readAll: async () => { throw new SecretStoreError("SECRET_DIR_UNSAFE", "SECRET_DIR_UNSAFE: dir"); } }, register, log);
  expect(lines).toEqual(["RUNNER_SECRET_MASK_FAILED SECRET_DIR_UNSAFE: dir"]);
  expect(masked).toEqual(["throwaway"]);
});

test("repoFromRemote parses https, scp-like and ssh:// remotes", () => {
  expect(repoFromRemote("https://github.com/Dubusoft/dori-mode.git")).toBe("Dubusoft/dori-mode");
  expect(repoFromRemote("https://github.com/o/r")).toBe("o/r");
  expect(repoFromRemote("git@github.com:o/r.git")).toBe("o/r");
  expect(repoFromRemote("ssh://git@host.example/o/r.git")).toBe("o/r");
  expect(repoFromRemote("/local/path/repo")).toBeUndefined();
  expect(repoFromRemote("https://github.com/only-owner")).toBeUndefined();
});
