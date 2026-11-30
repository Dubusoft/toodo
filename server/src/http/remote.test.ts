import { describe, expect, test } from "bun:test";
import type { RemoteAccessView, RemoteOp } from "../../../src/lib/remote-access.ts";
import { deviceId } from "../domain/device.ts";
import { change, type RemoteBridge, state } from "./remote.ts";

const VIEW: RemoteAccessView = { state: "off", service: "https://toodo.dev" };

const bridge = () => {
  const ops: RemoteOp[] = [];
  const remote: RemoteBridge = {
    view: () => VIEW,
    change: async (op) => { ops.push(op); return { state: "starting", handle: "alice", service: VIEW.service }; },
    redeemGrant: async () => false,
    relayLink: async () => null,
  };
  return { ops, remote };
};

const post = (body: string) => new Request("http://127.0.0.1/api/remote", { method: "POST", body });
const device = { kind: "device", id: deviceId(1) } as const;

describe("/api/remote", () => {
  test("a server without the host has no remote access", async () => {
    expect(state(null).status).toBe(404);
    expect((await change(null, { kind: "shared" }, true, post('{"op":"connect"}'))).status).toBe(404);
  });

  test("a device through the relay cannot turn remote access on or off", async () => {
    const { ops, remote } = bridge();
    const reply = await change(remote, device, false, post('{"op":"disconnect"}'));
    expect(reply.status).toBe(403);
    expect(ops).toEqual([]);
  });

  test("a device on this machine, or the shared token from anywhere, makes the change", async () => {
    const { ops, remote } = bridge();
    expect((await change(remote, device, true, post('{"op":"connect"}'))).status).toBe(200);
    const shared = await change(remote, { kind: "shared" }, false, post('{"op":"forget"}'));
    expect(await shared.json()).toMatchObject({ state: "starting", handle: "alice" });
    expect(ops).toEqual(["connect", "forget"]);
  });

  test("anything but a known op is refused before the host sees it", async () => {
    const { ops, remote } = bridge();
    for (const body of ['{"op":"delete"}', "not json", "null"]) {
      expect((await change(remote, { kind: "shared" }, true, post(body))).status).toBe(422);
    }
    expect(ops).toEqual([]);
  });

  test("a change the service refuses answers 502 with its reason", async () => {
    const remote: RemoteBridge = { view: () => VIEW, change: () => Promise.reject(new Error("this handle is suspended")), redeemGrant: async () => false, relayLink: async () => null };
    const reply = await change(remote, { kind: "shared" }, true, post('{"op":"connect"}'));
    expect(reply.status).toBe(502);
    expect(await reply.json()).toMatchObject({ message: "this handle is suspended" });
  });
});
