// Where devices receive notifications, and their notification settings: the Web Push
// subscription of a browser, or the push gateway registration of the iOS or Android app
// (`native_push_devices`). A device has one or the other: saving one deletes the other and
// carries its settings over, as a device that moved from the web app to the app (or back)
// keeps what it chose. A gateway handle the server gives up is queued in `native_push_removals`
// until the gateway has deleted it. Functions that act at a time take it (`at`, Unix seconds)
// from the caller.

import type { Database } from "bun:sqlite";

import { type DeviceId, deviceId } from "../domain/device.ts";
import type { NativePlatform } from "../../../src/lib/push-gateway/wire.ts";
import {
  DEFAULT_PUSH_SETTINGS,
  NATIVE_KEY_LEN,
  type NativePushDevice,
  PushEndpoint,
  type PushFailure,
  type PushSettings,
  type PushSubscription,
  PushSubscriptionError,
  type PushTarget,
  type SubscriptionKeys,
  subscriptionKeys,
} from "../domain/push.ts";
import { StorageError } from "./errors.ts";

const COLUMNS =
  "device_id, endpoint, p256dh, auth, completion, created_at, last_failure, last_failure_at, messages, important, started, finished";

/** The settings and last failure columns both tables share. */
interface TargetRow {
  completion: number;
  messages: number;
  important: number;
  started: number;
  finished: number;
  last_failure: string | null;
  last_failure_at: number | null;
}

interface SubscriptionRow extends TargetRow {
  device_id: number;
  endpoint: string;
  p256dh: Uint8Array;
  auth: Uint8Array;
  created_at: number;
}

function settingsOf(row: TargetRow): PushSettings {
  return {
    important: row.important !== 0,
    messages: row.messages !== 0,
    started: row.started !== 0,
    completion: row.completion !== 0,
    finished: row.finished !== 0,
  };
}

function lastFailureOf(row: TargetRow): PushFailure | null {
  return row.last_failure !== null && row.last_failure_at !== null
    ? { message: row.last_failure, at: row.last_failure_at }
    : null;
}

/** The settings columns' values in the order `completion, messages, important, started, finished`. */
function settingsValues(settings: PushSettings): number[] {
  return [settings.completion, settings.messages, settings.important, settings.started, settings.finished].map(
    (on) => (on ? 1 : 0),
  );
}

/** Refuses a device that does not exist or was revoked. */
function checkActive(db: Database, device: DeviceId): void {
  const row = db
    .query<{ active: number }, [number]>("SELECT revoked_at IS NULL AS active FROM devices WHERE id = ?1")
    .get(device);
  if (row === null || row.active === 0) {
    throw new StorageError({ kind: "device_not_found", device });
  }
}

function subscription(row: SubscriptionRow): PushSubscription {
  let endpoint: PushEndpoint;
  let keys: SubscriptionKeys;
  try {
    endpoint = PushEndpoint.parse(row.endpoint);
    keys = subscriptionKeys(row.p256dh, row.auth);
  } catch (error) {
    if (error instanceof PushSubscriptionError) {
      throw new StorageError({ kind: "invalid_data", reason: error.message });
    }
    throw error;
  }
  return {
    kind: "web",
    device: deviceId(row.device_id),
    endpoint,
    keys,
    settings: settingsOf(row),
    createdAt: row.created_at,
    lastFailure: lastFailureOf(row),
  };
}

function find(db: Database, device: DeviceId): PushSubscription | null {
  const row = db
    .query<SubscriptionRow, [number]>(`SELECT ${COLUMNS} FROM push_subscriptions WHERE device_id = ?1`)
    .get(device);
  return row === null ? null : subscription(row);
}

function found(db: Database, device: DeviceId): PushSubscription {
  const saved = find(db, device);
  if (saved === null) {
    throw new StorageError({ kind: "push_subscription_not_found", device });
  }
  return saved;
}

const NATIVE_COLUMNS =
  "device_id, platform, handle, public_key, clears, created_at, last_failure, last_failure_at, completion, messages, important, started, finished";

interface NativeRow extends TargetRow {
  device_id: number;
  platform: string;
  handle: string;
  public_key: Uint8Array;
  clears: number;
  created_at: number;
}

function nativeDevice(row: NativeRow): NativePushDevice {
  if (row.platform !== "apns" && row.platform !== "fcm") {
    throw new StorageError({ kind: "invalid_data", reason: `native push platform ${row.platform} is not apns or fcm` });
  }
  if (row.public_key.length !== NATIVE_KEY_LEN) {
    throw new StorageError({ kind: "invalid_data", reason: `native push key must be ${NATIVE_KEY_LEN} bytes` });
  }
  return {
    kind: "native",
    device: deviceId(row.device_id),
    platform: row.platform,
    handle: row.handle,
    publicKey: Uint8Array.from(row.public_key),
    clears: row.clears !== 0,
    settings: settingsOf(row),
    createdAt: row.created_at,
    lastFailure: lastFailureOf(row),
  };
}

function findNative(db: Database, device: DeviceId): NativePushDevice | null {
  const row = db
    .query<NativeRow, [number]>(`SELECT ${NATIVE_COLUMNS} FROM native_push_devices WHERE device_id = ?1`)
    .get(device);
  return row === null ? null : nativeDevice(row);
}

/** What a device subscribes with: its push service URL and its keys. */
export interface NewPushSubscription {
  endpoint: PushEndpoint;
  keys: SubscriptionKeys;
}

/**
 * Subscribes the device at `at`, replacing its earlier subscription but keeping its
 * settings. An endpoint another device had (the same browser signed in again as a new
 * device) moves to this one.
 */
export function savePushSubscription(
  db: Database,
  device: DeviceId,
  created: NewPushSubscription,
  at: number,
): PushSubscription {
  return db.transaction(() => {
    checkActive(db, device);
    db.run("DELETE FROM push_subscriptions WHERE endpoint = ?1 AND device_id <> ?2", [
      created.endpoint.url,
      device,
    ]);
    const settings = findNative(db, device)?.settings ?? DEFAULT_PUSH_SETTINGS;
    db.run(
      `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, created_at,
           completion, messages, important, started, finished)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT (device_id) DO UPDATE SET endpoint = excluded.endpoint,
           p256dh = excluded.p256dh, auth = excluded.auth,
           created_at = excluded.created_at,
           last_failure = NULL, last_failure_at = NULL`,
      [device, created.endpoint.url, created.keys.p256dh, created.keys.auth, at, ...settingsValues(settings)],
    );
    deleteNativePushDevice(db, device, at);
    return found(db, device);
  })();
}

export function pushSubscription(db: Database, device: DeviceId): PushSubscription | null {
  return find(db, device);
}

/** What the app registers with: its platform, the gateway's handle of its token, its key, and whether it
 * handles the signal that clears a notification. */
export interface NewNativePushDevice {
  platform: NativePlatform;
  handle: string;
  publicKey: Uint8Array;
  clears: boolean;
}

/**
 * Registers the device's app at `at`, replacing its earlier registration but keeping its
 * settings, and deletes its Web Push subscription, whose settings a first registration takes
 * over. A handle another device had (the same app signed in again as a new device) moves to
 * this one. A different handle the device had is queued for removal, and a queued removal of
 * the new one is cancelled: the gateway gives a token the same handle again, so that removal
 * would delete this registration.
 */
export function saveNativePushDevice(
  db: Database,
  device: DeviceId,
  created: NewNativePushDevice,
  at: number,
): NativePushDevice {
  if (created.publicKey.length !== NATIVE_KEY_LEN) {
    throw new StorageError({ kind: "invalid_data", reason: `native push key must be ${NATIVE_KEY_LEN} bytes` });
  }
  return db.transaction(() => {
    checkActive(db, device);
    db.run("DELETE FROM native_push_devices WHERE handle = ?1 AND device_id <> ?2", [created.handle, device]);
    const settings = find(db, device)?.settings ?? DEFAULT_PUSH_SETTINGS;
    const previous = findNative(db, device)?.handle;
    if (previous !== undefined && previous !== created.handle) queueNativeRemoval(db, previous, at);
    finishNativeRemoval(db, created.handle);
    db.run(
      `INSERT INTO native_push_devices (device_id, platform, handle, public_key, clears, created_at,
           completion, messages, important, started, finished)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (device_id) DO UPDATE SET platform = excluded.platform,
           handle = excluded.handle, public_key = excluded.public_key,
           clears = excluded.clears, created_at = excluded.created_at,
           last_failure = NULL, last_failure_at = NULL`,
      [
        device,
        created.platform,
        created.handle,
        created.publicKey,
        created.clears ? 1 : 0,
        at,
        ...settingsValues(settings),
      ],
    );
    db.run("DELETE FROM push_subscriptions WHERE device_id = ?1", [device]);
    const saved = findNative(db, device);
    if (saved === null) throw new StorageError({ kind: "push_subscription_not_found", device });
    return saved;
  })();
}

export function nativePushDevice(db: Database, device: DeviceId): NativePushDevice | null {
  return findNative(db, device);
}

/** Where `device` receives notifications: its subscription or its app's registration. */
export function pushTarget(db: Database, device: DeviceId): PushTarget | null {
  return find(db, device) ?? findNative(db, device);
}

/** Every subscription and app registration of a device that is neither revoked nor expired
 * at `at`, by device. */
export function activePushTargets(db: Database, at: number): PushTarget[] {
  const natives = db
    .query<NativeRow, [number]>(
      `SELECT ${NATIVE_COLUMNS} FROM native_push_devices
       WHERE device_id IN (SELECT id FROM devices WHERE revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?1))`,
    )
    .all(at)
    .map(nativeDevice);
  return [...activePushSubscriptions(db, at), ...natives].sort((a, b) => a.device - b.device);
}

/** Queues `handle` to be deleted at the gateway; one already queued keeps its time. */
function queueNativeRemoval(db: Database, handle: string, at: number): void {
  db.run("INSERT OR IGNORE INTO native_push_removals (handle, queued_at) VALUES (?1, ?2)", [handle, at]);
}

/** Forgets the device's app registration and queues its handle for removal at `at`; `false`
 * when it had none. */
export function deleteNativePushDevice(db: Database, device: DeviceId, at: number): boolean {
  return db.transaction(() => {
    const row = db
      .query<{ handle: string }, [number]>("DELETE FROM native_push_devices WHERE device_id = ?1 RETURNING handle")
      .get(device);
    if (row === null) return false;
    queueNativeRemoval(db, row.handle, at);
    return true;
  })();
}

/** The handles still to delete at the gateway, the longest queued first. */
export function queuedNativeRemovals(db: Database): string[] {
  return db
    .query<{ handle: string }, []>("SELECT handle FROM native_push_removals ORDER BY queued_at, handle")
    .all()
    .map((row) => row.handle);
}

/** Takes `handle` off the removal queue: the gateway deleted it, or it is registered again. */
export function finishNativeRemoval(db: Database, handle: string): void {
  db.run("DELETE FROM native_push_removals WHERE handle = ?1", [handle]);
}

/** Drops the app registration at `handle`, which the gateway reported gone. */
export function deleteNativeHandle(db: Database, handle: string): boolean {
  return db.run("DELETE FROM native_push_devices WHERE handle = ?1", [handle]).changes > 0;
}

/** Records why the latest notification did not reach the app registered at `handle`. */
export function recordNativePushFailure(db: Database, handle: string, message: string, at: number): void {
  db.run("UPDATE native_push_devices SET last_failure = ?2, last_failure_at = ?3 WHERE handle = ?1", [
    handle,
    message,
    at,
  ]);
}

/** Forgets the last failure of the app registered at `handle`: a notification reached it. */
export function clearNativePushFailure(db: Database, handle: string): void {
  db.run("UPDATE native_push_devices SET last_failure = NULL, last_failure_at = NULL WHERE handle = ?1", [handle]);
}

/** Every subscription of a device that is neither revoked nor expired at `at`. */
export function activePushSubscriptions(db: Database, at: number): PushSubscription[] {
  return db
    .query<SubscriptionRow, [number]>(
      `SELECT ${COLUMNS} FROM push_subscriptions
       WHERE device_id IN (SELECT id FROM devices WHERE revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?1))
       ORDER BY device_id`,
    )
    .all(at)
    .map(subscription);
}

/** Unsubscribes the device; `false` when it had no subscription. */
export function deletePushSubscription(db: Database, device: DeviceId): boolean {
  return db.run("DELETE FROM push_subscriptions WHERE device_id = ?1", [device]).changes > 0;
}

/** Drops the subscription at `endpoint`, which its push service reported gone. */
export function deletePushEndpoint(db: Database, endpoint: PushEndpoint): boolean {
  return db.run("DELETE FROM push_subscriptions WHERE endpoint = ?1", [endpoint.url]).changes > 0;
}

/** Why the latest notification did not reach the subscription at `endpoint`, and when. */
export interface PushFailureReport {
  endpoint: PushEndpoint;
  message: string;
}

/** Records why the latest notification did not reach the subscription at `endpoint`. */
export function recordPushFailure(db: Database, failure: PushFailureReport, at: number): void {
  db.run(
    `UPDATE push_subscriptions SET last_failure = ?2, last_failure_at = ?3
     WHERE endpoint = ?1`,
    [failure.endpoint.url, failure.message, at],
  );
}

/** Forgets the last failure of the subscription at `endpoint`: a notification reached it. */
export function clearPushFailure(db: Database, endpoint: PushEndpoint): void {
  db.run(
    `UPDATE push_subscriptions SET last_failure = NULL, last_failure_at = NULL
     WHERE endpoint = ?1`,
    [endpoint.url],
  );
}

/** Sets what the device's subscription or app registration is told about. */
export function setPushSettings(db: Database, device: DeviceId, settings: PushSettings): PushTarget {
  return db.transaction(() => {
    for (const table of ["push_subscriptions", "native_push_devices"]) {
      db.run(
        `UPDATE ${table} SET completion = ?2, messages = ?3, important = ?4, started = ?5, finished = ?6
         WHERE device_id = ?1`,
        [device, ...settingsValues(settings)],
      );
    }
    const saved = pushTarget(db, device);
    if (saved === null) throw new StorageError({ kind: "push_subscription_not_found", device });
    return saved;
  })();
}
