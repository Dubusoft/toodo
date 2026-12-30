// The Web Push routes of a signed-in device.
//
// - `GET /api/push`: the server's public key, whether the caller is a device, and the asking
//   device's subscription and app registration (`native`: its platform, settings, last
//   failure, and whether it `clears` notifications, never its token or gateway handle).
// - `PUT /api/push/subscription` with a browser's `PushSubscription` subscribes the device;
//   `DELETE` unsubscribes it.
// - `PUT /api/push/native` with `{ platform: "apns" | "fcm", token, environment?, publicKey,
//   clears? }` registers the iOS or Android app's token at the push gateway and answers as `GET`
//   does; `clears` says that the app handles the signal that clears a notification (left out: no);
//   `DELETE` forgets it. Both answer `404` while native notifications are off
//   (`TOODO_PUSH_GATEWAY=off`). A device has a subscription or an app registration: saving one
//   replaces the other. Gateway handles given up are deleted there in the background
//   (`push/registrations.ts`), so no answer waits for that.
// - `PUT /api/push/settings` with `{ completion, messages?, important?, started?, finished? }`
//   chooses what it is told about.
// - `POST /api/push/test` sends it a test notification.
// - `PUT /api/push/activity` with `{ client, active, place? }`: whether the web app `client`
//   (an id it picks itself) is in use, so the other devices' chat notifications wait
//   meanwhile, and the chat it shows, `place: { channel, thread }` (`thread` `null` for the
//   channel itself; left out or `null` when it shows none), whose notifications its own device
//   then does not get. Any signed-in browser may report, with or without a device of its own.
// - `POST /api/push/settled` with `{ tags }`, the tags of notifications a device shows, answers
//   `{ tags }` with those raised for a decision that is over, for the device to take away. Tags
//   never raised for a decision are left out. Any signed-in caller may ask.
//
// Notifications are per device: a browser signed in with the shared token gets `403` for the
// routes that need a device. It must sign in again, which makes it a device, before subscribing.

import { CommandError, commandError, invalidInput, notFound, rejected } from "../commands/errors.ts";
import { sealEnvelope } from "../../../src/lib/push-gateway/envelope.ts";
import { type ApnsEnvironment, type NativePlatform, fromBase64Url } from "../../../src/lib/push-gateway/wire.ts";
import type { DeviceId } from "../domain/device.ts";
import {
  DEFAULT_PUSH_SETTINGS,
  NATIVE_KEY_LEN,
  type NativePushDevice,
  type PushSettings,
  type PushSubscription,
  type PushTarget,
} from "../domain/push.ts";
import { GatewayRefusal } from "../push/gateway.ts";
import type { ChatTarget } from "../push/alerts.ts";
import { PushTestError, sendTest } from "../push/deliver.ts";
import { parseSubscription, PushInputError, type SubscriptionInput } from "../push/subscription.ts";
import { settledAmong } from "../storage/decision-alerts.ts";
import {
  deleteNativePushDevice,
  deletePushSubscription,
  nativePushDevice,
  pushSubscription,
  pushTarget,
  saveNativePushDevice,
  savePushSubscription,
  setPushSettings,
} from "../storage/push.ts";
import { type Caller, failed } from "./auth.ts";
import { json } from "../surface/auth.ts";
import { badArguments } from "./rpc.ts";
import type { Services } from "./services.ts";

function subscriptionView(subscription: PushSubscription) {
  return {
    endpoint: subscription.endpoint.url,
    settings: {
      completion: subscription.settings.completion,
      messages: subscription.settings.messages,
      important: subscription.settings.important,
      started: subscription.settings.started,
      finished: subscription.settings.finished,
    },
    lastFailure:
      subscription.lastFailure === null
        ? null
        : { message: subscription.lastFailure.message, at: subscription.lastFailure.at },
  };
}

function nativeView(native: NativePushDevice) {
  return {
    platform: native.platform,
    clears: native.clears,
    createdAt: native.createdAt,
    settings: {
      completion: native.settings.completion,
      messages: native.settings.messages,
      important: native.settings.important,
      started: native.settings.started,
      finished: native.settings.finished,
    },
    lastFailure:
      native.lastFailure === null ? null : { message: native.lastFailure.message, at: native.lastFailure.at },
  };
}

function targetView(target: PushTarget) {
  return target.kind === "web" ? subscriptionView(target) : nativeView(target);
}

/** The asking device, or the `403` for a caller using the shared token. */
function device(caller: Caller): DeviceId | Response {
  if (caller.kind === "device") return caller.id;
  return json(
    403,
    rejected(
      "notifications belong to a device, and this browser is signed in without one; sign in again to register this browser as a device",
    ),
  );
}

function answer(run: () => unknown): Response {
  try {
    return json(200, run() ?? null);
  } catch (error) {
    return failed(commandError(error));
  }
}

function stateView(services: Services, caller: Caller) {
  const subscription = caller.kind === "device" ? pushSubscription(services.storage.db, caller.id) : null;
  const native = caller.kind === "device" ? nativePushDevice(services.storage.db, caller.id) : null;
  return {
    publicKey: services.push.publicKey(),
    device: caller.kind === "device",
    subscription: subscription === null ? null : subscriptionView(subscription),
    native: native === null ? null : nativeView(native),
  };
}

export function state(services: Services, caller: Caller): Response {
  return answer(() => stateView(services, caller));
}

/** A browser's `PushSubscription` JSON as serde reads it, or the message of its rejection. */
function subscriptionInput(body: string): SubscriptionInput | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "invalid type, expected struct SubscriptionInput";
  const { endpoint, keys } = value as Record<string, unknown>;
  if (endpoint === undefined) return "missing field `endpoint`";
  if (typeof endpoint !== "string") return "invalid type, expected a string";
  if (keys === undefined) return "missing field `keys`";
  if (keys === null || typeof keys !== "object" || Array.isArray(keys)) return "invalid type, expected struct KeysInput";
  const { p256dh, auth } = keys as Record<string, unknown>;
  if (p256dh === undefined) return "missing field `p256dh`";
  if (auth === undefined) return "missing field `auth`";
  if (typeof p256dh !== "string" || typeof auth !== "string") return "invalid type, expected a string";
  return { endpoint, keys: { p256dh, auth } };
}

export async function subscribe(services: Services, caller: Caller, body: string): Promise<Response> {
  const id = device(caller);
  if (id instanceof Response) return id;
  const input = subscriptionInput(body);
  if (typeof input === "string") return badArguments(input);
  let created;
  try {
    created = await parseSubscription(input);
  } catch (error) {
    if (error instanceof PushInputError) return failed(invalidInput(error.message));
    throw error;
  }
  const refused = await services.push.admit(created.endpoint);
  if (refused !== null) return failed(invalidInput(refused));
  return answer(() => {
    const saved = savePushSubscription(services.storage.db, id, created, services.storage.now());
    services.nativeRegistrations.flush();
    return subscriptionView(saved);
  });
}

/** What the app registers with, checked for shape. */
type NativeInput = {
  readonly platform: NativePlatform;
  readonly token: string;
  readonly environment?: ApnsEnvironment;
  readonly publicKey: Uint8Array;
  readonly clears: boolean;
};

/** The longest device token accepted; APNs tokens are 64 hex digits, FCM ones a few hundred characters. */
const MAX_TOKEN_LEN = 4096;

/** `{ platform, token, environment?, publicKey, clears? }`, or the message of its rejection. */
function nativeInput(body: string): NativeInput | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "invalid type, expected struct NativeInput";
  const { platform, token, environment, publicKey, clears = false } = value as Record<string, unknown>;
  if (platform === undefined) return "missing field `platform`";
  if (platform !== "apns" && platform !== "fcm") return "field `platform` must be `apns` or `fcm`";
  if (token === undefined) return "missing field `token`";
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LEN || /[\s\p{Cc}]/u.test(token)) {
    return `field \`token\` must be a device token of 1 to ${MAX_TOKEN_LEN} characters without spaces`;
  }
  if (environment !== undefined) {
    if (platform !== "apns") return "field `environment` applies to `apns` only";
    if (environment !== "production" && environment !== "sandbox") {
      return "field `environment` must be `production` or `sandbox`";
    }
  }
  if (publicKey === undefined) return "missing field `publicKey`";
  const key = typeof publicKey === "string" ? fromBase64Url(publicKey) : undefined;
  if (key?.byteLength !== NATIVE_KEY_LEN) {
    return `field \`publicKey\` must be a base64url X25519 public key of ${NATIVE_KEY_LEN} bytes`;
  }
  if (typeof clears !== "boolean") return "invalid type, expected a boolean";
  return { platform, token, ...(environment === undefined ? {} : { environment }), publicKey: key, clears };
}

/** The `404` of the native routes while native notifications are off. */
function nativeOff(): Response {
  return failed(notFound("native notifications are off on this server (TOODO_PUSH_GATEWAY is off)"));
}

export async function registerNative(services: Services, caller: Caller, body: string): Promise<Response> {
  const gateway = services.push.gateway;
  if (gateway === null) return nativeOff();
  const id = device(caller);
  if (id instanceof Response) return id;
  const input = nativeInput(body);
  if (typeof input === "string") return badArguments(input);
  try {
    // Sealing refuses a low-order point, which no device generates and to which nothing could be sent secretly.
    await sealEnvelope(input.publicKey, new Uint8Array());
  } catch {
    return failed(invalidInput("field `publicKey` is not a usable X25519 public key"));
  }
  try {
    await services.nativeRegistrations.register(async (signal) => {
      let handle: string;
      try {
        handle = await gateway.register(
          {
            platform: input.platform,
            token: input.token,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          },
          signal,
        );
      } catch (error) {
        if (error instanceof GatewayRefusal && error.status === 400) throw invalidInput(error.message);
        const message = error instanceof Error ? error.message : String(error);
        throw new CommandError("external", error instanceof GatewayRefusal ? message : `cannot reach the push gateway: ${message}`);
      }
      const { platform, publicKey, clears } = input;
      saveNativePushDevice(services.storage.db, id, { platform, handle, publicKey, clears }, services.storage.now());
    });
  } catch (error) {
    return failed(commandError(error));
  }
  services.nativeRegistrations.flush();
  return answer(() => stateView(services, caller));
}

export function unregisterNative(services: Services, caller: Caller): Response {
  if (services.push.gateway === null) return nativeOff();
  const id = device(caller);
  if (id instanceof Response) return id;
  return answer(() => {
    deleteNativePushDevice(services.storage.db, id, services.storage.now());
    services.nativeRegistrations.flush();
    return null;
  });
}

export function unsubscribe(services: Services, caller: Caller): Response {
  const id = device(caller);
  if (id instanceof Response) return id;
  return answer(() => {
    deletePushSubscription(services.storage.db, id);
    return null;
  });
}

const SETTINGS_FIELDS = ["completion", "messages", "important", "started", "finished"] as const;

/** The settings a request sets: `completion` and `messages` always, the rest when given. */
type SettingsInput = Pick<PushSettings, "completion" | "messages"> & Partial<PushSettings>;

/** `{ completion, messages?, important?, started?, finished? }` as serde reads it, with
 * unknown fields refused. A web app from before agent messages leaves `messages` out, and
 * they stay on for it; one from before the chat and task settings were split leaves the
 * newer fields out, and they keep their saved values. */
function settingsInput(body: string): SettingsInput | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "invalid type, expected struct SettingsView";
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!(SETTINGS_FIELDS as readonly string[]).includes(key)) {
      return `unknown field \`${key}\`, expected one of ${SETTINGS_FIELDS.map((field) => `\`${field}\``).join(", ")}`;
    }
  }
  const { completion, messages = true, important, started, finished } = fields;
  if (completion === undefined) return "missing field `completion`";
  const given = { completion, messages, important, started, finished };
  const input: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(given)) {
    if (value === undefined) continue;
    if (typeof value !== "boolean") return "invalid type, expected a boolean";
    input[key] = value;
  }
  return input as SettingsInput;
}

export function saveSettings(services: Services, caller: Caller, body: string): Response {
  const id = device(caller);
  if (id instanceof Response) return id;
  const settings = settingsInput(body);
  if (typeof settings === "string") return badArguments(settings);
  return answer(() => {
    const saved = pushTarget(services.storage.db, id)?.settings ?? DEFAULT_PUSH_SETTINGS;
    return targetView(setPushSettings(services.storage.db, id, { ...saved, ...settings }));
  });
}

/** An id a web app picks for itself: 1 to 64 letters, digits, `-`, or `_`. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A positive integer id, as the database hands them out. */
function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** `{ client, active, place? }`, or the message of its rejection. */
function activityInput(body: string): { client: string; active: boolean; place: ChatTarget | null } | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "invalid type, expected struct ActivityInput";
  const { client, active, place } = value as Record<string, unknown>;
  if (client === undefined) return "missing field `client`";
  if (typeof client !== "string" || !CLIENT_ID.test(client)) {
    return "field `client` must be 1 to 64 letters, digits, `-`, or `_`";
  }
  if (active === undefined) return "missing field `active`";
  if (typeof active !== "boolean") return "invalid type, expected a boolean";
  if (place === undefined || place === null) return { client, active, place: null };
  if (typeof place !== "object" || Array.isArray(place)) return "invalid type, expected struct PlaceInput";
  const { channel, thread } = place as Record<string, unknown>;
  if (!isId(channel)) return "field `place.channel` must be a chat channel id";
  if (thread !== null && !isId(thread)) return "field `place.thread` must be a chat thread id or null";
  return { client, active, place: { channelId: channel, threadId: thread } };
}

export function activity(services: Services, caller: Caller, body: string): Response {
  const input = activityInput(body);
  if (typeof input === "string") return badArguments(input);
  services.pushWorker?.activity(input.client, caller.kind === "device" ? caller.id : null, input.active, input.place);
  return json(200, null);
}

/** The most tags one request may ask about, and the longest, in characters. */
const MAX_SETTLED_TAGS = 200;
const MAX_TAG_LEN = 64;

/** The tags of `{ tags }`, or the message of its rejection. */
function settledInput(body: string): readonly string[] | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "invalid type, expected struct SettledInput";
  const { tags } = value as Record<string, unknown>;
  if (tags === undefined) return "missing field `tags`";
  if (
    !Array.isArray(tags) ||
    tags.length > MAX_SETTLED_TAGS ||
    !tags.every((tag): tag is string => typeof tag === "string" && tag.length <= MAX_TAG_LEN)
  ) {
    return `field \`tags\` must be at most ${MAX_SETTLED_TAGS} strings of at most ${MAX_TAG_LEN} characters`;
  }
  return tags;
}

export function settled(services: Services, body: string): Response {
  const tags = settledInput(body);
  if (typeof tags === "string") return badArguments(tags);
  return answer(() => ({ tags: settledAmong(services.storage.db, tags) }));
}

export async function test(services: Services, caller: Caller): Promise<Response> {
  const id = device(caller);
  if (id instanceof Response) return id;
  try {
    await sendTest(services.storage.db, services.push, id);
    return json(200, null);
  } catch (error) {
    if (error instanceof PushTestError) {
      return failed(error.kind === "not_found" ? notFound(error.message) : new CommandError("external", error.message));
    }
    return failed(commandError(error));
  }
}
