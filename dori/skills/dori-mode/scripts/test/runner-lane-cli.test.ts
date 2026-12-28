import { afterEach, expect, test } from "bun:test";
import { encodeFormValue } from "../src/runner/interview-form.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heavyDirOf, laneCliMain } from "../src/runner/lane-cli.ts";
import { serveLaneSocket } from "../src/runner/lanes.ts";
import type { RunnerEventType } from "../src/runner/protocol.ts";
import type { Connector, Listener, Transport } from "../src/runner/transport.ts";
import { Outbox } from "../src/runner/outbox.ts";
import type { Runner } from "../src/run.ts";
import { memoryNetwork, memoryPair } from "./support/memory-transport.ts";
import { connectUnix, listenUnix } from "../src/runner/unix-transport.ts";
import { parseRequestText } from "../src/runner/decision-text.ts";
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
    ["report", "lane-a", "request", "--text", "x", "--reason", "y", "--to", "42", "--token", "abcd"],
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

  const request = ["report", "lane-a", "request", "--text", "\\uc5b4\\ub290 \\ucabd?", "--reason", "\\uc774\\uc720", "--waiting", "\\ubc30\\ud3ec"];
  expect(await laneCliMain(request, { env, connect: sock.connect, ...io().deps })).toBe(0);
  const asked = parseRequestText(String(sock.requests.at(-1)?.text));
  expect(asked).toMatchObject({ need: "어느 쪽?", reason: "이유", waiting: "배포" });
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
    [["report", "lane-a", "request", "--help"], "usage: dori report <key>"],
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
  for (const flag of ["--reason", "--waiting", "--nonblocking", "--file"]) expect(report.out[0]).toContain(flag);
  expect(report.out[0]).not.toContain("interview");
  for (const flag of ["--option", "--recommend", "--secret"]) expect(report.out[0]).not.toContain(flag);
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

test.each([
  ["report ack", ["report", "ack", "m-1"], { ok: true }],
  ["lane status", ["lane", "status"], { ok: true, status: "working" }],
  ["toodo get", ["toodo", "get"], { ok: true, text: "task" }],
  ["secret names", ["secret", "names"], { ok: true, values: {} }],
  ["secret exec", ["secret", "exec", "--", "/usr/bin/true"], { ok: true, values: {}, revoked: [] }],
  ["pr create", ["pr", "create", "--repo", "a/b", "--head", "x", "--title", "t"], { ok: true, result: {} }],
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

test("the removed question kind is refused with exit 2, points to the question tool and sends nothing", async () => {
  const sock = laneSocket();
  for (const args of [
    ["report", "lane-a", "question", "--text", "A or B?"],
    ["report", "lane-a", "question", "--text", "Which db?", "--option", "sqlite", "--option", "postgres", "--recommend", "2", "--reason", "scales"],
  ]) {
    const refused = io();
    expect(await laneCliMain(args, { env, connect: sock.connect, ...refused.deps })).toBe(2);
    expect(refused.err).toEqual([
      "REPORT_REFUSED the question kind was removed: ask the owner with omo's question tool ask_user_question (waitForAnswer true, 2-9 options, one decision per question, one question call open at a time); a lane without that tool asks the lead with: dori report lane-a blocked --text \"<what you need decided>\"",
    ]);
    expect(refused.out).toEqual([]);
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

test("a request whose reason holds a banned term is refused", async () => {
  const sock = laneSocket();
  const refused = io();
  expect(await laneCliMain(["report", "lane-a", "request", "--text", "a login code", "--reason", "브리프 수정"], { env, connect: sock.connect, ...refused.deps })).toBe(2);
  expect(refused.err[0]).toMatch(/^REPORT_REFUSED request --reason holds "브리프"/);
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

test("choice options are refused by every report kind; --reason, --waiting and --nonblocking go only with request", async () => {
  const sock = laneSocket();
  for (const args of [
    ["report", "lane-a", "blocked", "--text", "x", "--option", "a"],
    ["report", "lane-a", "request", "--text", "x", "--reason", "r", "--option", "a"],
    ["report", "lane-a", "request", "--text", "x", "--reason", "r", "--recommend", "1"],
    ["report", "lane-a", "progress", "--text", "x", "--reason", "r"],
    ["report", "lane-a", "blocked", "--text", "x", "--nonblocking"],
  ]) {
    const refused = io();
    expect(await laneCliMain(args, { env, connect: sock.connect, ...refused.deps })).toBe(2);
    expect(refused.err[0]).toStartWith("usage:");
  }
  expect(sock.requests).toEqual([]);
});

test("a request takes --nonblocking", async () => {
  const sock = laneSocket();
  const ok = io();
  const request = ["report", "lane-a", "request", "--text", "a 2FA code", "--reason", "login", "--nonblocking"];
  expect(await laneCliMain(request, { env, connect: sock.connect, ...ok.deps })).toBe(0);
  expect(parseRequestText(String(sock.requests[0]?.text))?.blocking).toBe(false);
});

test("--doc goes only with an open interview's --answer", async () => {
  const sock = laneSocket();
  for (const kind of ["blocked", "request"]) {
    const refused = io();
    const extra = kind === "request" ? ["--reason", "r"] : [];
    expect(await laneCliMain(["report", "lane-a", kind, "--text", "x", ...extra, "--doc", "plan.md"], { env, connect: sock.connect, ...refused.deps })).toBe(2);
    expect(refused.err).toEqual(["usage: --doc goes only with an open interview's --answer"]);
  }
  expect(sock.requests).toEqual([]);
});

const PLAN = [
  "# Plan", "", "## 결정 사항", "",
  "### D1. Which store should the cache use?", "배경: reads are slow.", "1. sqlite", "2. redis", "추천: 1", "근거: no new service.", "",
  "### D2. Where should the cache live?", "1. beside the db", "2. in tmp", "추천: 1", "근거: survives restarts.", "의존: D1", "",
  "### D3. How long should entries live?", "1. a day", "2. a week", "추천: 2", "근거: fewer misses.", "",
  "## Next", "",
].join("\n");

test("recording an open interview's answer with an item left asks for it with the question tool, and the last answer posts the summary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-interview-"));
  dirs.push(dir);
  const doc = join(dir, "plan.md");
  writeFileSync(doc, PLAN
    .replace("근거: no new service.", "근거: no new service.\n결정: 2번 (d7, 2026-12-15)")
    .replace("의존: D1", "의존: D1\n결정: 1번 (d8, 2026-12-15, 나머지는 추천대로)"));
  const sock = laneSocket();
  const run = async (...extra: string[]) => {
    const o = io();
    const code = await laneCliMain(["report", "lane-a", "interview", "--doc", doc, ...extra], { env, connect: sock.connect, clock: { now: () => Date.UTC(2026, 11, 15, 3), sleep: async () => {} }, ...o.deps });
    return { code, ...o, sent: sock.requests.at(-1) };
  };
  const first = await run("--answer", `d8=@${encodeFormValue([{ item: "D2", choice: 2 }])}`);
  expect(first.code).toBe(0);
  expect(first.out).toEqual([
    `INTERVIEW_RECORDED lane-a d8 D2 in ${doc}`,
    `INTERVIEW_RECORDED_ONLY lane-a ${doc} still has undecided items: ask the owner for them with omo's question tool ask_user_question`,
  ]);
  expect(sock.requests).toEqual([]);
  expect(readFileSync(doc, "utf8")).not.toContain("나머지는 추천대로");
  const last = await run("--answer", `d9=@${encodeFormValue([{ item: "D3", choice: 2 }])}`);
  expect(last.out).toEqual([
    `INTERVIEW_RECORDED lane-a d9 D3 in ${doc}`, "LANE_REPORTED lane-a milestone (through the runner)",
    "INTERVIEW_DONE lane-a plan.md 3 items: the summary goes to the task thread; apply the decisions to the plan",
  ]);
  expect(readFileSync(doc, "utf8")).toContain("의존: D1\n결정: 2번 (d8, 2026-12-15)\n");
  expect(readFileSync(doc, "utf8")).toContain("결정: 2번 (d9, 2026-12-15)\n\n## Next");
  expect(last.sent).toMatchObject({ kind: "milestone", text: [
    "[인터뷰 결과] plan.md · 항목 3개, 추천과 다른 항목 2개",
    "- D1 Which store should the cache use?: 2번 redis (d7) · 추천 1번과 다름",
    "- D2 Where should the cache live?: 2번 in tmp (d8) · 추천 1번과 다름",
    "- D3 How long should entries live?: 2번 a week (d9)",
  ].join("\n") });
  expect(sock.requests).toHaveLength(1);
});

test("opening an interview is refused, and an open one's mixed submission and its correction post summaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-interview-form-"));
  dirs.push(dir);
  const doc = join(dir, "cache plan.md");
  writeFileSync(doc, PLAN.replace("의존: D1", "의존: D1\n결정: 1번 (d8, 2026-12-15)"));
  const sock = laneSocket();
  const run = (...extra: string[]) => laneCliMain(["report", "lane-a", "interview", "--doc", doc, ...extra], {
    env, connect: sock.connect, clock: { now: () => Date.UTC(2026, 11, 15, 12), sleep: async () => {} }, ...io().deps,
  });
  const opened = io();
  expect(await laneCliMain(["report", "lane-a", "interview", "--doc", doc], { env, connect: sock.connect, ...opened.deps })).toBe(2);
  expect(opened.err).toEqual([
    'INTERVIEW_REFUSED opening a document interview was removed: ask each decision of the plan with omo\'s question tool ask_user_question (waitForAnswer true, 2-9 options, one decision per question, related questions in one call of at most 4, one question call open at a time; ask the rest after the answers); a lane without that tool asks the lead with: dori report lane-a blocked --text "<what you need decided>"',
  ]);
  expect(sock.requests).toEqual([]);
  const choice = [{ item: "D1", choice: 2 }];
  expect(await run("--answer", `d9=@${encodeFormValue([...choice, { item: "D3", text: "three days" }])}`)).toBe(0);
  expect(readFileSync(doc, "utf8").match(/^결정: .+$/gm)).toEqual([
    "결정: 2번 (d9, 2026-12-15)", "결정: 1번 (d8, 2026-12-15)", "결정: 직접 입력 (d9, 2026-12-15): three days",
  ]);
  expect(sock.requests[0]).toMatchObject({ kind: "milestone" });
  expect(sock.requests[0]?.text).toContain('- D3 How long should entries live?: 직접 입력 "three days" (d9) · 추천 2번과 다름');
  expect(await run("--answer", `d9=@${encodeFormValue([...choice, { item: "D3", choice: 2 }])}`)).toBe(0);
  expect(readFileSync(doc, "utf8").match(/^결정: .+$/gm)).toEqual([
    "결정: 2번 (d9, 2026-12-15)", "결정: 1번 (d8, 2026-12-15)", "결정: 2번 (d9, 2026-12-15)",
  ]);
  expect(sock.requests[1]).toMatchObject({ kind: "milestone" });
  expect(sock.requests[1]?.text).toContain("- D3 How long should entries live?: 2번 a week (d9)");
  expect(sock.requests).toHaveLength(2);
});

test("recording an open interview's answer rejects malformed items and invalid answers but takes a document with a single decision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-interview-"));
  dirs.push(dir);
  const sock = laneSocket();
  const run = async (text: string, ...extra: string[]) => {
    writeFileSync(join(dir, "plan.md"), text);
    const o = io();
    return { code: await laneCliMain(["report", "lane-a", "interview", "--doc", join(dir, "plan.md"), ...extra], { env, connect: sock.connect, ...o.deps }), ...o };
  };
  const noReason = await run(PLAN.replace("근거: fewer misses.\n", ""), "--answer", `d7=@${encodeFormValue([{ item: "D1", choice: 1 }])}`);
  expect(noReason.err[0]).toContain("D3: needs a line \"근거: <why the recommendation>\"");
  const outOfRange = await run(PLAN, "--answer", `d7=@${encodeFormValue([{ item: "D1", choice: 4 }])}`);
  expect(outOfRange.err).toEqual([`INTERVIEW_REFUSED answer for D1 does not fit an open item; nothing written to ${join(dir, "plan.md")}`]);
  expect((await run(PLAN, "--answer", "d7=2")).code).toBe(2);
  expect(readFileSync(join(dir, "plan.md"), "utf8")).toBe(PLAN);
  expect(sock.requests).toHaveLength(0);
  const single = await run(PLAN.split("### D2.")[0] ?? "", "--answer", `d7=@${encodeFormValue([{ item: "D1", choice: 1 }])}`);
  expect(single.code).toBe(0);
  expect(sock.requests.map((r) => r.kind)).toEqual(["milestone"]);
  expect(sock.requests[0]?.text).toContain("- D1 Which store should the cache use?: 1번 sqlite (d7)");
});

test("a request is sent as a question in the fixed REQUEST v1 text; a long-lived secret and --secret are refused", async () => {
  const sock = laneSocket();
  const ok = io();
  const args = ["report", "lane-a", "request", "--text", "Login code for the staging console", "--reason", "Sign in to deploy"];
  expect(await laneCliMain(args, { env, connect: sock.connect, ...ok.deps })).toBe(0);
  expect(ok.out).toEqual(["LANE_REPORTED lane-a request (through the runner)"]);
  expect(sock.requests[0]?.kind).toBe("question");
  expect(parseRequestText(String(sock.requests[0]?.text))).toEqual({ need: "Login code for the staging console", reason: "Sign in to deploy", waiting: "레인 lane-a 진행", blocking: true });
  const refused = io();
  expect(await laneCliMain(["report", "lane-a", "request", "--text", "The deploy API key", "--reason", "Deploy"], { env, connect: sock.connect, ...refused.deps })).toBe(2);
  expect(refused.err[0]).toMatch(/^REPORT_REFUSED request .*long-lived secret .*never requested from the owner: use the stored ones \(listed by dori secret names\) through dori secret exec -- <command>; when the one you need is not stored, report blocked to the lead naming it\)$/);
  const filed = io();
  expect(await laneCliMain(["report", "lane-a", "request", "--text", "The deploy API key", "--reason", "Deploy", "--file", "~/.secrets/deploy-key"], { env, connect: sock.connect, ...filed.deps })).toBe(2);
  expect(filed.err[0]).toMatch(/never requested from the owner/);
  expect(filed.err[0]).not.toContain("chmod");
  const secretRemoved = /^REPORT_REFUSED --secret was removed: a secret is never requested from the owner; .*dori report lane-a blocked --text/;
  for (const args of [
    ["request", "--text", "The deploy API key", "--reason", "Deploy", "--secret", "DEPLOY_KEY"],
    ["request", "--text", "The deploy API key", "--reason", "Deploy", "--secret", "DEPLOY_KEY", "--file", "~/.secrets/deploy-key"],
    ["progress", "--text", "x", "--secret", "DEPLOY_KEY"],
  ]) {
    const r = io();
    expect(await laneCliMain(["report", "lane-a", ...args], { env, connect: sock.connect, ...r.deps })).toBe(2);
    expect(r.err[0]).toMatch(secretRemoved);
  }
  const nonSecretFile = io();
  expect(await laneCliMain(["report", "lane-a", "request", "--text", "The signed keystore", "--reason", "Release", "--file", "~/.config/release.jks"], { env, connect: sock.connect, ...nonSecretFile.deps })).toBe(0);
  expect(parseRequestText(String(sock.requests[1]?.text))?.file).toBe("~/.config/release.jks");
  expect(sock.requests).toHaveLength(2);
});


test("pr create and pr status send a github request for the lane's own key and print the receipt", async () => {
  const receipt = { repo: "acme/app", number: 9, url: "https://github.com/acme/app/pull/9", head: "feat/x", headSha: "a".repeat(40), base: "dev" };
  const requests: object[] = [];
  const made = io();
  expect(await laneCliMain(["pr", "create", "--repo", "acme/app", "--head", "feat/x", "--base", "dev", "--title", "Add x", "--body-file", "/b.md"], {
    env, connect: scripted({ ok: true, result: receipt }, requests), ...made.deps,
    readFile: (path) => { if (path === "/b.md") return "The body\n"; throw new Error("ENOENT"); },
  })).toBe(0);
  expect(requests).toEqual([{ kind: "github", op: "pr-create", repo: "acme/app", head: "feat/x", base: "dev", title: "Add x", body: "The body\n", key: "lane-a", token: "tok-a" }]);
  expect(JSON.parse(made.out[0] as string)).toEqual(receipt);

  const status = { repo: "acme/app", number: 9, url: receipt.url, state: "OPEN", headSha: "a".repeat(40), checks: "pending" };
  const read = io();
  expect(await laneCliMain(["pr", "status", "--repo", "acme/app", "--head", "feat/x"], { env, connect: scripted({ ok: true, result: status }, requests), ...read.deps })).toBe(0);
  expect(requests.at(-1)).toEqual({ kind: "github", op: "pr-status", repo: "acme/app", head: "feat/x", key: "lane-a", token: "tok-a" });
  expect(JSON.parse(read.out[0] as string)).toEqual(status);

  const refused = io();
  expect(await laneCliMain(["pr", "status", "--repo", "acme/app", "--head", "feat/x"], {
    env, connect: scripted({ ok: false, code: "GITHUB_AUTH_REQUIRED", detail: "run gh auth login" }, requests), ...refused.deps,
  })).toBe(1);
  expect(refused.err).toEqual(["GITHUB_AUTH_REQUIRED run gh auth login"]);
});

test("a malformed pr command exits 2 with its usage and connects nowhere", async () => {
  let connects = 0;
  const counting: Connector = async () => { connects += 1; throw new Error("unused"); };
  const big = "x".repeat(60 * 1024 + 1);
  for (const args of [
    ["pr"],
    ["pr", "merge", "--repo", "acme/app", "--head", "feat/x"],
    ["pr", "create", "--repo", "acme/app", "--head", "feat/x"],
    ["pr", "create", "--repo", "acme", "--head", "feat/x", "--title", "t"],
    ["pr", "status", "--repo", "acme/app"],
    ["pr", "status", "--repo", "acme/app", "--head", "feat/x", "--title", "t"],
    ["pr", "status", "--repo", "acme/app", "--head", "feat/x", "--draft"],
    ["pr", "create", "--repo", "acme/app", "--head", "feat/x", "--title", "t", "--body-file", "/missing.md"],
    ["pr", "create", "--repo", "acme/app", "--head", "feat/x", "--title", "t", "--body-file", "/big.md"],
  ]) {
    const r = io();
    expect(await laneCliMain(args, {
      env, connect: counting, ...r.deps, readFile: (path) => { if (path === "/big.md") return big; throw new Error("ENOENT"); },
    })).toBe(2);
    expect(r.err.join("\n")).toMatch(/usage: dori pr|--body-file/);
  }
  expect(connects).toBe(0);
  const help = io();
  expect(await laneCliMain(["pr", "--help"], { env, connect: counting, ...help.deps })).toBe(0);
  expect(help.out[0]).toStartWith("usage: dori pr create");
  const credentialHelp = io();
  expect(await laneCliMain(["git-credential", "--help"], { env, connect: counting, ...credentialHelp.deps })).toBe(0);
  expect(credentialHelp.out[0]).toStartWith("usage: dori git-credential");
});

test("git-credential never gives a credential: get for github.com names the dori commands, anything else is silent", async () => {
  const connect: Connector = async () => { throw new Error("unused"); };
  const input = (host: string) => `protocol=https\r\nhost=${host}\r\npath=acme/app.git\r\n\r\n`;
  const said = io();
  expect(await laneCliMain(["git-credential", "get"], { env, connect, ...said.deps, readStdin: async () => input("GitHub.com"), cli: "/r/bin/dori" })).toBe(0);
  expect(said.out).toEqual([]);
  expect(said.err).toHaveLength(1);
  for (const text of ["/r/bin/dori git push", "/r/bin/dori git fetch", "--force-with-lease"]) expect(said.err[0]).toContain(text);
  for (const [action, host] of [["store", "github.com"], ["erase", "github.com"], ["fill", "github.com"], ["get", "gitlab.com"]] as const) {
    const r = io();
    expect(await laneCliMain(["git-credential", action], { env, connect, ...r.deps, readStdin: async () => input(host) })).toBe(0);
    expect(r).toMatchObject({ out: [], err: [] });
  }
});

/** Answers the lane CLI's git reads from `answers`, keyed by the arguments after `git`; anything else fails. */
const gitReads = (answers: Readonly<Record<string, string>>): Runner => async (argv) => {
  const out = answers[argv.slice(1).join(" ")];
  return out === undefined ? { code: 1, out: "", err: "" } : { code: 0, out, err: "" };
};
const TIP = "a".repeat(40);
const SEEN = "b".repeat(40);
const CHECKOUT = {
  "rev-parse --show-toplevel": "/w/app", "config --get remote.origin.url": "git@github.com:acme/app.git",
  "symbolic-ref --quiet --short HEAD": "feat/x", "rev-parse --verify --quiet HEAD": TIP,
};

test("git push and fetch take the repo, branch, commit and lease from the checkout, and flags override", async () => {
  const requests: object[] = [];
  const lane = async (args: string[], answers: Readonly<Record<string, string>> = CHECKOUT) => {
    const r = io();
    const code = await laneCliMain(["git", ...args], { env, connect: scripted({ ok: true, result: { repo: "acme/app" } }, requests), run: gitReads(answers), ...r.deps });
    return { code, ...r };
  };
  const sent = { kind: "github", repo: "acme/app", dir: "/w/app", key: "lane-a", token: "tok-a" };
  expect(await lane(["push"])).toMatchObject({ code: 0, out: ['{"repo":"acme/app"}'], err: [] });
  expect(requests.at(-1)).toEqual({ ...sent, op: "push", head: "feat/x", sha: TIP });
  await lane(["push", "--force-with-lease"], { ...CHECKOUT, "rev-parse --verify --quiet refs/remotes/origin/feat/x": SEEN });
  expect(requests.at(-1)).toEqual({ ...sent, op: "push", head: "feat/x", sha: TIP, lease: SEEN });
  await lane(["push", "--force-with-lease", "--repo", "acme/lib", "--head", "feat/y"]);
  expect(requests.at(-1)).toEqual({ ...sent, op: "push", repo: "acme/lib", head: "feat/y", sha: TIP, lease: "" });
  await lane(["fetch"]);
  expect(requests.at(-1)).toEqual({ ...sent, op: "fetch" });
  expect(requests).toHaveLength(4);
});

test("a git command that is malformed or names no repo or branch exits 2 and connects nowhere", async () => {
  const connect: Connector = async () => { throw new Error("unused"); };
  const { "symbolic-ref --quiet --short HEAD": _branch, ...detached } = CHECKOUT;
  for (const [args, answers, said] of [
    [["pull"], CHECKOUT, "usage: dori git"], [["push", "origin"], CHECKOUT, "usage: dori git"], [["push", "--force"], CHECKOUT, "usage: dori git"],
    [["fetch", "--head", "feat/x"], CHECKOUT, "usage: dori git"], [["push", "--repo", "acme"], CHECKOUT, "repo must be owner/name"],
    [["push"], {}, "not in a git checkout"], [["push"], detached, "--head <branch>"],
    [["fetch"], { ...CHECKOUT, "config --get remote.origin.url": "https://gitlab.com/acme/app.git" }, "--repo <owner/repo>"],
  ] as const) {
    const r = io();
    expect(await laneCliMain(["git", ...args], { env, connect, run: gitReads(answers), ...r.deps })).toBe(2);
    expect(r.err.join("\n")).toContain(said);
  }
});
