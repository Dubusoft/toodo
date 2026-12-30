import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, LEAD_DIET_EXCLUDED_TOOLS } from "../src/config.ts";
import { LEAD_SKILL, Supervisor } from "../src/supervise.ts";
import { leadPermissionArgs } from "../src/lead-process.ts";
import { leadLaunchLine } from "../src/supervise-lead-lifecycle.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { fixture } from "./supervise-fixture.ts";

test("SKILL.md fits in one Read: under the 50KB read limit, with no line an output clamp would cut", () => {
  const skill = readFileSync(LEAD_SKILL);
  expect(skill.byteLength).toBeLessThan(50 * 1024);
  const longLines = skill.toString("utf8").split("\n").flatMap((line, index) => line.length > 768 ? [index + 1] : []);
  expect(longLines).toEqual([]);
});

test("a cold start points the lead at the full SKILL.md and puts leadArgs on the lead command only", async () => {
  const f = fixture({ leadArgs: ["--approve"], leadDiet: false, defaultModel: "test/lead-default" });
  f.noAgent();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("card", "INBOUND card");
  await supervisor.flush();
  expect(LEAD_SKILL.endsWith("/skills/dori-mode/SKILL.md")).toBe(true);
  expect(existsSync(LEAD_SKILL)).toBe(true);
  expect(f.prompt()).toContain(LEAD_SKILL);
  expect(f.prompt()).toContain("Supervised mode: do not start inbound pollers or sweeps.");
  const command = f.command() ?? "";
  expect(command).toMatch(/omo '?--permission-preset'? '?full-access'? '?--session-id'? \S+ '?--session-dir'? \S+ '?--approve'? '?--exclude-tools'? '?ask_user_question'? '?--model'?/);
  expect(command).toContain("test/lead-default");
});

test.each([["Japanese", true], [undefined, false]] as const)("ownerLanguage=%s: the lead's startup prompt names the owner's language only when set", async (ownerLanguage, named) => {
  const f = fixture(ownerLanguage ? { ownerLanguage } : {});
  f.noAgent();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("card", "INBOUND card");
  await supervisor.flush();
  const prompt = f.prompt() ?? "";
  expect(prompt.includes("The owner's language is Japanese (config ownerLanguage): write every reply, report and question to the owner in Japanese")).toBe(named);
  expect(prompt.includes("The owner's language is")).toBe(named);
});

test("the lead runs under omo's full-access preset unless its own argv names a preset", () => {
  expect(leadPermissionArgs(["--approve", "--model", "m"])).toEqual(["--permission-preset", "full-access"]);
  expect(leadPermissionArgs(["--permission-preset", "ask"])).toEqual([]);
  expect(leadPermissionArgs(["--permission-preset=workspace"])).toEqual([]);
});

test.each([true, false])("leadDiet=%s: the lead launch carries the slim omo flags and env only when on, never the lane command", async (leadDiet) => {
  const f = fixture({ leadArgs: ["--approve"], leadDiet });
  f.noAgent();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("card", "INBOUND card");
  await supervisor.flush();
  const command = f.command() ?? "";
  const list = LEAD_DIET_EXCLUDED_TOOLS.join(",");
  expect(command.includes("SENPI_PROMPT_SURFACE=chat")).toBe(leadDiet);
  expect(command.includes("--no-skills")).toBe(leadDiet);
  expect(command.match(/--exclude-tools/g)).toHaveLength(1);
  expect(command.includes(list)).toBe(leadDiet);
  expect(command).toMatch(/--exclude-tools['"]?\s+\S*ask_user_question/);
  if (leadDiet) expect(command).toMatch(/DORI_SUPERVISED=1 DO_NOT_TRACK=1 '?SENPI_PROMPT_SURFACE=chat'? .*'?--approve'? '?--no-skills'? '?--exclude-tools'? \S+ '?--model'?/);
  const lane = defaultConfig().agentCommand.join(" ");
  expect(lane).not.toContain("--no-skills");
  expect(lane).not.toContain("--exclude-tools");
  expect(lane).not.toContain("SENPI_PROMPT_SURFACE");
});

const WITH_THINKING = ["omo", "--model", "{model}", "--thinking", "medium", "{prompt}"];

/** The lead's agent argv after `--session-dir <dir>` and the always-on `--exclude-tools`, up to the `@prompt` file. */
const leadAgent = async (extra: Record<string, unknown>) => {
  const f = fixture({ defaultModel: "test/lane-default", leadDiet: false, ...extra });
  f.noAgent();
  f.cold();
  const supervisor = new Supervisor(f.deps);
  supervisor.enqueue("card", "INBOUND card");
  await supervisor.flush();
  return /--session-dir \S+ (?:--exclude-tools ask_user_question )?(.*) @\S+$/.exec(f.command() ?? "")?.[1];
};

test.each([
  ["no lead fields keep agentCommand with defaultModel", {}, "--model test/lane-default --thinking medium"],
  ["leadModel sets only the lead's model", { leadModel: "test/lead" }, "--model test/lead --thinking medium"],
  ["leadThinking replaces only the lead's --thinking value", { leadThinking: "high" }, "--model test/lane-default --thinking high"],
  ["both lead fields apply together", { leadModel: "test/lead", leadThinking: "high" }, "--model test/lead --thinking high"],
  ["blank lead fields count as unset", { leadModel: " ", leadThinking: "" }, "--model test/lane-default --thinking medium"],
])("lead command: %s", async (_, extra, expected) => {
  expect(await leadAgent({ agentCommand: WITH_THINKING, ...extra })).toBe(expected);
});

test("lead command: leadThinking goes right after the --model pair when agentCommand has no --thinking", async () => {
  expect(await leadAgent({ agentCommand: ["omo", "--model", "{model}", "--yolo", "{prompt}"], leadThinking: "high" }))
    .toBe("--model test/lane-default --thinking high --yolo");
  // Without leadThinking nothing is inserted.
  expect(await leadAgent({ agentCommand: ["omo", "--model", "{model}", "--yolo", "{prompt}"] })).toBe("--model test/lane-default --yolo");
});

test("the lead launch line keeps cwd, variables and argument boundaries: cd && env in a POSIX shell, an encoded PowerShell script on Windows", () => {
  const argv = ["omo", "--session-id", "s-1", "--exclude-tools", "a,b", "@C:\\Users\\qa\\prompt one.md"];
  expect(leadLaunchLine("linux", "/home/ana/lead dir", ["DORI_SUPERVISED=1"], argv.slice(0, 3)))
    .toBe("cd '/home/ana/lead dir' && env DORI_SUPERVISED=1 omo --session-id s-1");
  const line = leadLaunchLine("win32", "C:\\Users\\qa\\lead", ["DORI_SUPERVISED=1", "SENPI_PROMPT_SURFACE=chat"], argv);
  const [command, encoded] = line.split(" -EncodedCommand ");
  expect(command).toBe("powershell -NoLogo");
  expect(Buffer.from(encoded ?? "", "base64").toString("utf16le")).toBe([
    "$env:DORI_SUPERVISED='1'", "$env:SENPI_PROMPT_SURFACE='chat'", "$env:PSExecutionPolicyPreference='Bypass'",
    "Set-Location -LiteralPath 'C:\\Users\\qa\\lead'",
    "& 'omo' '--session-id' 's-1' '--exclude-tools' 'a,b' '@C:\\Users\\qa\\prompt one.md'", "exit $LASTEXITCODE",
  ].join("; "));
});

test("omo names a session directory after the cwd with each separator and drive colon a dash, on POSIX and Windows alike", () => {
  expect(sessionDirFor("/s", "/home/ana/lead")).toBe(join("/s", "--home-ana-lead--"));
  expect(sessionDirFor("/s", "C:\\Users\\qa\\.toodo\\lead")).toBe(join("/s", "--C--Users-qa-.toodo-lead--"));
});
