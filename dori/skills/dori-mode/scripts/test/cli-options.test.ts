import { expect, test } from "bun:test";
import { parseArgs } from "node:util";

import { COMMANDS, commandOptions } from "../src/commands/index.ts";

// Parses the way cli.ts does, and returns the values as unknown so a test can pin the exact shape.
function parse(command: string, args: string[]): Record<string, unknown> {
  const found = COMMANDS[command];
  if (!found) throw new Error(`no command ${command}`);
  return parseArgs({ args, allowPositionals: true, strict: false, options: commandOptions(found) }).values;
}

test("close reads --reason as a list", () => {
  expect(parse("close", ["k", "--cancelled", "--reason", "x"]).reason).toEqual(["x"]);
});

test("object-done reads --reason as a list", () => {
  expect(parse("object-done", ["k", "--reason", "x"]).reason).toEqual(["x"]);
});

test("launch reads --title as a string whatever another command declares", () => {
  expect(parse("launch", ["--title", "T"]).title).toBe("T");
});
