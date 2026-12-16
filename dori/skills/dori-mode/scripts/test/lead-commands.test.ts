import { afterEach, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { leadHostCommands, scanLeadCommands } from "../src/lead-commands.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { supervisorSweeps } from "../src/supervise-sweeps.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const START = Date.parse("2026-12-16T06:00:00.000Z");

const call = (id: string, at: number, name: "bash" | "eval", source: string): string => JSON.stringify({
  type: "message", timestamp: new Date(at).toISOString(),
  message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: name === "bash" ? { command: source } : { language: "js", code: source } }] },
});

/** A session file in `dir` holding `lines`, written after START. */
const session = (dir: string, lines: readonly string[]): void => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "2026-12-16T05-00-00-000Z_lead.jsonl");
  writeFileSync(file, `${lines.join("\n")}\n`);
  utimesSync(file, new Date(START + 600_000), new Date(START + 600_000));
};

test.each([
  ["ssh host ls", ["ssh"]], ["scp a host:b", ["scp"]], ["rm -rf build", ["rm"]], ["kill 123", ["kill"]],
  ["pkill -f vite", ["pkill"]], ["killall node", ["killall"]], ["cd a && chmod +x b", ["chmod"]], ["chown me file", ["chown"]],
  ["systemctl --user restart toodo", ["systemctl"]], ["launchctl kickstart gui/501/x", ["launchctl"]],
  ["npm install -g foo", ["npm -g"]], ["npm i -g foo", ["npm -g"]], ["npm install --global foo", ["npm -g"]],
  ["git merge origin/dev", ["git merge"]], ["gh pr merge 12 --squash", ["gh pr merge"]], ["sudo rm -rf /x", ["rm"]],
  ["launchctl kickstart -k gui/501/com.dori.runner", ["launchctl"]], ["systemctl --user daemon-reload", ["systemctl"]], ["systemctl frobnicate x", ["systemctl"]],
  ["env FOO=1 BAR=2 ssh host", ["ssh"]], ["ls x || rm x; echo $(kill 1)", ["rm", "kill"]],
])("bash %j runs %j", (source, commands) => {
  expect(leadHostCommands(source)).toEqual(commands);
});

test.each([
  ["const r = await Bun.$`ssh host ls`.text();", ["ssh"]],
  ["await Bun.spawn([\"pkill\", \"-f\", \"x\"]).exited;", ["pkill"]],
  ["await tool.bash({ command: \"systemctl --user restart toodo\" });", ["systemctl"]],
  ["await Bun.$`npm install -g foo`;", ["npm -g"]],
  ["subprocess.run(['git', 'merge', 'origin/dev'])", ["git merge"]],
  ["await tool.bash({ command: 'gh pr merge 12 --squash' });", ["gh pr merge"]],
  ["await Bun.$`sudo rm -rf /x`;", ["rm"]],
  ["await Bun.$`cd a && chmod +x b`;", ["chmod"]],
])("eval %j runs %j", (source, commands) => {
  expect(leadHostCommands(source)).toEqual(commands);
});

test.each([
  "dori update", "dori update --dev", "dori host restart-toodo", "dori secret run deploy",
  "dori send --text \"kill it later\"", "dori send --text 'please; rm the cache' && echo ok", "# rm later",
  "npm install foo", "npm ls -g --depth=0", "git status", "grep -rn kill src", "echo please kill the server",
  "systemctl --user status toodo-server --no-pager", "systemctl --user show toodo.service -p ActiveEnterTimestamp", "systemctl is-active ssh",
  "launchctl list", "launchctl print gui/501/com.dori.runner",
  "await Bun.write(p, `- Windows: on the host run \\`ssh ssh-analysis-windows\\` with the lane key`);",
  "await Bun.write(p, `the lead ran \\`chmod 700\\` then \\`launchctl kickstart -k\\``);",
  "const r = await Bun.$`dori inbox take`.text(); // rm later", "await Bun.$`dori lane send k1 --text ${\"stop; kill it\"}`;",
])("%j runs nothing forbidden", (source) => {
  expect(leadHostCommands(source)).toEqual([]);
});

test("the scanner reports a forbidden call made since its start once, and no older or harmless call", () => {
  const s = withState();
  cleanups.push(s.done);
  const dir = join(s.dir, "sessions");
  session(dir, [
    call("toolu_old", START - 1_000, "bash", "rm -rf old"),
    "{not json",
    call("toolu_new", START + 1_000, "eval", "await Bun.$`ssh host uptime`;"),
    call("toolu_fine", START + 2_000, "bash", "dori update"),
  ]);
  expect(scanLeadCommands(dir, START)).toEqual([{ id: "toolu_new", at: new Date(START + 1_000).toISOString(), tool: "eval", commands: ["ssh"] }]);
  expect(scanLeadCommands(join(s.dir, "missing"), START)).toEqual([]);
});

test("the lead-commands sweep warns the lead once per call; a lane's session is never read", async () => {
  const s = withState();
  cleanups.push(s.done);
  const sessionsDir = join(s.dir, "sessions");
  const deps = depsFor(newWorld(), fakeClock(START), s.dir, { sessionsDir });
  const step = supervisorSweeps(deps, s.dir).find(([name]) => name === "lead-commands")?.[1];
  if (!step) throw new Error("no lead-commands sweep");
  session(join(sessionsDir, "--data-repos-worktrees-lane-1--"), [call("toolu_lane", START + 1_000, "bash", "kill 42")]);
  const out: [string, string | undefined][] = [];
  const emit = async (line: string, id?: string): Promise<void> => { out.push([line, id]); };
  expect(await step(emit)).toEqual([]);
  expect(out).toEqual([]);
  session(sessionDirFor(sessionsDir, deps.config.leadCwd), [call("toolu_lead", START + 1_000, "bash", "systemctl --user restart toodo")]);
  await step(emit);
  await step(emit);
  expect(out).toEqual([[
    `LEAD_HOST_COMMAND systemctl by the lead (bash call toolu_lead at ${new Date(START + 1_000).toISOString()}): run host work through a lane (dori launch), dori host <op> or dori secret run <op> instead of directly; dori update is the exception`,
    "lead-host-command:toolu_lead",
  ]]);
});
