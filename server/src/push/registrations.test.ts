import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";

import type { DeviceId } from "../domain/device.ts";
import {
  activePushTargets,
  deleteNativePushDevice,
  nativePushDevice,
  queuedNativeRemovals,
  saveNativePushDevice,
} from "../storage/push.ts";
import { openMemoryDatabase } from "../storage/testing.ts";
import type { Gateway } from "./gateway.ts";
import { NativeRegistrations } from "./registrations.ts";
import { AppDevice, FakeGateway, NOW, registered, testGateway } from "./testing.ts";

const FAILED = "toodo-server: cannot delete a device at the push gateway, will try again: ";

let db: Database;
let fake: FakeGateway;
let gateway: Gateway;
let registrations: NativeRegistrations;
let logged: Mock<typeof console.error>;

beforeEach(async () => {
  db = openMemoryDatabase();
  fake = new FakeGateway();
  gateway = await testGateway(fake);
  registrations = new NativeRegistrations(db, gateway);
  logged = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  logged.mockRestore();
});

/** Registers a new device's app with the token `token`, here and at the gateway. */
async function phone(token: string): Promise<DeviceId> {
  const handle = await gateway.register({ platform: "fcm", token });
  registered(db, token, handle);
  return activePushTargets(db, NOW).find((target) => target.kind !== "web" && target.handle === handle)!.device;
}

/** Forgets the devices' apps, which queues their handles; resolves with the handles in the queue's order. */
function giveUp(...devices: DeviceId[]): string[] {
  for (const device of devices) deleteNativePushDevice(db, device, NOW);
  return queuedNativeRemovals(db);
}

const deletions = () => fake.requests.filter((request) => request.method === "DELETE").map((request) => request.path);
const failures = () => logged.mock.calls.map(([message]) => message);

test("queued handles are deleted at the gateway and leave the queue", async () => {
  expect(giveUp(await phone("a"), await phone("b"))).toHaveLength(2);
  registrations.flush();
  // The pass that waits covers this flush too.
  registrations.flush();
  await registrations.idle();
  expect(fake.handles.size).toBe(0);
  expect(deletions()).toHaveLength(2);
  expect(queuedNativeRemovals(db)).toEqual([]);
  expect(failures()).toEqual([]);
});

test("an unreachable gateway ends the pass, and the next flush deletes the handles", async () => {
  const handles = giveUp(await phone("a"), await phone("b"));
  fake.deleteStatuses.push(0);
  registrations.flush();
  await registrations.idle();
  expect(deletions()).toHaveLength(1);
  expect(queuedNativeRemovals(db)).toEqual(handles);
  expect(failures()).toEqual([`${FAILED}connection refused`]);

  registrations.flush();
  await registrations.idle();
  expect(fake.handles.size).toBe(0);
  expect(queuedNativeRemovals(db)).toEqual([]);
});

test("a refused deletion stays queued and does not stop the others", async () => {
  const [refused] = giveUp(await phone("a"), await phone("b"));
  fake.deleteStatuses.push(500);
  registrations.flush();
  await registrations.idle();
  expect(queuedNativeRemovals(db)).toEqual([refused!]);
  expect([...fake.handles.values()]).toEqual([refused!]);
  expect(failures()).toEqual([`${FAILED}the push gateway refused the request (500): provider`]);
});

test("a registration keeps the handle whose removal was pending", async () => {
  const device = await phone("a");
  const [handle] = giveUp(device);
  const answered = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const registering = registrations.register(async () => {
    const again = await gateway.register({ platform: "fcm", token: "a" });
    answered.resolve();
    await save.promise;
    saveNativePushDevice(db, device, { platform: "fcm", handle: again, publicKey: new AppDevice().publicKey, clears: false }, NOW);
    return again;
  });
  await answered.promise;
  registrations.flush();
  save.resolve();
  expect(await registering).toBe(handle!);
  await registrations.idle();
  expect(deletions()).toEqual([]);
  expect(fake.handles.get("a")).toBe(handle!);
  expect(nativePushDevice(db, device)?.handle).toBe(handle!);
});

test("a failed registration reaches its caller and lets later removals run", async () => {
  giveUp(await phone("a"));
  const failing = registrations.register(() => Promise.reject(new Error("no answer")));
  registrations.flush();
  await expect(failing).rejects.toThrow("no answer");
  await registrations.idle();
  expect(queuedNativeRemovals(db)).toEqual([]);
});

test("closing aborts a hanging deletion, keeps its handle queued, and starts no more", async () => {
  const handles = giveUp(await phone("a"), await phone("b"));
  const asked = Promise.withResolvers<void>();
  fake.beforeDelete = () => {
    asked.resolve();
    return new Promise(() => {});
  };
  registrations.flush();
  await asked.promise;
  registrations.flush();
  await registrations.close();
  registrations.flush();
  await registrations.idle();
  expect(deletions()).toHaveLength(1);
  expect(queuedNativeRemovals(db)).toEqual(handles);
  expect(failures()).toEqual([]);
});

test("a database error is logged, and nothing is asked of the gateway while it is off", async () => {
  giveUp(await phone("a"));
  const off = new NativeRegistrations(db, null);
  off.flush();
  await off.idle();
  expect(queuedNativeRemovals(db)).toHaveLength(1);

  db.close();
  registrations.flush();
  await registrations.idle();
  expect(failures()).toEqual([expect.stringContaining(FAILED)]);
  expect(deletions()).toEqual([]);
});
