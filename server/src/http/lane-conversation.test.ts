import { afterEach, describe, expect, test } from "bun:test";

import {
  type LaneAnswerReply, type LaneAnswerRequest, laneAnswerPath, LANE_FILE_MAX_BYTES, laneFilesPath, LANE_SEND_TEXT_MAX, type LaneConversation, type LaneConversationReply, type LaneConversationRequest, laneMessagesPath,
  type LaneCommandsReply, type LaneDirReply, type LaneDirRequest, type LaneFileReply, type LaneFileRequest, type LaneSendReply, type LaneSendRequest, type LaneToolOutputReply,
  type LaneToolOutputRequest,
} from "../../../src/lib/lane-conversation.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import { conversation as readConversation } from "./lane-conversation.ts";
import type { LaneBridge } from "./lane-terminal.ts";

let servers: TestServer[] = [];

/** A bridge whose terminal and lifecycle calls are never made: only the conversation, the send and the answer reply. */
function bridge(
  conversation: LaneBridge["conversation"],
  send: LaneBridge["send"],
  answer: LaneBridge["answer"],
  dir: LaneBridge["dir"],
  toolOutput: LaneBridge["toolOutput"],
  file: LaneBridge["file"] = () => Promise.reject(new Error("not used by this test")),
  commands: LaneBridge["commands"] = () => Promise.reject(new Error("not used by this test")),
): LaneBridge {
  const unused = () => Promise.reject(new Error("not used by the conversation routes"));
  return { stage: unused, machines: unused, discard: unused, end: unused, ofTask: unused, terminal: unused, onEnded: () => () => {}, onOutput: () => () => {}, conversation, toolOutput, dir, commands, file, send, answer };
}

async function start(
  conversation?: LaneBridge["conversation"],
  send?: LaneBridge["send"],
  answer?: LaneBridge["answer"],
  dir?: LaneBridge["dir"],
  toolOutput?: LaneBridge["toolOutput"],
  file?: LaneBridge["file"],
  commands?: LaneBridge["commands"],
): Promise<TestServer> {
  const unused = () => Promise.reject(new Error("not used by this test"));
  const server = await startTestServer(
    conversation || send || answer || dir || toolOutput || file || commands
      ? { lanes: bridge(conversation ?? unused, send ?? unused, answer ?? unused, dir ?? unused, toolOutput ?? unused, file, commands) }
      : {},
  );
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});

const PATH = "/api/supervisor/lanes/ap-2730-1/conversation";

const conversation: LaneConversation = {
  entries: [
    { kind: "user", id: "u1", text: "start" },
    { kind: "tool", id: "t1", name: "bash", output: "ok" },
  ],
  more: false,
  state: "idle",
};

describe("lane folder", () => {
  const DIR = "/api/supervisor/lanes/ap-2730-1/dir";
  const dir = { entries: [{ name: "src", dir: true as const }, { name: "README.md" }], more: false };

  test("relays one folder to the web token, a read-only device, and a relayed caller", async () => {
    const seen: LaneDirRequest[] = [];
    const server = await start(undefined, undefined, undefined, async (request) => {
      seen.push(request);
      return { ok: true, dir };
    });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;

    for (const token of [WEB, reader]) {
      const answer = await server.fetch("GET", `${DIR}?path=src/lib`, { token });
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ ok: true, dir });
    }
    const relayed = await fetch(`${server.remoteUrl}${DIR}`, { headers: { authorization: `Bearer ${WEB}` } });
    expect(relayed.status).toBe(200);
    expect(seen).toEqual([
      { laneKey: "ap-2730-1", path: "src/lib" },
      { laneKey: "ap-2730-1", path: "src/lib" },
      { laneKey: "ap-2730-1", path: "" },
    ]);
  });

  test("refuses a path that is no folder path before it reaches the runner", async () => {
    let asked = 0;
    const server = await start(undefined, undefined, undefined, async () => { asked++; return { ok: true, dir }; });
    for (const path of ["../x", ".git", "a//b", "a/.hidden"]) {
      const answer = await server.fetch("GET", `${DIR}?path=${encodeURIComponent(path)}`, { token: WEB });
      expect(answer.status).toBe(400);
      expect(await answer.json()).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(asked).toBe(0);
  });

  test("answers 404 for a lane that is not open, 503 when the runner cannot read or the supervisor is down", async () => {
    let reply: LaneDirReply | Error = { ok: false, code: "not-found", error: "no open lane ap-2730-1" };
    const server = await start(undefined, undefined, undefined, async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const ask = async () => {
      const answer = await server.fetch("GET", DIR, { token: WEB });
      return { status: answer.status, body: await answer.json() };
    };
    expect(await ask()).toEqual({ status: 404, body: reply });
    reply = { ok: false, code: "unsupported", error: "the lane's runner cannot list folders" };
    expect(await ask()).toEqual({ status: 503, body: reply });
    reply = new Error("the supervisor is idle");
    expect(await ask()).toEqual({ status: 503, body: { ok: false, code: "unavailable", error: "the supervisor is idle" } });

    const without = await start();
    const answer = await without.fetch("GET", DIR, { token: WEB });
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({
      ok: false, code: "unavailable", error: "the Dori supervisor does not run in this server",
    });
  });
});

describe("lane commands", () => {
  const COMMANDS = "/api/supervisor/lanes/ap-2730-1/commands";
  const serve = (commands: LaneBridge["commands"]) =>
    start(undefined, undefined, undefined, undefined, undefined, undefined, commands);

  test("relays the lane's commands to whoever may watch the lane, and to nobody without a token", async () => {
    const seen: string[] = [];
    const commands = [{ name: "goal", description: "Set the goal" }, { name: "skill:review" }];
    const server = await serve(async ({ laneKey }) => { seen.push(laneKey); return { ok: true, commands }; });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    for (const token of [WEB, reader]) {
      const answer = await server.fetch("GET", COMMANDS, { token });
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ ok: true, commands });
    }
    expect((await server.fetch("GET", COMMANDS)).status).toBe(401);
    expect(seen).toEqual(["ap-2730-1", "ap-2730-1"]);
  });

  test("answers why there is no list", async () => {
    let reply: LaneCommandsReply | Error = { ok: false, code: "not-found", error: "No open lane ap-2730-1" };
    const server = await serve(async () => { if (reply instanceof Error) throw reply; return reply; });
    const ask = async () => {
      const answer = await server.fetch("GET", COMMANDS, { token: WEB });
      return { status: answer.status, body: await answer.json() };
    };
    expect(await ask()).toEqual({ status: 404, body: reply });
    reply = { ok: false, code: "no-bridge", error: "RUNNER_LANE_NO_BRIDGE ap-2730-1" };
    expect(await ask()).toEqual({ status: 503, body: reply });
    reply = new Error("the supervisor is idle");
    expect(await ask()).toEqual({ status: 503, body: { ok: false, code: "unavailable", error: "the supervisor is idle" } });
  });
});

describe("lane tool output", () => {
  const OUTPUT = "/api/supervisor/lanes/ap-2730-1/tool-output";
  const entry = "0123456789abcdef";
  const serve = (toolOutput: LaneBridge["toolOutput"]) => start(undefined, undefined, undefined, undefined, toolOutput);

  test("relays one call's output to a lane watcher, a read-only device too, and refuses anyone else", async () => {
    const seen: LaneToolOutputRequest[] = [];
    const server = await serve(async (request) => {
      seen.push(request);
      return { ok: true, output: "built", truncated: true };
    });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    const answer = await server.fetch("GET", `${OUTPUT}?entry=${entry}&line=42`, { token: reader });
    expect([answer.status, answer.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(await answer.json()).toEqual({ ok: true, output: "built", truncated: true });
    expect((await server.fetch("GET", `${OUTPUT}?entry=${entry}`, { token: WEB })).status).toBe(200);
    const session = "01a2532f-0000-4000-8000-000000000001";
    expect((await server.fetch("GET", `${OUTPUT}?entry=${entry}&session=${session}`, { token: WEB })).status).toBe(200);
    expect(seen).toEqual([
      { laneKey: "ap-2730-1", entry, line: 42 }, { laneKey: "ap-2730-1", entry }, { laneKey: "ap-2730-1", entry, session },
    ]);
    expect((await server.fetch("GET", `${OUTPUT}?entry=${entry}`, { token: AGENT })).status).toBe(401);
    for (const query of ["", "?entry=../x", `?entry=${entry}&line=-1`, `?entry=${entry}&session=../x`]) {
      expect((await server.fetch("GET", `${OUTPUT}${query}`, { token: WEB })).status).toBe(400);
    }
    expect(seen).toHaveLength(3);
  });

  test("answers 404 for a call the session does not hold, 503 when the runner cannot answer or the supervisor is down", async () => {
    let reply: LaneToolOutputReply | Error = { ok: false, code: "not-found", error: "no such call" };
    const server = await serve(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const ask = async (from = server) => {
      const answer = await from.fetch("GET", `${OUTPUT}?entry=${entry}`, { token: WEB });
      return { status: answer.status, body: await answer.json() };
    };
    expect(await ask()).toEqual({ status: 404, body: reply });
    reply = { ok: false, code: "unsupported", error: "an older runner" };
    expect(await ask()).toEqual({ status: 503, body: reply });
    reply = new Error("the supervisor is idle");
    expect(await ask()).toEqual({ status: 503, body: { ok: false, code: "unavailable", error: "the supervisor is idle" } });
    expect((await ask(await start())).status).toBe(503);
  });
});

describe("lane conversation", () => {
  test("asks for entries without tool outputs only for an app that asks", async () => {
    const seen: LaneConversationRequest[] = [];
    const server = await start(async (request) => {
      seen.push(request);
      return { ok: true, conversation };
    });
    for (const query of ["?outputs=ask", "?before=7&outputs=ask", "?after=3", ""]) await server.fetch("GET", `${PATH}${query}`, { token: WEB });
    expect(seen).toEqual([
      { laneKey: "ap-2730-1", outputOnDemand: true }, { laneKey: "ap-2730-1", before: 7, outputOnDemand: true },
      { laneKey: "ap-2730-1", after: 3 }, { laneKey: "ap-2730-1" },
    ]);
  });

  test("asks for all the lane's sessions only for an app that asks, and takes a visit only for a page of them", async () => {
    const seen: LaneConversationRequest[] = [];
    const server = await start(async (request) => {
      seen.push(request);
      return { ok: true, conversation };
    });
    for (const query of ["?sessions=all", "?before=7&visit=0&sessions=all"]) await server.fetch("GET", `${PATH}${query}`, { token: WEB });
    for (const query of ["?visit=0&sessions=all", "?before=7&visit=0", "?before=7&visit=-1&sessions=all"]) {
      expect((await server.fetch("GET", `${PATH}${query}`, { token: WEB })).status).toBe(400);
    }
    expect(seen).toEqual([
      { laneKey: "ap-2730-1", allSessions: true }, { laneKey: "ap-2730-1", before: 7, allSessions: true, visit: 0 },
    ]);
  });

  test("refuses a caller without the web token or a device token", async () => {
    const server = await start(async () => ({ ok: true, conversation }));
    expect((await server.fetch("GET", PATH)).status).toBe(401);
    expect((await server.fetch("GET", PATH, { token: AGENT })).status).toBe(401);
  });

  test("relays the lane's conversation to the web token, a read-only device, and a relayed caller", async () => {
    const seen: LaneConversationRequest[] = [];
    const server = await start(async (request) => {
      seen.push(request);
      return { ok: true, conversation };
    });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;

    for (const token of [WEB, reader]) {
      const answer = await server.fetch("GET", PATH, { token });
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ ok: true, conversation });
    }
    const relayed = await fetch(`${server.remoteUrl}${PATH}`, { headers: { authorization: `Bearer ${WEB}` } });
    expect(relayed.status).toBe(200);
    expect(seen).toEqual([{ laneKey: "ap-2730-1" }, { laneKey: "ap-2730-1" }, { laneKey: "ap-2730-1" }]);
  });

  test("passes the version the app holds on as after, and refuses one that is not a non-negative safe integer", async () => {
    const seen: LaneConversationRequest[] = [];
    const live: LaneConversation = { ...conversation, version: 13, live: "Writing" };
    const server = await start(async (request) => {
      seen.push(request);
      return { ok: true, conversation: live };
    });
    for (const after of ["12", "0"]) {
      const answer = await server.fetch("GET", `${PATH}?after=${after}`, { token: WEB });
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ ok: true, conversation: live });
    }
    expect(seen).toEqual([{ laneKey: "ap-2730-1", after: 12 }, { laneKey: "ap-2730-1", after: 0 }]);

    for (const after of ["-1", "1.5", "abc", "", "1e3", "9007199254740992", "12345678901234567"]) {
      const answer = await server.fetch("GET", `${PATH}?after=${after}`, { token: WEB });
      expect(answer.status).toBe(400);
      expect(await answer.json()).toEqual({ ok: false, code: "unavailable", error: "after is not a conversation version" });
    }
    expect(seen).toHaveLength(2);
  });

  test("passes the offset of the oldest entries the app holds on as before, and refuses one that is no offset or comes with after", async () => {
    const seen: LaneConversationRequest[] = [];
    const page: LaneConversation = { entries: [{ kind: "user", id: "u0", text: "earlier" }], more: true, older: 512, state: null };
    const server = await start(async (request) => {
      seen.push(request);
      return { ok: true, conversation: page };
    });
    for (const before of ["4096", "0"]) {
      const answer = await server.fetch("GET", `${PATH}?before=${before}`, { token: WEB });
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ ok: true, conversation: page });
    }
    expect(seen).toEqual([{ laneKey: "ap-2730-1", before: 4096 }, { laneKey: "ap-2730-1", before: 0 }]);

    for (const before of ["-1", "1.5", "abc", "", "1e3", "9007199254740992", "12345678901234567"]) {
      const answer = await server.fetch("GET", `${PATH}?before=${before}`, { token: WEB });
      expect(answer.status).toBe(400);
      expect(await answer.json()).toEqual({ ok: false, code: "unavailable", error: "before is not a conversation offset" });
    }
    const both = await server.fetch("GET", `${PATH}?after=3&before=4096`, { token: WEB });
    expect(both.status).toBe(400);
    expect(await both.json()).toEqual({ ok: false, code: "unavailable", error: "a read takes after or before, not both" });
    expect(seen).toHaveLength(2);
  });

  test("keeps only a read after a version open past the idle timeout: a page before an offset is answered at once", async () => {
    const never = () => Promise.reject(new Error("not used by this test"));
    const lanes = bridge(async () => ({ ok: true, conversation }), never, never, never, never);
    const held: string[] = [];
    for (const query of ["?after=3", "?before=4096", ""]) {
      const answer = await readConversation(lanes, "ap-2730-1", new Request(`http://core${PATH}${query}`), () => held.push(query));
      expect(answer.status).toBe(200);
    }
    expect(held).toEqual(["?after=3"]);
  });

  test("answers 404 for a lane that is not open, and 503 when the runner cannot read or the supervisor is down", async () => {
    let reply: LaneConversationReply | Error = { ok: false, code: "not-found", error: "no open lane ap-2730-1" };
    const server = await start(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const ask = async () => {
      const answer = await server.fetch("GET", PATH, { token: WEB });
      expect(answer.headers.get("cache-control")).toBe("no-store");
      return { status: answer.status, body: await answer.json() };
    };
    expect(await ask()).toEqual({ status: 404, body: reply });
    reply = { ok: false, code: "unsupported", error: "the runner is too old" };
    expect(await ask()).toEqual({ status: 503, body: reply });
    reply = { ok: false, code: "unavailable", error: "omo has no session in this lane" };
    expect(await ask()).toEqual({ status: 503, body: reply });
    reply = new Error("the supervisor is backoff");
    expect(await ask()).toEqual({ status: 503, body: { ok: false, code: "unavailable", error: "the supervisor is backoff" } });
  });

  test("answers 503 without a supervisor", async () => {
    const alone = await start();
    const answer = await alone.fetch("GET", PATH, { token: WEB });
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ ok: false, code: "unavailable", error: "the Dori supervisor does not run in this server" });
  });

  test("refuses a key that is no lane key without asking the supervisor", async () => {
    let asked = 0;
    const server = await start(async () => { asked++; return { ok: true, conversation }; });
    for (const key of ["a%20b", "%2E%2E%2Fx", "x".repeat(101), "k%00"]) {
      const answer = await server.fetch("GET", `/api/supervisor/lanes/${key}/conversation`, { token: WEB });
      expect(answer.status).toBe(400);
    }
    expect(asked).toBe(0);
  });
});

describe("lane message", () => {
  const SEND_PATH = laneMessagesPath("ap-2730-1");
  const post = (server: TestServer, token: string, body: string) =>
    server.fetch("POST", SEND_PATH, { token, body, headers: { "content-type": "application/json" } });

  test("relays the owner's text to the lane for the web token and a full device, as the supervisor answers", async () => {
    const seen: LaneSendRequest[] = [];
    const server = await start(undefined, async (request) => {
      seen.push(request);
      return { ok: true, delivery: "delivered" };
    });
    const full = (await signInDevice(server, { label: "Phone", scope: "full" })).body.token as string;
    for (const token of [WEB, full]) {
      const answer = await post(server, token, JSON.stringify({ text: "rebase onto dev,\n then push" }));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ ok: true, delivery: "delivered" });
    }
    expect(seen).toEqual([
      { laneKey: "ap-2730-1", text: "rebase onto dev,\n then push" },
      { laneKey: "ap-2730-1", text: "rebase onto dev,\n then push" },
    ]);
  });

  test("relays the app's client id of the text, and refuses one that is no client id with 400 invalid", async () => {
    const seen: LaneSendRequest[] = [];
    const server = await start(undefined, async (request) => {
      seen.push(request);
      return { ok: true, delivery: "delivered" };
    });
    const clientId = "0190a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
    expect((await post(server, WEB, JSON.stringify({ text: "hi", clientId }))).status).toBe(200);
    for (const bad of ["", "x".repeat(49), "a b", "../a", "a\n", 7, null]) {
      const answer = await post(server, WEB, JSON.stringify({ text: "hi", clientId: bad }));
      expect(answer.status).toBe(400);
      expect(await answer.json()).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(seen).toEqual([{ laneKey: "ap-2730-1", text: "hi", clientId }]);
  });

  test("refuses a read-only device and a caller without a token without asking the supervisor", async () => {
    let asked = 0;
    const server = await start(undefined, async () => { asked++; return { ok: true, delivery: "delivered" }; });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    expect((await post(server, reader, JSON.stringify({ text: "hi" }))).status).toBe(403);
    expect((await server.fetch("POST", SEND_PATH, { body: JSON.stringify({ text: "hi" }) })).status).toBe(401);
    expect(asked).toBe(0);
  });

  test("refuses an empty, overlong, or malformed text with 400 invalid and an oversized body with 413", async () => {
    let asked = 0;
    const server = await start(undefined, async () => { asked++; return { ok: true, delivery: "delivered" }; });
    for (const body of [JSON.stringify({ text: "  \n " }), JSON.stringify({ text: "x".repeat(LANE_SEND_TEXT_MAX + 1) }), "{", "[]", JSON.stringify({ text: 3 })]) {
      const answer = await post(server, WEB, body);
      expect(answer.status).toBe(400);
      expect(await answer.json()).toMatchObject({ ok: false, code: "invalid" });
    }
    const huge = await post(server, WEB, JSON.stringify({ text: "x".repeat(70 * 1024) }));
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({ ok: false, code: "invalid" });
    expect(asked).toBe(0);
  });

  test("answers each refusal with its status: asking and takeover 409, not-found 404, unavailable and no supervisor 503", async () => {
    let reply: LaneSendReply | Error = { ok: false, code: "asking", error: "LANE_SEND_REFUSED ap-2730-1: RUNNER_LANE_ASKING" };
    const server = await start(undefined, async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const ask = async () => {
      const answer = await post(server, WEB, JSON.stringify({ text: "hi" }));
      return { status: answer.status, body: await answer.json() };
    };
    expect(await ask()).toEqual({ status: 409, body: reply });
    reply = { ok: false, code: "takeover", error: "the owner took over this lane" };
    expect(await ask()).toEqual({ status: 409, body: reply });
    reply = { ok: false, code: "not-found", error: "No open lane ap-2730-1" };
    expect(await ask()).toEqual({ status: 404, body: reply });
    reply = new Error("the supervisor is backoff");
    expect(await ask()).toEqual({ status: 503, body: { ok: false, code: "unavailable", error: "the supervisor is backoff" } });

    const alone = await start();
    const answer = await post(alone, WEB, JSON.stringify({ text: "hi" }));
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ ok: false, code: "unavailable", error: "the Dori supervisor does not run in this server" });
  });
});

describe("lane file", () => {
  const post = (server: TestServer, token: string, body: Uint8Array<ArrayBuffer>, name = "my shot.png") =>
    fetch(`${server.url}${laneFilesPath("ws-1-0123456789", name)}`, { method: "POST", body, headers: { authorization: `Bearer ${token}` } });

  test("relays the owner's file byte for byte and answers its path, refusing a read-only device", async () => {
    const seen: LaneFileRequest[] = [];
    const server = await start(undefined, undefined, undefined, undefined, undefined, async (request) => {
      seen.push(request);
      return { ok: true, path: "/runner/briefs/ws-1.files/a0001/my_shot.png" };
    });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    const answer = await post(server, WEB, new Uint8Array([0, 255, 128]));
    expect([answer.status, await answer.json()]).toEqual([200, { ok: true, path: "/runner/briefs/ws-1.files/a0001/my_shot.png" }]);
    expect((await post(server, reader, new Uint8Array([1]))).status).toBe(403);
    expect(seen).toEqual([{ laneKey: "ws-1-0123456789", name: "my shot.png", base64: "AP+A" }]);
  });

  test("refuses an empty, unnamed or oversized file before it reaches the runner, and answers each refusal with its status", async () => {
    let reply: LaneFileReply = { ok: false, code: "unsupported", error: "the lane has a task" }, asked = 0;
    const server = await start(undefined, undefined, undefined, undefined, undefined, async () => { asked++; return reply; });
    expect((await post(server, WEB, new Uint8Array())).status).toBe(400);
    expect((await post(server, WEB, new Uint8Array([1]), " ")).status).toBe(400);
    expect((await post(server, WEB, new Uint8Array(LANE_FILE_MAX_BYTES + 1))).status).toBe(413);
    expect(asked).toBe(0);
    expect((await post(server, WEB, new Uint8Array(LANE_FILE_MAX_BYTES))).status).toBe(503);
    reply = { ok: false, code: "not-found", error: "no open lane" };
    expect((await post(server, WEB, new Uint8Array([1]))).status).toBe(404);
  });
});

describe("lane answer", () => {
  const ANSWER_PATH = laneAnswerPath("ap-2730-1");
  const post = (server: TestServer, token: string, body: string) =>
    server.fetch("POST", ANSWER_PATH, { token, body, headers: { "content-type": "application/json" } });

  test("relays an option or a text answer to the lane for the web token and a full device", async () => {
    const seen: LaneAnswerRequest[] = [];
    const server = await start(undefined, undefined, async (request) => {
      seen.push(request);
      return { ok: true };
    });
    const full = (await signInDevice(server, { label: "Phone", scope: "full" })).body.token as string;
    for (const token of [WEB, full]) {
      const answer = await post(server, token, JSON.stringify({ question: "q-1", option: 0 }));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ ok: true });
    }
    expect((await post(server, WEB, JSON.stringify({ question: "q-1", text: "  use dev  " }))).status).toBe(200);
    expect(seen).toEqual([
      { laneKey: "ap-2730-1", question: "q-1", option: 0 },
      { laneKey: "ap-2730-1", question: "q-1", option: 0 },
      { laneKey: "ap-2730-1", question: "q-1", text: "  use dev  " },
    ]);
  });

  test("refuses a read-only device and a caller without a token without asking the supervisor", async () => {
    let asked = 0;
    const server = await start(undefined, undefined, async () => { asked++; return { ok: true }; });
    const reader = (await signInDevice(server, { label: "Reader", scope: "read" })).body.token as string;
    const body = JSON.stringify({ question: "q-1", option: 0 });
    expect((await post(server, reader, body)).status).toBe(403);
    expect((await server.fetch("POST", ANSWER_PATH, { body })).status).toBe(401);
    expect(asked).toBe(0);
  });

  test("refuses a malformed answer with 400 invalid and an oversized body with 413", async () => {
    let asked = 0;
    const server = await start(undefined, undefined, async () => { asked++; return { ok: true }; });
    const bodies = [
      "{", "[]", JSON.stringify({ option: 0 }), JSON.stringify({ question: "", option: 0 }),
      JSON.stringify({ question: "q".repeat(65), option: 0 }), JSON.stringify({ question: 3, option: 0 }),
      JSON.stringify({ question: "q-1" }), JSON.stringify({ question: "q-1", option: 0, text: "x" }),
      JSON.stringify({ question: "q-1", option: -1 }), JSON.stringify({ question: "q-1", option: 1.5 }),
      JSON.stringify({ question: "q-1", option: 2 ** 53 }), JSON.stringify({ question: "q-1", option: "1" }),
      JSON.stringify({ question: "q-1", text: "  \n " }), JSON.stringify({ question: "q-1", text: 3 }),
      JSON.stringify({ question: "q-1", text: "x".repeat(LANE_SEND_TEXT_MAX + 1) }),
    ];
    for (const body of bodies) {
      const answer = await post(server, WEB, body);
      expect(answer.status).toBe(400);
      expect(await answer.json()).toMatchObject({ ok: false, code: "invalid" });
    }
    const huge = await post(server, WEB, JSON.stringify({ question: "q-1", text: "x".repeat(70 * 1024) }));
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({ ok: false, code: "invalid" });
    const badKey = await server.fetch("POST", laneAnswerPath("a b"), { token: WEB, body: JSON.stringify({ question: "q-1", option: 0 }) });
    expect(badKey.status).toBe(400);
    expect(asked).toBe(0);
  });

  test("answers each refusal with its status and 503 without a supervisor or when it fails", async () => {
    let reply: LaneAnswerReply | Error = { ok: false, code: "stale", error: "the prompt changed" };
    const server = await start(undefined, undefined, async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const ask = async () => {
      const answer = await post(server, WEB, JSON.stringify({ question: "q-1", option: 0 }));
      expect(answer.headers.get("cache-control")).toBe("no-store");
      return { status: answer.status, body: await answer.json() };
    };
    const expected = { stale: 409, takeover: 409, "not-found": 404, unsupported: 503, unavailable: 503, invalid: 400 } as const;
    for (const [code, status] of Object.entries(expected)) {
      reply = { ok: false, code: code as keyof typeof expected, error: `refused: ${code}` };
      expect(await ask()).toEqual({ status, body: reply });
    }
    reply = new Error("the supervisor is backoff");
    expect(await ask()).toEqual({ status: 503, body: { ok: false, code: "unavailable", error: "the supervisor is backoff" } });

    const alone = await start();
    const answer = await post(alone, WEB, JSON.stringify({ question: "q-1", option: 0 }));
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ ok: false, code: "unavailable", error: "the Dori supervisor does not run in this server" });
  });
});
