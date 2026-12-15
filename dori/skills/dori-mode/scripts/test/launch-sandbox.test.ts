import { expect, test } from "bun:test";

import { defaultConfig } from "../src/config.ts";
import { sandboxChoice } from "../src/launch-sandbox.ts";
import { taskInput } from "./fakes.ts";

const config = { ...defaultConfig("/home/ana"), laneSandbox: { command: ["lane-sandbox"] } };
const input = taskInput({ key: "k1", title: "t", done: "closed acme/app#3" });

test("a local lane on a Windows host runs without a sandbox and says why, with no wrapper looked up", () => {
  const looked: string[] = [];
  const which = (cmd: string) => { looked.push(cmd); return null; };
  expect(sandboxChoice(config, input, which, undefined, undefined, "win32")).toEqual({
    on: false, skipped: "this host runs Windows, which has no lane sandbox; this lane runs WITHOUT a sandbox",
  });
  expect(looked).toEqual([]);
});

test("a local lane on Linux or macOS still needs its wrapper", () => {
  expect(sandboxChoice(config, input, () => "/usr/local/bin/lane-sandbox", undefined, undefined, "linux")).toEqual({ on: true });
  expect(() => sandboxChoice(config, input, () => null, undefined, undefined, "darwin")).toThrow(/^SANDBOX_MISSING k1: lane-sandbox is not on PATH/);
});
