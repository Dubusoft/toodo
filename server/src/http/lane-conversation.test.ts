import { afterEach, describe, expect, test } from "bun:test";

import {
  LANE_SEND_TEXT_MAX, type LaneConversation, type LaneConversationReply, type LaneConversationRequest, laneMessagesPath,
  type LaneSendReply, type LaneSendRequest,
} from "../../../src/lib/lane-conversation.ts";
import { AGENT, signInDevice, startTestServer, type TestServer, WEB } from "./http-fixtures.ts";
import type { LaneBridge } from "./lane-terminal.ts";

let servers: TestServer[] = [];

/** A bridge whose terminal and lifecycle calls are never made: only the conversation and the send answer. */
function bridge(conversation: LaneBridge["conversation"], send: LaneBridge["send"]): LaneBridge {
  const unused = () => Promise.reject(new Error("not used by the conversation routes"));
  return { stage: unused, discard: unused, end: unused, terminal: unused, onEnded: () => () => {}, onOutput: () => () => {}, conversation, send };
}

async function start(conversation?: LaneBridge["conversation"], send?: LaneBridge["send"]): Promise<TestServer> {
  const unused = () => Promise.reject(new Error("not used by this test"));
  const server = await startTestServer(conversation || send ? { lanes: bridge(conversation ?? unused, send ?? unused) } : {});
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

describe("lane conversation", () => {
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
