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
  ["scp a host:b", ["scp"]], ["rm -rf build", ["rm"]], ["kill 123", ["kill"]], ["pkill -f vite", ["pkill"]], ["killall node", ["killall"]],
  ["kill $(lsof -t -i:3000)", ["kill"]], ["chown me file", ["chown"]], ["nohup bun run x &", ["nohup"]], ["setsid bun run x", ["setsid"]],
  ["systemctl --user stop toodo", ["systemctl"]], ["systemctl --user disable --now x", ["systemctl"]], ["systemctl enable x", ["systemctl"]],
  ["systemctl mask x", ["systemctl"]], ["systemctl kill x", ["systemctl"]], ["systemctl isolate rescue.target", ["systemctl"]],
  ["systemctl frobnicate x", ["systemctl"]], ["systemctl --user", ["systemctl"]],
  ["systemctl --user restart 'dori-*'", ["systemctl"]], ["systemctl restart toodo hc-serve-a.service", ["systemctl"]],
  ["systemctl try-restart hc-hold-1", ["systemctl"]], ["systemctl restart user@1000.service", ["systemctl"]],
  ["systemctl start user-1000.slice", ["systemctl"]], ["systemctl reload-or-restart session-3.scope", ["systemctl"]],
  ["launchctl bootout gui/501/x", ["launchctl"]], ["launchctl stop x", ["launchctl"]], ["launchctl unload x.plist", ["launchctl"]], ["launchctl disable gui/501/x", ["launchctl"]],
  ["sudo chmod +x b", ["chmod"]], ["chmod -R 755 d", ["chmod"]], ["chmod -vR 755 d", ["chmod"]], ["chmod --recursive 755 d", ["chmod"]],
  ["rm x", ["rm"]], ["sudo rm -rf /x", ["rm"]], ["rm -r /tmp/x", ["rm"]], ["rm -fR /tmp/x", ["rm"]], ["rm --recursive /tmp/x", ["rm"]],
  ["rm /tmp/a /etc/b", ["rm"]], ["rm /tmp/", ["rm"]], ["rm /tmp/../etc/x", ["rm"]], ["rm /tmp/*.log", ["rm"]], ["rm /tmp/$NAME", ["rm"]],
  ["rm /tmp/a-$(date +%s)", ["rm"]], ["rm /tmp/a-`date`", ["rm"]], ["rm -f", ["rm"]],
  ["ssh host", ["ssh"]], ["ssh -N -L 8080:localhost:80 host", ["ssh"]], ["ssh -p 2222 -i key host", ["ssh"]], ["ssh host < script.sh", ["ssh"]],
  ["ssh host rm -rf x", ["rm"]], ["ssh -o ConnectTimeout=5 -p 2222 host 'sudo systemctl stop x'", ["systemctl"]],
  ["ssh host \"cd /d && rm -rf x\"", ["rm"]], ["ssh host nohup ./run", ["nohup"]],
  ["npm install -g foo", ["npm -g"]], ["npm i -g foo", ["npm -g"]], ["npm install --global foo", ["npm -g"]],
  ["git merge origin/dev", ["git merge"]], ["gh pr merge 12 --squash", ["gh pr merge"]],
  ["env FOO=1 BAR=2 ssh host", ["ssh"]], ["ls x || rm x; echo $(kill 1)", ["rm", "kill"]],
])("bash %j runs %j", (source, commands) => {
  expect(leadHostCommands(source)).toEqual(commands);
});

test.each([
  ["const r = await Bun.$`ssh host rm -rf x`.text();", ["rm"]],
  ["await Bun.spawn([\"pkill\", \"-f\", \"x\"]).exited;", ["pkill"]],
  ["await tool.bash({ command: \"systemctl --user stop toodo\" });", ["systemctl"]],
  ["await tool.monitor({ description: \"d\", command: \"nohup ./run\" });", ["nohup"]],
  ["await Bun.$`npm install -g foo`;", ["npm -g"]],
  ["subprocess.run(['git', 'merge', 'origin/dev'])", ["git merge"]],
  ["await tool.bash({ command: 'gh pr merge 12 --squash' });", ["gh pr merge"]],
  ["await Bun.$`sudo rm -rf /x`;", ["rm"]],
  ["await Bun.$`cd a && sudo chmod +x b`;", ["chmod"]],
  ["await write(p, await Bun.$`rm -rf x`.text());", ["rm"]],
  ["await tool.write({ path: p, content: (await tool.bash({ command: \"kill 1\" })).text });", ["kill"]],
  ["await Bun.spawn([\"dori\", \"wait\", \"--\", \"sh\", \"-c\", \"gh pr checks 1 && gh pr merge 1 --squash\"]).exited;", ["gh pr merge"]],
  ["await write(p, \"a ) b\"); await Bun.$`kill 1`;", ["kill"]],
])("eval %j runs %j", (source, commands) => {
  expect(leadHostCommands(source)).toEqual(commands);
});

test.each([
  "dori update", "dori update --dev", "dori host restart-toodo", "dori secret run deploy",
  "dori send --text \"kill it later\"", "dori send --text 'please; rm the cache' && echo ok", "# rm later",
  "npm install foo", "npm ls -g --depth=0", "git status", "grep -rn kill src", "echo please kill the server",
  "systemctl --user status toodo-server --no-pager", "systemctl --user show toodo.service -p ActiveEnterTimestamp", "systemctl is-active ssh",
  "systemctl --user restart toodo.service", "systemctl --user start hc-core.service 2>&1", "systemctl restart hc-core", "systemctl try-restart x",
  "systemctl reload x", "systemctl reload-or-restart x", "systemctl --user daemon-reload", "systemctl --user reset-failed x",
  "launchctl list", "launchctl print gui/501/com.dori.runner", "launchctl kickstart -k gui/501/com.dori.runner", "launchctl start x",
  "chmod +x b", "cd a && chmod 600 key",
  "rm /tmp/x", "rm -f \"/var/tmp/a b\" /tmp/c 2>/dev/null",
  "ssh host ls", "ssh -p 2222 -o BatchMode=yes host \"systemctl --user restart toodo\"", "ssh host 'cd /d; rm /tmp/x'",
  "grep -E 'scp|ssh)' log", "echo \"rm, mv\"", "(rm, mv)",
  "await Bun.$`rm /tmp/x`.text();", "await tool.bash({ command: \"rm -f /tmp/x\" });", "await Bun.spawn([\"rm\", \"/tmp/x\"]).exited;",
  "await tool.bash({ command: \"systemctl --user daemon-reload\" });",
  "await tool.write({ path: p, content: \"run (once):\\nrm -rf build\" });", "await tool.thread_send({ message: `stop it; kill 1` });",
  "await tool.bash_output({ filter: 'x|kill 1' });", "await mcp('toodo', 'add_note', { body: 'a; rm -rf b' });",
  "await Bun.write(p, 'x\\nssh host rm -rf y');", "await write(p, \"# t\\ngh pr merge 1\");", "await read('a;kill 1');",
  "await Bun.write(p, `- Windows: on the host run \\`ssh ssh-analysis-windows\\` with the lane key`);",
  "await Bun.write(p, `the lead ran \\`chmod -R 700\\` then \\`launchctl bootout x\\``);",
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
    call("toolu_new", START + 1_000, "eval", "await Bun.$`ssh host`;"),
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
  session(sessionDirFor(sessionsDir, deps.config.leadCwd), [call("toolu_lead", START + 1_000, "bash", "systemctl --user stop toodo")]);
  await step(emit);
  await step(emit);
  expect(out).toEqual([[
    `LEAD_HOST_COMMAND systemctl by the lead (bash call toolu_lead at ${new Date(START + 1_000).toISOString()}): not a short, easily undone command: hand it to a lane (dori launch), which runs registered host ops with dori host <op> or dori secret run <op>; get the owner's go first for anything hard to undo; the supervisor merges lane PRs, so merge one by hand only when its event line says to`,
    "lead-host-command:toolu_lead",
  ]]);
});
