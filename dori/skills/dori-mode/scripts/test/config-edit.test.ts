import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { doriConfigStore } from "../src/config-edit.ts";
import { type CommandResult, MODEL_CACHE_MS } from "../src/omo-models.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const SECRET_ARGV = ["/opt/deploy-7f3e/run.sh", "--target=prod-db-91"];

const LIST = `provider  model  context  max-out  thinking  images
anthropic  claude-opus  200K  64K  yes  yes
anthropic  claude-haiku  200K  64K  yes  yes
anthropic  claude-opus  200K  64K  yes  yes
limited  model-a  128K  8K  no  no
groq  llama  128K  8K  no  no
`;
const AUTH: Record<string, string> = {
  anthropic: '{"status":"ready","provider":"anthropic","accounts":[]}',
  limited: '{"status":"not_ready","provider":"limited","reason":"rate_limited","accounts":[{"name":"default","blocked":true}]}',
  groq: '{"status":"not_ready","provider":"groq","reason":"credentials_not_configured","accounts":[]}',
};

/** A fake omo: `--list-models` prints `list`, `auth check` the AUTH answer (exit 1 unless ready, as omo does). */
const fakeOmo = (list: CommandResult = { code: 0, stdout: LIST, stderr: "" }) => {
  const calls: string[][] = [];
  const run = async (argv: readonly string[]): Promise<CommandResult> => {
    calls.push([...argv]);
    if (argv[1] === "--list-models") return list;
    const answer = AUTH[argv[4]!];
    return answer ? { code: answer.includes('"ready"') ? 0 : 1, stdout: `${answer}\n`, stderr: "" } : { code: 2, stdout: "", stderr: "unknown provider\n" };
  };
  return { run, calls };
};

const fixture = (file: Record<string, unknown> | string | null = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "config-edit-test-"));
  dirs.push(dir);
  const path = join(dir, "config.json");
  const base = {
    schemaVersion: 10, stateDir: join(dir, "state"), leadCwd: dir, defaultModel: "a/b", ownerLanguage: "Korean",
    secretCommands: { deploy: { argv: SECRET_ARGV, secrets: ["DEPLOY_TOKEN_7F3E"] } }, agentCommand: ["omo", "{prompt}"],
  };
  if (file !== null) writeFileSync(path, typeof file === "string" ? file : `${JSON.stringify({ ...base, ...file }, null, 2)}\n`, { mode: 0o600 });
  return { dir, path, store: doriConfigStore(path), text: () => readFileSync(path, "utf8"), backups: () => readdirSync(dir).filter((f) => f.endsWith(".bak")) };
};

const entry = (f: ReturnType<typeof fixture>, key: string) => f.store.view().entries.find((e) => e.key === key);

test("the view lists every key with its value as text, host command keys read-only and secret operations by name alone", () => {
  const f = fixture({ ignorePanes: ["1", "2"], autopilot: { tickSec: 60 } });
  const view = f.store.view();
  expect(view).toMatchObject({ path: f.path, present: true, error: null });
  expect(entry(f, "ownerLanguage")).toMatchObject({ value: "Korean", access: "edit", kind: "string", restart: false });
  expect(entry(f, "ignorePanes")?.value).toBe("1,2");
  expect(entry(f, "autopilot")?.value).toBe('{"tickSec":60}');
  expect(entry(f, "stateDir")).toMatchObject({ access: "readOnly", restart: true });
  expect(entry(f, "agentCommand")).toMatchObject({ access: "readOnly", value: "omo,{prompt}" });
  expect(entry(f, "secretCommands")).toMatchObject({ access: "masked", value: "deploy" });
  const body = JSON.stringify(view);
  for (const hidden of [...SECRET_ARGV, "DEPLOY_TOKEN_7F3E"]) expect(body).not.toContain(hidden);
});

test("a fixed key is left out of the view while the file has no value for it", () => {
  const keys = (f: ReturnType<typeof fixture>) => f.store.view().entries.map((e) => e.key);
  const unset = fixture({ stateDir: undefined, leadCwd: "" });
  for (const key of ["stateDir", "leadCwd", "worktreeRoot"]) expect(keys(unset)).not.toContain(key);
  expect(keys(unset)).toContain("defaultModel");
  const set = fixture({ worktreeRoot: "/srv/worktrees" });
  expect(keys(set)).toEqual(expect.arrayContaining(["stateDir", "leadCwd", "worktreeRoot"]));
  expect(entry(set, "worktreeRoot")?.value).toBe("/srv/worktrees");
});

test("models lists the config's omo's models of the providers it holds credentials or an account for", async () => {
  const f = fixture({ agentCommand: ["/opt/omo/bin/omo", "{prompt}"] });
  const omo = fakeOmo();
  const store = doriConfigStore(f.path, { run: omo.run });
  expect(await store.models()).toEqual({ models: ["anthropic/claude-haiku", "anthropic/claude-opus", "limited/model-a"], error: null });
  expect(omo.calls[0]).toEqual(["/opt/omo/bin/omo", "--list-models"]);
  expect(omo.calls.slice(1).map((c) => c[4]).sort()).toEqual(["anthropic", "groq", "limited"]);
  expect(omo.calls[1]).toEqual(["/opt/omo/bin/omo", "auth", "check", "--provider", expect.any(String), "--no-refresh", "--json"]);
});

test("models reports why it is empty or partial instead of throwing", async () => {
  const f = fixture();
  const missing = fakeOmo({ code: null, stdout: "", stderr: "", error: "Executable not found in $PATH: \"omo\"" });
  expect(await doriConfigStore(f.path, { run: missing.run }).models()).toEqual({ models: [], error: 'omo --list-models failed: Executable not found in $PATH: "omo"' });
  const garbled = fakeOmo({ code: 0, stdout: "no table here\n", stderr: "" });
  expect(await doriConfigStore(f.path, { run: garbled.run }).models()).toEqual({ models: [], error: "omo --list-models printed no model table" });
  const partial = fakeOmo({ code: 0, stdout: `${LIST}mystery  m1  1K  1K  no  no\n`, stderr: "" });
  const result = await doriConfigStore(f.path, { run: partial.run }).models();
  expect(result.models).toContain("anthropic/claude-opus");
  expect(result.error).toBe("omo auth check failed for mystery (unknown provider)");
});

test("models shares one listing for ten minutes, and retries at once after an error", async () => {
  const f = fixture();
  let clock = 0;
  const omo = fakeOmo();
  const store = doriConfigStore(f.path, { run: omo.run, now: () => clock });
  const [first, second] = await Promise.all([store.models(), store.models()]);
  expect(second).toBe(first);
  clock = MODEL_CACHE_MS - 1;
  expect(await store.models()).toBe(first);
  expect(omo.calls.filter((c) => c[1] === "--list-models")).toHaveLength(1);
  clock = MODEL_CACHE_MS;
  expect(await store.models()).not.toBe(first);
  expect(omo.calls.filter((c) => c[1] === "--list-models")).toHaveLength(2);

  const failing = fakeOmo({ code: 1, stdout: "", stderr: "boom\n" });
  const retried = doriConfigStore(f.path, { run: failing.run, now: () => 0 });
  expect((await retried.models()).error).toBe("omo --list-models failed: boom");
  await retried.models();
  expect(failing.calls).toHaveLength(2);
});

test("a value shaped like a credential is masked whatever key holds it", () => {
  const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const f = fixture({ leadThinking: token });
  expect(entry(f, "leadThinking")?.access).toBe("masked");
  expect(JSON.stringify(f.store.view())).not.toContain(token);
});

test("a valid save writes the file with a 0600 backup of the one it replaced, and an empty value unsets the key", async () => {
  const f = fixture();
  const before = f.text();
  const saved = await f.store.save({ key: "ownerLanguage", value: "Japanese" });
  expect(saved).toMatchObject({ restart: false });
  expect(JSON.parse(f.text())).toMatchObject({ ownerLanguage: "Japanese", schemaVersion: 10, secretCommands: { deploy: { argv: SECRET_ARGV } } });
  expect(statSync(f.path).mode & 0o777).toBe(0o600);
  const [backup] = f.backups();
  expect(readFileSync(join(f.dir, backup!), "utf8")).toBe(before);
  expect(statSync(join(f.dir, backup!)).mode & 0o777).toBe(0o600);
  await f.store.save({ key: "ignorePanes", value: "10, 20" });
  expect(JSON.parse(f.text()).ignorePanes).toEqual(["10", "20"]);
  await f.store.save({ key: "ownerLanguage", value: " " });
  expect("ownerLanguage" in JSON.parse(f.text())).toBe(false);
});

test("an invalid save is refused with the reason and leaves the file and its backups alone", async () => {
  const f = fixture();
  const before = f.text();
  const refusals: [string, string, number, string][] = [
    ["autopilot", "{not json", 400, "autopilot must be JSON"],
    ["autoReport", "final", 400, "autoReport is not a dori config key"],
    ["displayTimeZone", "Mars/Olympus", 400, "displayTimeZone must be an IANA time zone"],
    ["agentCommand", "sh,-c,id", 403, "changed only on the host"],
    ["secretCommands", "{}", 403, "changed only on the host"],
    ["nope", "1", 400, "nope is not a dori config key"],
  ];
  for (const [key, value, status, message] of refusals) {
    const result = await f.store.save({ key, value });
    expect(result).toMatchObject({ status });
    expect("message" in result ? result.message : "").toContain(message);
  }
  expect(f.text()).toBe(before);
  expect(f.backups()).toEqual([]);
});

test("without a readable file nothing is saved", async () => {
  const missing = fixture(null);
  expect(missing.store.view()).toMatchObject({ present: false, error: null });
  expect(await missing.store.save({ key: "ownerLanguage", value: "English" })).toMatchObject({ status: 409 });
  const broken = fixture("{");
  expect(broken.store.view().error).toContain("is not valid JSON");
  expect(await broken.store.save({ key: "ownerLanguage", value: "English" })).toMatchObject({ status: 409 });
  expect(broken.text()).toBe("{");
});
