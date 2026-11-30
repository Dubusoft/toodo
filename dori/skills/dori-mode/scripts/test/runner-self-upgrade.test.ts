import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { bundleVersion } from "../src/runner/install.ts";
import { stageBundlePart } from "../src/runner/self-upgrade.ts";
import { LINK_UPGRADE_PART_BYTES, upgradeOverLink } from "../src/runner/upgrade.ts";

let bin = "";
beforeEach(() => {
  bin = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dori-self-upgrade-"));
  writeFileSync(join(bin, "dori.js"), "old bundle\n");
});
afterEach(() => { rmSync(bin, { recursive: true, force: true }); });

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

test("a bundle sent over the link in parts replaces the runner's dori.js only with its last part", async () => {
  const bundle = `// runner \u00e9\n${"x".repeat(2 * LINK_UPGRADE_PART_BYTES + 17)}\n`;
  const seen: boolean[] = [];
  const step = await upgradeOverLink(bundle, async (part) => {
    const reply = stageBundlePart(bin, part);
    seen.push(reply.installed);
    if (!reply.installed) expect(readFileSync(join(bin, "dori.js"), "utf8")).toBe("old bundle\n");
    return reply;
  });
  expect(seen).toEqual([false, false, true]);
  expect(step).toEqual({ ok: true, version: bundleVersion(bundle) });
  expect(readFileSync(join(bin, "dori.js"), "utf8")).toBe(bundle);
  expect(readdirSync(bin)).toEqual(["dori.js"]);
});

test("a part that does not continue the staged bytes is refused and the old bundle stays", () => {
  const bundle = "abcdef";
  const part = (offset: number, data: string) => ({ sha256: sha(bundle), offset, total: 6, data: Buffer.from(data).toString("base64") });
  stageBundlePart(bin, part(0, "abc"));
  expect(() => stageBundlePart(bin, part(4, "ef"))).toThrow("runner.upgrade part at 4 but 3 bytes are staged; send the bundle again from 0");
  expect(readFileSync(join(bin, "dori.js"), "utf8")).toBe("old bundle\n");
});

test("a bundle whose bytes do not hash to the announced sha256 is dropped and never installed", () => {
  const data = Buffer.from("tampered").toString("base64");
  expect(() => stageBundlePart(bin, { sha256: sha("original"), offset: 0, total: 8, data })).toThrow(/^runner\.upgrade got 8 bytes hashing to/);
  expect(readFileSync(join(bin, "dori.js"), "utf8")).toBe("old bundle\n");
  expect(existsSync(join(bin, `dori.js.${sha("original")}.part`))).toBe(false);
});

test("a new upload from offset 0 drops a bundle an earlier interrupted upload staged", () => {
  stageBundlePart(bin, { sha256: sha("first!"), offset: 0, total: 6, data: Buffer.from("fir").toString("base64") });
  stageBundlePart(bin, { sha256: sha("second"), offset: 0, total: 6, data: Buffer.from("sec").toString("base64") });
  expect(readdirSync(bin).sort()).toEqual(["dori.js", `dori.js.${sha("second")}.part`]);
});

test("an upload the runner refuses fails the step with the runner's detail", async () => {
  await expect(upgradeOverLink("bundle", async () => { throw new Error("LANE_OP_FAILED runner.upgrade RUNNER_CMD_REJECTED unknown-type"); }))
    .rejects.toThrow("unknown-type");
  expect(await upgradeOverLink("bundle", async () => ({ received: 6, installed: false })))
    .toEqual({ ok: false, detail: "the runner took all 6 bytes over its link but did not install the bundle" });
});
