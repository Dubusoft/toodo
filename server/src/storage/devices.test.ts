import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";

import { type Device, DeviceLabel, LAST_SEEN_PRECISION, SUPERSEDED_IDLE, deviceId } from "../domain/device.ts";
import {
  authenticateDevice,
  createDevice,
  listDevices,
  markDeviceSeen,
  retireSupersededDevices,
  revokeDevice,
} from "./devices.ts";
import { StorageError } from "./errors.ts";
import { queuedNativeRemovals, saveNativePushDevice } from "./push.ts";
import { openMemoryDatabase } from "./testing.ts";

const PHONE = "0000000000000000000000000000000000000000000000000000000000000001";
const LAPTOP = "0000000000000000000000000000000000000000000000000000000000000002";
const DAY = 86_400;

let db: Database;

beforeEach(() => {
  db = openMemoryDatabase();
});

function add(name: string, tokenHash: string, at = 1_000): Device {
  return createDevice(
    db,
    { label: DeviceLabel.parse(name), tokenHash, scope: "full", lifetimeDays: null },
    at,
  );
}

function active(tokenHash: string, at: number): Device | null {
  const auth = authenticateDevice(db, tokenHash, at);
  return auth.kind === "active" ? auth.device : null;
}

test("a device authenticates by its token hash until it is revoked", () => {
  const phone = add("Phone", PHONE);
  const laptop = add("Laptop", LAPTOP);
  expect([phone.createdAt, phone.lastSeenAt, phone.revokedAt]).toEqual([1_000, 1_000, null]);
  expect([phone.expiresAt, phone.scope]).toEqual([null, "full"]);

  expect(authenticateDevice(db, PHONE, 1_000)).toEqual({
    kind: "active",
    device: phone,
    seenIsStale: false,
  });
  expect(authenticateDevice(db, "f".repeat(64), 1_000)).toEqual({ kind: "unknown" });

  const revoked = revokeDevice(db, phone.id, 2_000);
  expect(revoked.revokedAt).toBe(2_000);
  expect(authenticateDevice(db, PHONE, 2_000)).toEqual({ kind: "unknown" });
  expect(active(LAPTOP, 2_000)?.id).toBe(laptop.id);

  expect(revokeDevice(db, phone.id, 3_000).revokedAt).toBe(2_000);
  expect(() => revokeDevice(db, deviceId(99), 3_000)).toThrow(
    new StorageError({ kind: "device_not_found", device: 99 }),
  );
});

test("a token stops working once its lifetime is over", () => {
  const phone = createDevice(
    db,
    { label: DeviceLabel.parse("Phone"), tokenHash: PHONE, scope: "read_only", lifetimeDays: 2 },
    1_000,
  );
  expect(phone.expiresAt).toBe(1_000 + 2 * DAY);
  expect(phone.scope).toBe("read_only");
  expect(listDevices(db)).toEqual([phone]);

  expect(active(PHONE, 1_000 + 2 * DAY - 1)?.id).toBe(phone.id);
  expect(authenticateDevice(db, PHONE, 1_000 + 2 * DAY)).toEqual({
    kind: "expired",
    device: phone,
  });
});

test("using a token moves its expiry to its lifetime after the use", () => {
  const phone = createDevice(
    db,
    { label: DeviceLabel.parse("Phone"), tokenHash: PHONE, scope: "read_only", lifetimeDays: 2 },
    1_000,
  );
  const used = 1_000 + DAY;
  markDeviceSeen(db, phone.id, used);
  expect(active(PHONE, used)).toMatchObject({ lastSeenAt: used, expiresAt: used + 2 * DAY, scope: "read_only" });

  // In use, it outlives the expiry it was registered with.
  expect(active(PHONE, 1_000 + 2 * DAY)?.id).toBe(phone.id);

  // Left unused for its lifetime, it expires, and a late request does not bring it back.
  expect(authenticateDevice(db, PHONE, used + 2 * DAY)).toMatchObject({ kind: "expired" });
  markDeviceSeen(db, phone.id, used + 2 * DAY);
  expect(listDevices(db)[0]).toMatchObject({ lastSeenAt: used, expiresAt: used + 2 * DAY });
});

test("seeing a token that never expires or a revoked one moves no expiry", () => {
  const phone = add("Phone", PHONE);
  markDeviceSeen(db, phone.id, 1_000 + DAY);
  expect(listDevices(db)[0]).toMatchObject({ lastSeenAt: 1_000 + DAY, expiresAt: null });

  const laptop = createDevice(
    db,
    { label: DeviceLabel.parse("Laptop"), tokenHash: LAPTOP, scope: "full", lifetimeDays: 2 },
    1_000,
  );
  revokeDevice(db, laptop.id, 2_000);
  markDeviceSeen(db, laptop.id, 1_000 + DAY);
  expect(listDevices(db)[1]).toMatchObject({ lastSeenAt: 1_000, expiresAt: 1_000 + 2 * DAY, revokedAt: 2_000 });
  expect(authenticateDevice(db, LAPTOP, 1_000 + DAY)).toEqual({ kind: "unknown" });
});

test("last seen moves only once it is stale", () => {
  const phone = add("Phone", PHONE);

  const fresh = 1_000 + LAST_SEEN_PRECISION - 1;
  expect(authenticateDevice(db, PHONE, fresh)).toMatchObject({ kind: "active", seenIsStale: false });
  markDeviceSeen(db, phone.id, fresh);
  expect(listDevices(db)[0]?.lastSeenAt).toBe(1_000);

  const stale = 1_000 + LAST_SEEN_PRECISION;
  expect(authenticateDevice(db, PHONE, stale)).toMatchObject({ kind: "active", seenIsStale: true });
  markDeviceSeen(db, phone.id, stale);
  const seen = active(PHONE, stale);
  expect(seen?.lastSeenAt).toBe(stale);
  expect(listDevices(db)).toEqual([seen as Device]);

  // A second request that saw the same stale time does not move it again.
  markDeviceSeen(db, phone.id, stale + 1);
  expect(listDevices(db)[0]?.lastSeenAt).toBe(stale);
});

test("devices are listed active first, then by last seen", () => {
  const phone = add("Phone", PHONE);
  const laptop = add("Laptop", LAPTOP, 1_100);
  const names = () => listDevices(db).map((device) => device.label.value);
  expect(names()).toEqual(["Laptop", "Phone"]);
  revokeDevice(db, laptop.id, 1_100);
  expect(names()).toEqual(["Phone", "Laptop"]);
  expect(listDevices(db)[0]?.id).toBe(phone.id);
});

test("signing in again under the same name reuses the device", () => {
  const phone = add("Phone", PHONE);
  const laptop = add("Laptop", LAPTOP);

  const again = createDevice(
    db,
    { label: DeviceLabel.parse("Phone"), tokenHash: "3".repeat(64), scope: "read_only", lifetimeDays: 1 },
    2_000,
  );
  expect(again.id).toBe(phone.id);
  expect([again.createdAt, again.lastSeenAt]).toEqual([1_000, 2_000]);
  expect([again.expiresAt, again.scope]).toEqual([2_000 + DAY, "read_only"]);
  expect(authenticateDevice(db, PHONE, 2_000)).toEqual({ kind: "unknown" });
  expect(active("3".repeat(64), 2_000)?.id).toBe(phone.id);
  expect(active(LAPTOP, 2_000)?.id).toBe(laptop.id);
  expect(listDevices(db)).toHaveLength(2);
  // Its uses go by the lifetime it signed in again with.
  markDeviceSeen(db, phone.id, 3_000);
  expect(active("3".repeat(64), 3_000)?.expiresAt).toBe(3_000 + DAY);

  // A revoked device stays revoked: signing in again under its name adds a device.
  revokeDevice(db, laptop.id, 2_000);
  const fresh = add("Laptop", "4".repeat(64), 2_000);
  expect(fresh.id).not.toBe(laptop.id);
  expect(listDevices(db)).toHaveLength(3);
});

test("signing in again revokes the other devices of that name", () => {
  // Devices registered before names were reused may share one.
  for (const [at, hash] of [
    [1_000, PHONE],
    [1_100, LAPTOP],
  ] as const) {
    db.run(
      `INSERT INTO devices (label, token_hash, created_at, last_seen_at, scope)
       VALUES ('Chrome on Windows', ?1, ?2, ?2, 'full')`,
      [hash, at],
    );
  }
  const newest = active(LAPTOP, 1_100);

  const again = add("Chrome on Windows", "3".repeat(64), 2_000);
  expect(newest?.id).toBe(again.id);
  expect(listDevices(db).map((device) => [device.id === again.id, device.revokedAt])).toEqual([
    [true, null],
    [false, 2_000],
  ]);
  expect(authenticateDevice(db, PHONE, 2_000)).toEqual({ kind: "unknown" });
});

test("browsers of one kind share a name and sign in again by their keys", () => {
  const browser = (browserKey: string | undefined, tokenHash: string, at: number, label = "Chrome on Windows") =>
    createDevice(
      db,
      { label: DeviceLabel.parse(label), tokenHash, scope: "full", lifetimeDays: null, ...(browserKey && { browserKey }) },
      at,
    );
  const home = browser("ez5v", PHONE, 1_000);
  const work = browser("k7qa", LAPTOP, 1_100);
  expect(work.id).not.toBe(home.id);

  // The same browser signing in again keeps its device and takes the name it brings.
  const again = browser("ez5v", "3".repeat(64), 2_000, "Windows의 Chrome");
  expect(again).toMatchObject({ id: home.id, label: DeviceLabel.parse("Windows의 Chrome"), createdAt: 1_000 });
  expect(active(LAPTOP, 2_000)?.id).toBe(work.id);

  // A sign-in by command under that name is another device and replaces none of them.
  const typed = browser(undefined, "4".repeat(64), 2_100);
  expect(typed.id).not.toBe(work.id);
  expect(listDevices(db).map((device) => [device.id, device.revokedAt])).toEqual([
    [typed.id, null],
    [home.id, null],
    [work.id, null],
  ]);
});

test("a token hash belongs to one device", () => {
  add("Phone", PHONE);
  expect(() => add("Other", PHONE)).toThrow(/UNIQUE constraint failed: devices.token_hash/);
  expect(listDevices(db)).toHaveLength(1);
});

test("signing in again drops the push subscription of the lost state", () => {
  const phone = add("Phone", PHONE);
  const subscribe = (deviceId: number) =>
    db.run(
      `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, created_at)
       VALUES (?, 'https://push.example/1', zeroblob(65), zeroblob(16), 1000)`,
      [deviceId],
    );
  const subscriptions = () =>
    db.query<{ n: number }, []>("SELECT count(*) AS n FROM push_subscriptions").get()?.n;
  subscribe(phone.id);

  add("Phone", LAPTOP, 2_000);
  expect(subscriptions()).toBe(0);

  subscribe(phone.id);
  revokeDevice(db, phone.id, 3_000);
  expect(subscriptions()).toBe(0);
});

function signIn(browserKey: string, tokenHash: string, at: number, lifetimeDays: number | null = 90): Device {
  return createDevice(
    db,
    { label: DeviceLabel.parse("Chrome"), tokenHash, scope: "full", lifetimeDays, browserKey },
    at,
  );
}

const TOKENS = ["a", "b", "c"].map((c) => c.repeat(64));
const SUPERSEDED_AT = 1_000 + 10 * DAY;

test("an idle device superseded by a newer sign-in is revoked", () => {
  const old = signIn("old", TOKENS[0]!, 1_000);
  const fresh = signIn("new", TOKENS[1]!, 2_000);
  expect(retireSupersededDevices(db, SUPERSEDED_AT)).toEqual([old.id]);
  const devices = listDevices(db);
  expect(devices.map((d) => [d.id, d.revokedAt])).toEqual([
    [fresh.id, null],
    [old.id, SUPERSEDED_AT],
  ]);
  expect(retireSupersededDevices(db, SUPERSEDED_AT + 1)).toEqual([]);
});

test("a device used after the newer sign-in is kept", () => {
  const old = signIn("old", TOKENS[0]!, 1_000);
  signIn("new", TOKENS[1]!, 2_000);
  markDeviceSeen(db, old.id, 3_000);
  expect(retireSupersededDevices(db, 3_000 + SUPERSEDED_IDLE - 1)).toEqual([]);
});

test("a superseded device idle for less than seven days is kept", () => {
  signIn("old", TOKENS[0]!, 1_000);
  signIn("new", TOKENS[1]!, 2_000);
  expect(retireSupersededDevices(db, 1_000 + SUPERSEDED_IDLE - 1)).toEqual([]);
});

test("a device registered to never expire is kept", () => {
  signIn("old", TOKENS[0]!, 1_000, null);
  signIn("new", TOKENS[1]!, 2_000);
  expect(retireSupersededDevices(db, SUPERSEDED_AT)).toEqual([]);
});

test("a device whose only namesake is revoked is kept", () => {
  signIn("old", TOKENS[0]!, 1_000);
  const fresh = signIn("new", TOKENS[1]!, 2_000);
  revokeDevice(db, fresh.id, 3_000);
  expect(retireSupersededDevices(db, SUPERSEDED_AT)).toEqual([]);
});

test("revoking a superseded device drops its push subscription", () => {
  const old = signIn("old", TOKENS[0]!, 1_000);
  signIn("new", TOKENS[1]!, 2_000);
  db.run(
    `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, created_at)
     VALUES (?, 'https://push.example/1', zeroblob(65), zeroblob(16), 1000)`,
    [old.id],
  );
  retireSupersededDevices(db, SUPERSEDED_AT);
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM push_subscriptions").get()?.n).toBe(0);
});

test("revoking, superseding and signing in again queue the app's handle for removal", () => {
  const register = (device: Device, handle: string) =>
    saveNativePushDevice(db, device.id, { platform: "apns", handle, publicKey: new Uint8Array(32), clears: false }, 1_000);
  register(signIn("old", TOKENS[0]!, 1_000), "superseded".padEnd(22, "0"));
  const fresh = signIn("new", TOKENS[1]!, 2_000);
  retireSupersededDevices(db, SUPERSEDED_AT);
  expect(queuedNativeRemovals(db)).toEqual(["superseded".padEnd(22, "0")]);

  register(fresh, "signed-in-again".padEnd(22, "0"));
  signIn("new", TOKENS[2]!, SUPERSEDED_AT + 1);
  register(fresh, "revoked".padEnd(22, "0"));
  revokeDevice(db, fresh.id, SUPERSEDED_AT + 2);
  expect(queuedNativeRemovals(db)).toEqual(
    ["superseded", "signed-in-again", "revoked"].map((name) => name.padEnd(22, "0")),
  );
});

test("every superseded device is revoked and its id returned", () => {
  const first = signIn("one", TOKENS[0]!, 1_000);
  const second = signIn("two", TOKENS[1]!, 2_000);
  signIn("three", TOKENS[2]!, 3_000);
  expect(retireSupersededDevices(db, SUPERSEDED_AT)).toEqual([first.id, second.id]);
});
