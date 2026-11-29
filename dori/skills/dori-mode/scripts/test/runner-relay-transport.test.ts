import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, test } from "bun:test";
import { generateKeyPair } from "../../../../../src/lib/relay/noise.ts";
import { ClientSession, HostSession, hostIdentity, type Link, type SessionHandler } from "../../../../../src/lib/relay/session.ts";
import { hostIdOf } from "../../../../../src/lib/relay/wire.ts";
import { MAX_FRAME_BYTES } from "../src/runner/protocol.ts";
import { connectRelay, parseRelayEndpoint, RELAY_LINK_PATH, relayListener } from "../src/runner/relay-transport.ts";
import type { Transport } from "../src/runner/transport.ts";
import { acceptOne, isRunnerEndpoint } from "../src/runner/ws-transport.ts";

const HOST = "abcdefghijklmnopqrstuvwxya";

const nextLine = (transport: Transport): Promise<string> =>
  new Promise((resolve) => {
    const off = transport.onLine((line) => { off(); resolve(line); });
  });

const closed = (transport: Transport): Promise<string> =>
  new Promise((resolve) => { transport.onClose(resolve); });

/** A relay session to a host that answers with `handler`, joined in memory the way the relay joins them. */
const sessionTo = (forward: ReturnType<typeof relayListener>["forward"]) => async (): Promise<ClientSession> => {
  const handler: SessionHandler = (head, body, signal) => forward(head, body, signal, "");
  const signSecret = ed25519.utils.randomSecretKey();
  const hostId = await hostIdOf(ed25519.getPublicKey(signSecret));
  let client!: ClientSession;
  let host!: HostSession;
  const later = (task: () => void) => { setTimeout(task, 0); };
  const clientLink: Link = {
    sendData: (message) => later(() => host.receiveData(message)),
    sendAck: (total) => later(() => host.receiveAck(total)),
    close: (code, reason) => later(() => host.receiveClose(code, reason)),
  };
  const hostLink: Link = {
    sendData: (message) => later(() => client.receiveData(message)),
    sendAck: (total) => later(() => client.receiveAck(total)),
    close: (code, reason) => later(() => client.receiveClose(code, reason)),
  };
  host = new HostSession(hostLink, hostIdentity(hostId, signSecret, generateKeyPair()), handler);
  client = new ClientSession(clientLink, hostId);
  await client.handshake();
  return client;
};

describe("relay endpoints", () => {
  const table: Array<[string, { hostId: string; relay: string } | undefined]> = [
    [`relay:${HOST}`, { hostId: HOST, relay: "wss://relay.toodo.dev" }],
    [`relay:${HOST}@ws://127.0.0.1:8787`, { hostId: HOST, relay: "ws://127.0.0.1:8787" }],
    [`relay:${HOST}@https://relay.toodo.dev`, undefined],
    [`relay:${HOST}@wss://relay.toodo.dev/v1`, undefined],
    ["relay:abcdefghijklmnopqrstuvwxyb", undefined],
    [`relay:${HOST}@wss://a@wss://b`, undefined],
    [HOST, undefined],
  ];
  for (const [input, expected] of table) test(`${input} parses to ${JSON.stringify(expected)}`, () => expect(parseRelayEndpoint(input)).toEqual(expected));

  test("the endpoints file takes a private address or a relay host id, nothing else", () => {
    expect([`relay:${HOST}`, "100.101.1.2:7411", "8.8.8.8:7411", "relay:nope"].map(isRunnerEndpoint)).toEqual([true, true, false, false]);
  });
});

describe("the runner link over a relay session", () => {
  test("carries lines both ways, refuses a second link while one is open, and ends on either side's close", async () => {
    const listener = relayListener();
    const accepting = acceptOne(listener);
    const open = sessionTo(listener.forward);
    try {
      const supervisor = await connectRelay(`relay:${HOST}`, open);
      const runner = await accepting.connect();
      supervisor.send('{"type":"hello"}\n');
      expect(await nextLine(runner)).toBe('{"type":"hello"}');
      const burst = Array.from({ length: 200 }, (_, i) => `{"seq":${i},"pad":"${"x".repeat(2000)}"}`);
      const received: string[] = [];
      const all = new Promise<void>((resolve) => {
        supervisor.onLine((line) => { received.push(line); if (received.length === burst.length) resolve(); });
      });
      for (const line of burst) {
        runner.send(line);
        await runner.drained?.();
      }
      await all;
      expect(received).toEqual(burst);

      const second = await connectRelay(`relay:${HOST}`, open);
      expect(await closed(second)).toBe("peer closed");

      const supervisorClosed = closed(supervisor);
      runner.close("runner stopping");
      expect(await supervisorClosed).toBe("peer closed");

      const again = await connectRelay(`relay:${HOST}`, open);
      const runnerAgain = await accepting.connect();
      const runnerClosed = closed(runnerAgain);
      again.close("supervisor stopping");
      // The runner sees its request body end or the session end, whichever arrives first.
      expect(await runnerClosed).toMatch(/^(peer closed|the relay session ended)$/);
      expect(runnerAgain.open).toBe(false);
    } finally {
      accepting.close();
    }
  });

  test("a frame over the protocol limit is refused before it leaves", async () => {
    const listener = relayListener();
    const accepting = acceptOne(listener);
    try {
      const supervisor = await connectRelay(`relay:${HOST}`, sessionTo(listener.forward));
      expect(() => supervisor.send("x".repeat(MAX_FRAME_BYTES + 1))).toThrow(`frame over ${MAX_FRAME_BYTES} bytes`);
      supervisor.close();
    } finally {
      accepting.close();
    }
  });

  test("a host that does not serve the runner link fails the dial with its status", async () => {
    const listener = relayListener();
    const elsewhere: typeof listener.forward = (head, body, signal, source) =>
      listener.forward({ ...head, path: `${RELAY_LINK_PATH}/other` }, body, signal, source);
    await expect(connectRelay(`relay:${HOST}`, sessionTo(elsewhere))).rejects.toThrow("the runner answered HTTP 404");
    await expect(connectRelay("relay:nope")).rejects.toThrow("RUNNER_CONNECT_FAILED relay:nope is not relay:<hostId>");
  });
});
