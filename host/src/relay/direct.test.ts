import { afterEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { generateKeyPair } from "../../../src/lib/relay/noise.ts";
import { connectSession, hostIdentity, SessionClosed } from "../../../src/lib/relay/session.ts";
import { hostIdOf } from "../../../src/lib/relay/wire.ts";
import { DirectListener, type DirectOptions } from "./direct.ts";
import type { Forward } from "./uplink.ts";

const listeners: DirectListener[] = [];
afterEach(() => {
  for (const listener of listeners.splice(0)) listener.setOn(false);
});

/** A listener on `listen` with a fresh host key; its log lines are kept. */
const start = async (forward: Forward, listen: DirectOptions["listen"] = { hostname: "127.0.0.1", port: 0 }) => {
  const signSecret = ed25519.utils.randomSecretKey();
  const hostId = await hostIdOf(ed25519.getPublicKey(signSecret));
  const lines: string[] = [];
  const listener = new DirectListener({
    listen,
    hostId,
    identity: hostIdentity(hostId, signSecret, generateKeyPair()),
    forward,
    log: (line) => { lines.push(line); },
  });
  listeners.push(listener);
  listener.setOn(true);
  const state = listener.state;
  if (state.state !== "on") throw new Error(`the listener did not start: ${JSON.stringify(state)}`);
  return { listener, hostId, lines, endpoint: state.endpoints[0]!, port: Number(state.listen.split(":").pop()) };
};

/** Answers with what reached the core: the request and the peer's address. */
const echo: Forward = async (head, _body, _signal, source) => Response.json({ method: head.method, path: head.path, source });

describe("DirectListener", () => {
  test("serves an end-to-end session a client opens as it would through the relay", async () => {
    const { hostId, endpoint, lines } = await start(echo);
    const session = await connectSession({ relay: endpoint, hostId });
    try {
      const reply = await session.fetch({ path: "/api/rpc?x=1" });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ method: "GET", path: "/api/rpc?x=1", source: "127.0.0.1" });
    } finally {
      session.close();
    }
    expect(lines[0]).toMatch(/^HOST_DIRECT_ON 127\.0\.0\.1:\d+ ws:\/\/127\.0\.0\.1:\d+$/);
  });

  test("refuses a path other than this host's session path", async () => {
    const { endpoint, port } = await start(echo);
    expect((await fetch(`http://127.0.0.1:${port}/v1/client/aaaaaaaaaaaaaaaaaaaaaaaaaa`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    await expect(connectSession({ relay: endpoint, hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa" })).rejects.toBeInstanceOf(SessionClosed);
  });

  test("turning off closes the open sessions and aborts their requests", async () => {
    let aborted!: () => void;
    const abortedOnHost = new Promise<void>((resolve) => { aborted = resolve; });
    let reached!: () => void;
    const reachedHost = new Promise<void>((resolve) => { reached = resolve; });
    const { listener, hostId, endpoint, lines } = await start((_head, _body, signal) => new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => { aborted(); reject(signal.reason); });
      reached();
    }));
    const session = await connectSession({ relay: endpoint, hostId });
    const pending = session.fetch({ path: "/api/events" });
    await reachedHost;
    listener.setOn(false);
    await expect(pending).rejects.toBeInstanceOf(SessionClosed);
    await abortedOnHost;
    expect(listener.state).toEqual({ state: "off" });
    expect(lines.at(-1)).toBe("HOST_DIRECT_OFF");
  });

  test("a wildcard listen lists loopback first, then this machine's private IPv4 addresses", async () => {
    const { listener, port } = await start(echo, { hostname: "0.0.0.0", port: 0 });
    const state = listener.state;
    expect(state).toMatchObject({ state: "on", listen: `0.0.0.0:${port}` });
    const endpoints = state.state === "on" ? state.endpoints : [];
    expect(endpoints[0]).toBe(`ws://127.0.0.1:${port}`);
    for (const url of endpoints.slice(1)) expect(url).toMatch(new RegExp(`^ws://(10|172|192|169|100)\\.[\\d.]+:${port}$`));
  });

  test("a port in use is reported as failed rather than thrown", async () => {
    const { port } = await start(echo);
    const lines: string[] = [];
    const second = new DirectListener({
      listen: { hostname: "127.0.0.1", port },
      hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
      identity: hostIdentity("aaaaaaaaaaaaaaaaaaaaaaaaaa", ed25519.utils.randomSecretKey(), generateKeyPair()),
      forward: echo,
      log: (line) => { lines.push(line); },
    });
    second.setOn(true);
    expect(second.state.state).toBe("failed");
    expect(lines[0]).toStartWith("HOST_DIRECT_FAILED ");
  });
});
