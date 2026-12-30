import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heavyDirOf, laneCliMain } from "../src/runner/lane-cli.ts";
import { serveLaneSocket } from "../src/runner/lanes.ts";
import type { RunnerEventType } from "../src/runner/protocol.ts";
import type { Connector, Listener, Transport } from "../src/runner/transport.ts";
import { Outbox } from "../src/runner/outbox.ts";
import { memoryNetwork, memoryPair } from "./support/memory-transport.ts";
import { connectUnix, listenUnix } from "../src/runner/unix-transport.ts";
import { LaneFileError, treeDigest } from "../src/lane-file-contract.ts";
import type { LaneOutputFiles } from "../src/runner/protocol.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const env = { DORI_LANE_KEY: "lane-a", DORI_LANE_TOKEN: "tok-a" };
const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { out: (l: string) => { out.push(l); }, err: (l: string) => { err.push(l); } } };
};
const laneSocket = (capture?: () => LaneOutputFiles | undefined) => {
  const net = memoryNetwork();
  const published: [RunnerEventType, unknown][] = [];
  // Each invocation's random request id is kept apart, so `published` holds what the supervisor gets.
  const requestIds: unknown[] = [];
  serveLaneSocket(net.listener, { tokenFor: (key, token) => key === "lane-a" && token === "tok-a", ...(capture ? { reportFiles: capture } : {}) }, (type, body) => {
    const { requestId, ...event } = body as { requestId?: string };
    requestIds.push(requestId);
    published.push([type, event]);
  }, () => {});
  const requests: Record<string, unknown>[] = [];
  // The in-memory link delivers on pump(); pumping on each send delivers the request and the socket's reply in order.
  const connect: Connector = async () => {
    const link = await net.connect();
    const pair = net.pairs.at(-1) as (typeof net.pairs)[number];
    return {
      send: (line) => { requests.push(JSON.parse(line)); link.send(line); pair.pump(); },
      onLine: (h) => link.onLine(h), onClose: (h) => link.onClose(h), close: (reason) => { link.close(reason); },
      get open() { return link.open; },
    } satisfies Transport;
  };
  return { connect, published, requests, requestIds };
};

test("claim-done and report done share authenticated capture without extra CLI arguments or client file paths", async () => {
  const tree = { directories: [], files: [] }, files = { run: { id: "00000000-0000-4000-8000-000000000001", requiredReport: false }, revision: 1, tree, sha256: treeDigest(tree) };
  let captures = 0;
  const sock = laneSocket(() => { captures++; return files; });
  for (const args of [
    ["claim-done", "lane-a", "--evidence", "same"],
    ["report", "lane-a", "done", "--text", "same", "--evidence", "same"],
  ]) {
    const output = io();
    expect(await laneCliMain(args, { env, connect: sock.connect, ...output.deps })).toBe(0);
  }
  expect(captures).toBe(2);
  expect(sock.published[0]).toEqual(sock.published[1]);
  for (const request of sock.requests) {
    expect(Object.keys(request).sort()).toEqual(["evidence", "key", "kind", "requestId", "text", "token"]);
    expect(request).toEqual({ kind: "done", key: "lane-a", token: "tok-a", text: "same", evidence: "same", requestId: expect.any(String) });
  }
  // Two invocations are two reports, even with the same words.
  expect(new Set(sock.requestIds).size).toBe(2);
});

test("typed capture refusal makes the unchanged CLI exit nonzero with the complete repair message", async () => {
  const detail = 'DORI_LANE_OUT is empty; write your report to "/runner/briefs/lane-a.out/report.md", then run dori report lane-a done --text "<one line>" --evidence "<summary>"';
  const sock = laneSocket(() => { throw new LaneFileError("LANE_REPORT_REQUIRED", "lane-a", detail); });
  const output = io();
  expect(await laneCliMain(["claim-done", "lane-a", "--evidence", "done"], { env, connect: sock.connect, ...output.deps })).toBe(1);
  expect(output.err).toEqual([`LANE_REPORT_REQUIRED lane-a: ${detail}`]);
  expect(sock.published).toEqual([]);
});

test("a reply needs --to and --token and carries them; blocked takes them to hand a question back; other kinds refuse them", async () => {
  const sock = laneSocket();
  for (const args of [
    ["report", "lane-a", "reply", "--text", "Yes"],
    ["report", "lane-a", "reply", "--text", "Yes", "--to", "42"],
    ["report", "lane-a", "reply", "--text", "Yes", "--token", "abcd"],
    ["report", "lane-a", "blocked", "--text", "lead please", "--to", "42"],
    ["report", "lane-a", "progress", "--text", "x", "--to", "42", "--token", "abcd"],
    ["report", "lane-a", "reply", "--text", "x", "--to", "42", "--token", "abcd", "--option", "a"],
  ]) {
    const refused = io();
    expect(await laneCliMain(args, { env, connect: sock.connect, ...refused.deps })).toBe(2);
    expect(refused.err[0]).toStartWith("usage:");
  }
  expect(sock.requests).toEqual([]);

  const ok = io();
  expect(await laneCliMain(["report", "lane-a", "reply", "--to", "42", "--token", "abcd", "--text", "Yes, it keeps\nthe old format."], { env, connect: sock.connect, ...ok.deps })).toBe(0);
  expect(await laneCliMain(["report", "lane-a", "blocked", "--to", "43", "--token", "ef01", "--text", "lead please"], { env, connect: sock.connect, ...ok.deps })).toBe(0);
  expect(await laneCliMain(["report", "lane-a", "blocked", "--text", "stuck"], { env, connect: sock.connect, ...ok.deps })).toBe(0);
  expect(ok.out).toEqual(["LANE_REPORTED lane-a reply (through the runner)", "LANE_REPORTED lane-a blocked (through the runner)", "LANE_REPORTED lane-a blocked (through the runner)"]);
  // The lane token stays `token`; the question's token travels as `replyToken` and leaves the runner as `token`.
  expect(sock.requests[0]).toEqual({ kind: "reply", key: "lane-a", token: "tok-a", text: "Yes, it keeps\nthe old format.", replyTo: "42", replyToken: "abcd", requestId: expect.any(String) });
  expect(sock.published).toEqual([
    ["lane.report", { key: "lane-a", kind: "reply", text: "Yes, it keeps\nthe old format.", replyTo: "42", token: "abcd" }],
    ["lane.report", { key: "lane-a", kind: "blocked", text: "lead please", replyTo: "43", token: "ef01" }],
    ["lane.report", { key: "lane-a", kind: "blocked", text: "stuck" }],
  ]);
});

test("a lane reports only for its own key, with its own token", async () => {
  const sock = laneSocket();
  const ok = io();
  expect(await laneCliMain(["report", "lane-a", "milestone", "--text", "PR open"], { env, connect: sock.connect, ...ok.deps })).toBe(0);
  expect(sock.published).toEqual([["lane.report", { key: "lane-a", kind: "milestone", text: "PR open" }]]);

  const other = io();
  expect(await laneCliMain(["report", "lane-b", "milestone", "--text", "not mine"], { env, connect: sock.connect, ...other.deps })).toBe(1);
  expect(other.err[0]).toStartWith("LANE_PERMISSION_DENIED lane lane-a may report only for itself, not lane-b");

  const forged = io();
  expect(await laneCliMain(["report", "lane-a", "done", "--text", "x"], { env: { ...env, DORI_LANE_TOKEN: "stolen" }, connect: sock.connect, ...forged.deps })).toBe(1);
  expect(forged.err[0]).toStartWith("RUNNER_LANE_AUTH_FAILED");
  expect(sock.published).toHaveLength(1);

  const claim = io();
  expect(await laneCliMain(["claim-done", "lane-a", "--evidence", "abc123"], { env, connect: sock.connect, ...claim.deps })).toBe(0);
  expect(sock.published[1]).toEqual(["lane.report", { key: "lane-a", kind: "done", text: "abc123", evidence: "abc123" }]);
});

test("literal \\uXXXX escapes of non-ASCII letters in report text are sent as the letters", async () => {
  const sock = laneSocket();
  // What json.dumps("완료 🚀") puts into a double-quoted shell word.
  const escaped = "\\uc644\\ub8cc \\ud83d\\ude80";
  const kept = "\\u0041 \\\\uc644 \\ud83d \\uzzzz";
  expect(await laneCliMain(["report", "lane-a", "milestone", "--text", `${escaped} ${kept}`], { env, connect: sock.connect, ...io().deps })).toBe(0);
  expect(sock.published[0]).toEqual(["lane.report", { key: "lane-a", kind: "milestone", text: `완료 🚀 ${kept}` }]);

  expect(await laneCliMain(["claim-done", "lane-a", "--evidence", `PR ${escaped}`], { env, connect: sock.connect, ...io().deps })).toBe(0);
  expect(sock.published[1]).toEqual(["lane.report", { key: "lane-a", kind: "done", text: "PR 완료 🚀", evidence: "PR 완료 🚀" }]);
});

test("over a real unix socket the lane socket answers a report and refuses a forged token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runner-lane-sock-"));
  dirs.push(dir);
  const path = join(dir, "lane");
  const listener = listenUnix(path);
  const published: [RunnerEventType, unknown][] = [];
  const stop = serveLaneSocket(listener, { tokenFor: (key, token) => key === "lane-a" && token === "tok-a" }, (type, body) => { published.push([type, body]); }, () => {});
  try {
    const ok = io();
    expect(await laneCliMain(["report", "lane-a", "milestone", "--text", "PR open"], { env, connect: connectUnix(path), ...ok.deps })).toBe(0);
    expect(published).toEqual([["lane.report", { key: "lane-a", kind: "milestone", text: "PR open", requestId: expect.any(String) }]]);
    const forged = io();
    expect(await laneCliMain(["report", "lane-a", "done", "--text", "x"], { env: { ...env, DORI_LANE_TOKEN: "stolen" }, connect: connectUnix(path), ...forged.deps })).toBe(1);
    expect(forged.err[0]).toStartWith("RUNNER_LANE_AUTH_FAILED");
    expect(published).toHaveLength(1);
  } finally {
    stop();
    listener.close();
  }
});

test("any other command exits 2 with DORI_CLI_LANE_ONLY", async () => {
  for (const sub of ["send", "launch", "serve", "close", "wait"]) {
    const r = io();
    expect(await laneCliMain([sub, "lane-a", "hi"], { env, connect: laneSocket().connect, ...r.deps })).toBe(2);
    expect(r.err[0]).toStartWith(`DORI_CLI_LANE_ONLY ${sub}:`);
  }
  const other = io();
  expect(await laneCliMain(["lane", "list"], { env, connect: laneSocket().connect, ...other.deps })).toBe(2);
  expect(other.err[0]).toStartWith("DORI_CLI_LANE_ONLY lane list:");
});

test("--help prints each lane command's usage with exit 0 and sends nothing; after -- it belongs to the command", async () => {
  const sock = laneSocket();
  for (const [args, first] of [
    [["report", "--help"], "usage: dori report <key>"],
    [["report", "lane-a", "-h"], "usage: dori report <key>"],
    [["report", "lane-a", "blocked", "--help"], "usage: dori report <key>"],
    [["claim-done", "--help"], "usage: dori claim-done <key>"],
    [["lane", "status", "--help"], "usage: dori lane status"],
    [["heavy", "--help"], "usage: dori heavy <label>"],
    [["secret", "env", "--help"], "usage: dori secret run <op>"],
    [["secret", "names", "--help"], "usage: dori secret names"],
    [["secret", "exec", "--help"], "usage: dori secret exec -- <command>"],
  ] as const) {
    const r = io();
    expect(await laneCliMain([...args], { env, connect: sock.connect, ...r.deps })).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.out.join("\n").split("\n").some((line) => line.startsWith(first))).toBe(true);
  }
  const report = io();
  await laneCliMain(["report", "--help"], { env, connect: sock.connect, ...report.deps });
  expect(report.out[0]).not.toContain("interview");
  const removed = ["--reason", "--waiting", "--nonblocking", "--file", "--option", "--recommend", "--secret"];
  for (const flag of removed) expect(report.out[0]).not.toContain(flag);
  expect(sock.requests).toEqual([]);
  let ran: readonly string[] = [];
  const heavy = io();
  const home = mkdtempSync(join(tmpdir(), "runner-lane-help-"));
  dirs.push(home);
  expect(await laneCliMain(["heavy", "build", "--", "gradle", "--help"], {
    env, connect: sock.connect, ...heavy.deps, heavyDir: heavyDirOf(home), spawn: async (argv) => { ran = argv; return 0; },
  })).toBe(0);
  expect(ran).toEqual(["gradle", "--help"]);
});

test("secret exec requires -- and a command, and never spawns on a refused or legacy grant", async () => {
  const requests: object[] = [];
  const dir = mkdtempSync(join(tmpdir(), "runner-lane-exec-"));
  dirs.push(dir);
  const marker = join(dir, "ran");
  const command = ["/bin/sh", "-c", 'touch "$1"', "sh", marker];
  const denied = scripted({ ok: false, code: "PRIVATE_DETAIL", detail: "do not print this" }, requests);
  for (const args of [["secret", "exec", ...command], ["secret", "exec", "--"]]) {
    const output = io();
    expect(await laneCliMain(args, { env, connect: denied, ...output.deps })).toBe(2);
    expect(output.err[0]).toStartWith("usage: dori secret exec -- <command>");
  }
  expect(requests).toEqual([]);
  for (const [connect, code] of [
    [denied, "RUNNER_SECRET_EXEC_REFUSED"],
    [scripted({ ok: true, values: {} }, requests), "RUNNER_SECRET_EXEC_FAILED"],
  ] as const) {
    const output = io();
    expect(await laneCliMain(["secret", "exec", "--", ...command], { env, connect, ...output.deps })).toBe(1);
    expect(output.err).toEqual([code]);
    expect(output.out).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  }
  const output = io();
  expect(await laneCliMain(["secret", "exec", "--", "/usr/bin/true"], {
    env, connect: scripted({ ok: true, values: {}, revoked: [] }, requests), stdoutIsTTY: true, ...output.deps,
  })).toBe(0);
  // The runner's audit learns the program's basename, never its path or arguments.
  expect(requests[0]).toMatchObject({ kind: "secret", key: "lane-a", exec: true, command: "sh" });
  expect(JSON.stringify(requests)).not.toContain(marker);
  expect(requests.at(-1)).toMatchObject({ kind: "secret", exec: true, command: "true" });
});

/** A connector over a scripted reply: records each request body the lane CLI sends. */
const scripted = (reply: object, requests: object[]): Connector => async () => {
  const lines = new Set<(l: string) => void>();
  return {
    send: (line) => { requests.push(JSON.parse(line)); queueMicrotask(() => { for (const h of lines) h(JSON.stringify(reply)); }); },
    onLine: (h) => { lines.add(h); return () => { lines.delete(h); }; },
    onClose: () => () => {}, close: () => {}, open: true,
  } satisfies Transport;
};

test("lane status sends {kind:status} and prints the reply; report ack sends {kind:ack}", async () => {
  const requests: object[] = [];
  const status = { ok: true, status: "done-claimed", objection: null, claim: { at: "t", evidence: "abc" } };
  const s = io();
  expect(await laneCliMain(["lane", "status"], { env, connect: scripted(status, requests), ...s.deps })).toBe(0);
  expect(requests).toEqual([{ kind: "status", key: "lane-a", token: "tok-a" }]);
  expect(JSON.parse(s.out[0] as string)).toEqual({ status: "done-claimed", objection: null, claim: { at: "t", evidence: "abc" } });

  const wrong = io();
  expect(await laneCliMain(["lane", "status", "lane-b"], { env, connect: scripted(status, requests), ...wrong.deps })).toBe(1);
  expect(wrong.err[0]).toStartWith("LANE_PERMISSION_DENIED");

  const a = io();
  expect(await laneCliMain(["report", "ack", "m-1"], { env, connect: scripted({ ok: true }, requests), ...a.deps })).toBe(0);
  expect(requests.at(-1)).toEqual({ kind: "ack", id: "m-1", key: "lane-a", token: "tok-a" });
  expect(a.out[0]).toContain("m-1");
});

test("the token falls back to briefs/<key>.token under the runner dir", async () => {
  const requests: object[] = [];
  const r = io();
  const code = await laneCliMain(["lane", "status"], {
    env: { DORI_LANE_KEY: "lane-a" }, connect: scripted({ ok: true, status: "working" }, requests), ...r.deps,
    runnerDir: "/r", readFile: (p) => { if (p === "/r/briefs/lane-a.token") return "file-tok\n"; throw new Error("ENOENT"); },
  });
  expect(code).toBe(0);
  expect(requests).toEqual([{ kind: "status", key: "lane-a", token: "file-tok" }]);
});

test("the socket client retries ENOENT/ECONNREFUSED every second for 10 minutes, saying so once", async () => {
  let now = 0;
  const sleeps: number[] = [];
  const clock = { now: () => now, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
  const requests: object[] = [];
  let calls = 0;
  const inner = scripted({ ok: true, status: "working" }, requests);
  const flaky: Connector = async () => {
    calls += 1;
    if (calls <= 3) throw Object.assign(new Error("connect failed"), { code: calls === 1 ? "ENOENT" : "ECONNREFUSED" });
    return inner();
  };
  const ok = io();
  expect(await laneCliMain(["lane", "status"], { env, connect: flaky, clock, ...ok.deps })).toBe(0);
  expect(sleeps).toEqual([1000, 1000, 1000]);
  expect(ok.err).toEqual([expect.stringMatching(/^dori: the runner is not answering.* waiting up to 10 minutes/)]);

  now = 0; sleeps.length = 0;
  const never: Connector = async () => { throw Object.assign(new Error("connect ENOENT /x"), { code: "ENOENT" }); };
  const bad = io();
  expect(await laneCliMain(["lane", "status"], { env, connect: never, clock, ...bad.deps })).toBe(1);
  expect(bad.err).toEqual([
    expect.stringMatching(/^dori: the runner is not answering/),
    expect.stringMatching(/^RUNNER_LANE_SOCKET_UNAVAILABLE .* 600 s$/),
  ]);
  expect(sleeps).toHaveLength(600);
  expect(now).toBe(600_000);

  const other: Connector = async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  const eacces = io();
  expect(await laneCliMain(["lane", "status"], { env, connect: other, clock, ...eacces.deps })).toBe(1);
  expect(sleeps).toHaveLength(600);
});

/** A clock whose sleeps pass at once and are counted. */
const steppingClock = () => {
  let now = 0;
  const clock = { sleeps: 0, now: () => now, sleep: async (ms: number) => { clock.sleeps += 1; now += ms; } };
  return clock;
};

/**
 * A runner over a durable outbox whose process dies once, before or after storing the first event: the lane's link
 * closes unanswered and the next connection reaches a new runner that opened the same outbox directory again.
 */
const dyingRunner = (dies: "before-append" | "after-append") => {
  const dir = mkdtempSync(join(tmpdir(), "runner-lane-restart-"));
  dirs.push(dir);
  let outbox = new Outbox(dir, { now: () => 0 });
  let died = false;
  const connect: Connector = async () => {
    const pair = memoryPair();
    const die = (): void => {
      died = true;
      outbox.close();
      outbox = new Outbox(dir, { now: () => 0 });
      pair.sever("runner killed");
    };
    const listener: Listener = { onConnection: (handler) => { handler(pair.supervisor); return () => {}; }, close: () => {} };
    serveLaneSocket(listener, { tokenFor: () => true }, (type, body) => {
      if (!died && dies === "before-append") { die(); return; }
      outbox.append(type, body);
      if (!died) die();
    }, () => {});
    return { ...pair.runner, send: (line) => { pair.runner.send(line); pair.pump(); } };
  };
  return { connect, rows: () => outbox.unacked(0), close: () => { outbox.close(); } };
};

for (const dies of ["before-append", "after-append"] as const) {
  test.each([
    ["report", ["report", "lane-a", "blocked", "--text", "stuck"]],
    ["claim-done", ["claim-done", "lane-a", "--evidence", "abc123"]],
  ])(`%s sent to a runner killed ${dies} succeeds after its restart and is stored once`, async (_name, args) => {
    const runner = dyingRunner(dies);
    const clock = steppingClock();
    const o = io();
    try {
      expect(await laneCliMain(args, { env, connect: runner.connect, clock, ...o.deps })).toBe(0);
      expect(runner.rows()).toHaveLength(1);
      expect(runner.rows()[0]?.body).not.toHaveProperty("requestId");
      expect(clock.sleeps).toBe(1);
      expect(o.err).toEqual([expect.stringMatching(/^dori: the runner is not answering/)]);
    } finally { runner.close(); }
  });
}

/** A connector that answers each request with the next scripted reply; `undefined` closes the link unanswered. */
const answering = (replies: (object | undefined)[], requests: object[]): Connector => async () => {
  const pair = memoryPair();
  pair.supervisor.onLine((line) => {
    requests.push(JSON.parse(line));
    const reply = replies.shift();
    if (reply) pair.supervisor.send(JSON.stringify(reply)); else pair.sever("runner killed");
  });
  return { ...pair.runner, send: (line) => { pair.runner.send(line); pair.pump(); } };
};

const STOPPING = { ok: false, code: "RUNNER_STOPPING", detail: "the runner is stopping; send the request again" };

test("a runner older than context and document refuses them with the read that works; other refusals stay as sent", async () => {
  const old = { ok: false, code: "RUNNER_LANE_BAD_REQUEST", detail: "toodo is read-only: op get [id] or search with a query" };
  for (const args of [["context"], ["document", "5"]]) {
    const o = io();
    expect(await laneCliMain(["toodo", ...args], { env, connect: answering([old], []), ...o.deps })).toBe(1);
    expect(o.err).toEqual([`RUNNER_OUTDATED the runner of this lane is older than this dori and does not serve toodo ${args[0]}; read the task with dori toodo get <task id> until the runner restarts on the installed version`]);
  }
  const o = io();
  expect(await laneCliMain(["toodo", "get"], { env, connect: answering([old], []), ...o.deps })).toBe(1);
  expect(o.err).toEqual([`${old.code} ${old.detail}`]);
});

test.each([
  ["report ack", ["report", "ack", "m-1"], { ok: true }],
  ["lane status", ["lane", "status"], { ok: true, status: "working" }],
  ["toodo get", ["toodo", "get"], { ok: true, text: "task" }],
  ["secret names", ["secret", "names"], { ok: true, values: {} }],
  ["secret exec", ["secret", "exec", "--", "/usr/bin/true"], { ok: true, values: {}, revoked: [] }],
])("%s is sent again after an unanswered close and after RUNNER_STOPPING", async (_name, args, reply) => {
  const requests: object[] = [];
  const clock = steppingClock();
  const o = io();
  expect(await laneCliMain(args, { env, connect: answering([undefined, STOPPING, reply], requests), clock, ...o.deps })).toBe(0);
  expect(requests).toHaveLength(3);
  expect(requests[2]).toEqual(requests[0] as object);
  expect(clock.sleeps).toBe(2);
  expect(o.err).toHaveLength(1);
});

test("closes without an answer end after the same 10 minutes", async () => {
  const clock = steppingClock();
  const o = io();
  expect(await laneCliMain(["lane", "status"], { env, connect: answering([], []), clock, ...o.deps })).toBe(1);
  expect(o.err.at(-1)).toBe("RUNNER_LANE_SOCKET_CLOSED the runner closed the lane socket without an answer");
  expect(clock.now()).toBe(600_000);
});

test("secret run is never sent again once it may have run, only when the runner says it did not send it", async () => {
  const done = { ok: true, exitCode: 0, stdout: "", stderr: "", truncated: false };
  const lost: object[] = [];
  const closed = io();
  const clock = steppingClock();
  expect(await laneCliMain(["secret", "run", "deploy"], { env, connect: answering([undefined, done], lost), clock, ...closed.deps })).toBe(1);
  expect(lost).toHaveLength(1);
  expect(clock.sleeps).toBe(0);
  expect(closed.err).toEqual([expect.stringMatching(/^RUNNER_LANE_SOCKET_CLOSED .*may have run, so it was not sent again/)]);

  const unsent: object[] = [];
  expect(await laneCliMain(["secret", "run", "deploy"], { env, connect: answering([STOPPING, done], unsent), clock, ...io().deps })).toBe(0);
  expect(unsent).toHaveLength(2);
});

test("dori heavy waits for ~/.dori/heavy/slot.1 that another live footer holds, then takes it", async () => {
  const home = mkdtempSync(join(tmpdir(), "runner-lane-heavy-"));
  dirs.push(home);
  // Another footer on this host (a live pid: this test process) holds slot.1 until it releases the directory.
  const slot = join(heavyDirOf(home), "slot.1");
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, "owner"), `${process.pid} old-footer ${new Date().toISOString()}`);

  let waited = 0;
  let ownerWhileRunning = "";
  const r = io();
  const code = await laneCliMain(["heavy", "build", "--", "true"], {
    env, connect: laneSocket().connect, ...r.deps, heavyDir: heavyDirOf(home),
    clock: {
      now: () => 0,
      // The first wait is where the other footer's job ends and frees the slot.
      sleep: async () => { waited += 1; if (waited === 1) rmSync(slot, { recursive: true, force: true }); },
    },
    spawn: async () => { ownerWhileRunning = readFileSync(join(slot, "owner"), "utf8"); return 0; },
  });
  expect(code).toBe(0);
  expect(waited).toBe(1);
  expect(ownerWhileRunning).toContain("lane-a:build");
  expect(existsSync(slot)).toBe(false);
});

test("request, question and interview are refused exactly like a kind that never existed", async () => {
  const sock = laneSocket();
  const run = async (kind: string, rest: readonly string[]) => {
    const r = io();
    const code = await laneCliMain(["report", "lane-a", kind, ...rest], { env, connect: sock.connect, ...r.deps });
    return { code, out: r.out, err: r.err };
  };
  for (const rest of [[], ["--text", "A or B?"], ["--text", "a login code", "--reason", "sign in"]]) {
    const unknown = await run("frobnicate", rest);
    expect(unknown).toMatchObject({ code: 2, out: [] });
    expect(unknown.err[0]).toStartWith("usage: dori report <key>");
    for (const kind of ["request", "question", "interview"]) expect(await run(kind, rest), kind).toEqual(unknown);
  }
  expect(sock.requests).toEqual([]);
});

test("a progress report holding a built-in owner banned term is refused with exit 2 and sends nothing", async () => {
  const sock = laneSocket();
  const refused = io();
  expect(await laneCliMain(["report", "lane-a", "progress", "--text", "브리프대로 테스트를 추가했습니다"], { env, connect: sock.connect, ...refused.deps })).toBe(2);
  expect(refused.err[0]).toMatch(/^REPORT_REFUSED progress --text holds "브리프".*task #N \(태스크 #N\).*run the same dori report command again$/);
  expect(refused.out).toEqual([]);
  expect(sock.requests).toEqual([]);
});

test("a blocked report holding a banned term is still sent to the lead, and a clean progress is sent", async () => {
  const sock = laneSocket();
  const blocked = io();
  expect(await laneCliMain(["report", "lane-a", "blocked", "--text", "브리프의 경로가 없습니다"], { env, connect: sock.connect, ...blocked.deps })).toBe(0);
  expect(blocked.out).toEqual(["LANE_REPORTED lane-a blocked (through the runner)"]);
  const clean = io();
  expect(await laneCliMain(["report", "lane-a", "progress", "--text", "태스크 #12 테스트를 추가했습니다"], { env, connect: sock.connect, ...clean.deps })).toBe(0);
  expect(clean.out).toEqual(["LANE_REPORTED lane-a progress (through the runner)"]);
  expect(sock.requests.map((r) => [r.kind, r.text])).toEqual([["blocked", "브리프의 경로가 없습니다"], ["progress", "태스크 #12 테스트를 추가했습니다"]]);
});

test("a removed GitHub command names the plain one and how to get the current sandbox, and never contacts the runner", async () => {
  let connects = 0;
  const connect: Connector = async () => { connects += 1; throw new Error("unused"); };
  const lane = async (...args: string[]) => {
    const r = io();
    return { code: await laneCliMain(args, { env, connect, ...r.deps }), out: r.out, err: r.err };
  };
  for (const [args, code, plain] of [
    [["git", "push", "--force-with-lease"], 2, "git push or git fetch"], [["git", "--help"], 2, "git push or git fetch"], [["git"], 2, "git push or git fetch"],
    [["pr", "create", "--repo", "acme/app"], 2, "gh pr create or gh pr view"], [["pr", "-h"], 2, "gh pr create or gh pr view"],
    [["git-credential", "--help"], 2, "git push or git fetch"], [["git-credential", "get"], 0, "git push or git fetch"],
  ] as const) {
    const r = await lane(...args);
    expect(r).toMatchObject({ code, out: [] });
    expect(r.err).toHaveLength(1);
    expect(r.err[0]).toStartWith(`DORI_CLI_REMOVED dori ${args[0]} was removed: use plain ${plain}. `);
  }
  for (const action of ["store", "erase"]) expect(await lane("git-credential", action)).toEqual({ code: 0, out: [], err: [] });
  expect(connects).toBe(0);
});
