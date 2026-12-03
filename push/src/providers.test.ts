import { describe, expect, test } from "bun:test";
import type { PushMessage } from "../../src/lib/push-gateway/wire.ts";
import { Apns, APNS_TOKEN_REFRESH_MS, apnsOutcome } from "./apns.ts";
import { Fcm, fcmOutcome, serviceAccountOf } from "./fcm.ts";
import type { Fetch } from "./provider.ts";
import type { Device } from "./store.ts";

const NOW_MS = 1_800_000_000_000;
const message: PushMessage = { handle: "h".repeat(22), id: "m1", urgency: "high", ttl: 600, collapse: "chat-1", envelope: "c2VhbGVk" };
const apnsDevice: Device = { handle: "h".repeat(22), platform: "apns", token: "ab".repeat(32), environment: "sandbox" };
const fcmDevice: Device = { handle: "h".repeat(22), platform: "fcm", token: "fcm:token", environment: "production" };

async function pem(algorithm: RsaHashedKeyGenParams | EcKeyGenParams): Promise<string> {
  const pair = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
}

type Call = { readonly url: string; readonly init: RequestInit };

/** A fetch that records each call and answers with the next of `answers`. */
function fakeFetch(answers: readonly Response[]): { readonly fetch: Fetch; readonly calls: Call[] } {
  const calls: Call[] = [];
  let next = 0;
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const answer = answers[next];
      next += 1;
      if (answer === undefined) throw new Error("no more answers");
      return answer;
    },
  };
}

const jwtPart = (jwt: string, index: number): unknown =>
  JSON.parse(atob((jwt.split(".")[index] ?? "").replaceAll("-", "+").replaceAll("_", "/")));

describe("APNs", () => {
  const config = { keyId: "KEY123", teamId: "TEAM456", topic: "dev.toodo.app" };

  test("sends the generic alert with the envelope and the request headers", async () => {
    const { fetch, calls } = fakeFetch([new Response(null, { status: 200 })]);
    const apns = new Apns({ ...config, keyPem: await pem({ name: "ECDSA", namedCurve: "P-256" }) }, fetch, () => NOW_MS);
    expect(await apns.send(apnsDevice, message)).toBeUndefined();
    const call = calls[0];
    expect(call?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${"ab".repeat(32)}`);
    expect(JSON.parse(String(call?.init.body))).toEqual({
      aps: { alert: { title: "Toodo", body: "New notification" }, "mutable-content": 1, sound: "default" },
      e: "c2VhbGVk",
    });
    const headers = call?.init.headers as Record<string, string>;
    expect(headers["apns-topic"]).toBe("dev.toodo.app");
    expect(headers["apns-push-type"]).toBe("alert");
    expect(headers["apns-priority"]).toBe("10");
    expect(headers["apns-expiration"]).toBe(String(NOW_MS / 1000 + 600));
    expect(headers["apns-collapse-id"]).toBe("chat-1");
    expect(headers["apns-id"]).toBeUndefined();
    const jwt = headers["authorization"]?.replace(/^bearer /, "") ?? "";
    expect(jwtPart(jwt, 0)).toEqual({ alg: "ES256", kid: "KEY123" });
    expect(jwtPart(jwt, 1)).toEqual({ iss: "TEAM456", iat: NOW_MS / 1000 });
  });

  test("reuses its token until the refresh time, and sends normal urgency at priority 5 to production", async () => {
    let now = NOW_MS;
    const { fetch, calls } = fakeFetch([200, 200, 200].map((status) => new Response(null, { status })));
    const apns = new Apns({ ...config, keyPem: await pem({ name: "ECDSA", namedCurve: "P-256" }) }, fetch, () => now);
    const normal: PushMessage = { handle: message.handle, id: "m2", urgency: "normal", ttl: 0, envelope: "AA" };
    const production: Device = { ...apnsDevice, environment: "production" };
    await apns.send(production, normal);
    now += APNS_TOKEN_REFRESH_MS - 1;
    await apns.send(production, normal);
    now += 1;
    await apns.send(production, normal);
    const auth = calls.map((call) => (call.init.headers as Record<string, string>)["authorization"]);
    expect(auth[1]).toBe(auth[0]);
    expect(auth[2]).not.toBe(auth[0]);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(calls[0]?.url.startsWith("https://api.push.apple.com/3/device/")).toBe(true);
    expect(headers["apns-priority"]).toBe("5");
    expect(headers["apns-collapse-id"]).toBeUndefined();
  });

  test("maps APNs answers", () => {
    expect(apnsOutcome(200, "")).toBeUndefined();
    expect(apnsOutcome(410, '{"reason":"Unregistered"}')?.body.error).toBe("gone");
    for (const reason of ["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"])
      expect(apnsOutcome(400, JSON.stringify({ reason }))).toEqual({ status: 410, body: { error: "gone", message: `APNs answered 400 ${reason}` } });
    expect(apnsOutcome(429, '{"reason":"TooManyRequests"}')?.status).toBe(429);
    expect(apnsOutcome(503, "")).toEqual({ status: 502, body: { error: "provider", message: "APNs answered 503" } });
    expect(apnsOutcome(400, '{"reason":"BadCollapseId"}')).toEqual({
      status: 502,
      body: { error: "provider", message: "APNs answered 400 BadCollapseId" },
    });
  });

  test("answers a network error as a provider failure", async () => {
    const apns = new Apns({ ...config, keyPem: await pem({ name: "ECDSA", namedCurve: "P-256" }) }, fakeFetch([]).fetch, () => NOW_MS);
    expect((await apns.send(apnsDevice, message))?.body.error).toBe("provider");
  });

  test("answers an unusable key as unavailable", async () => {
    const apns = new Apns({ ...config, keyPem: "not a key" }, fakeFetch([]).fetch, () => NOW_MS);
    expect((await apns.send(apnsDevice, message))?.status).toBe(503);
  });
});

describe("FCM", () => {
  const rsa: RsaHashedKeyGenParams = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };

  test("mints an access token once and sends a data-only message", async () => {
    const account = serviceAccountOf(
      JSON.stringify({ project_id: "toodo-test", client_email: "push@toodo-test.iam.gserviceaccount.com", private_key: await pem(rsa) }),
    );
    if (account === undefined) throw new Error("the service account did not parse");
    const { fetch, calls } = fakeFetch([
      Response.json({ access_token: "ya29.token", expires_in: 3599 }),
      Response.json({ name: "projects/toodo-test/messages/1" }),
      Response.json({ name: "projects/toodo-test/messages/2" }),
    ]);
    const fcm = new Fcm(account, fetch, () => NOW_MS);
    expect(await fcm.send(fcmDevice, message)).toBeUndefined();
    expect(await fcm.send(fcmDevice, { ...message, urgency: "normal", collapse: undefined } as PushMessage)).toBeUndefined();
    expect(calls.map((call) => call.url)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://fcm.googleapis.com/v1/projects/toodo-test/messages:send",
      "https://fcm.googleapis.com/v1/projects/toodo-test/messages:send",
    ]);
    const assertion = new URLSearchParams(String(calls[0]?.init.body)).get("assertion") ?? "";
    expect(jwtPart(assertion, 1)).toEqual({
      iss: "push@toodo-test.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: NOW_MS / 1000,
      exp: NOW_MS / 1000 + 3600,
    });
    expect((calls[1]?.init.headers as Record<string, string>)["authorization"]).toBe("Bearer ya29.token");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      message: { token: "fcm:token", data: { e: "c2VhbGVk" }, android: { priority: "HIGH", ttl: "600s", collapse_key: "chat-1" } },
    });
    expect(JSON.parse(String(calls[2]?.init.body))).toEqual({
      message: { token: "fcm:token", data: { e: "c2VhbGVk" }, android: { priority: "NORMAL", ttl: "600s" } },
    });
  });

  test("maps FCM answers", () => {
    const fcmError = (code: number, status: string, text: string, details: unknown[] = []): string =>
      JSON.stringify({ error: { code, status, message: text, details } });
    expect(fcmOutcome(200, "{}")).toBeUndefined();
    const unregistered = fcmError(404, "NOT_FOUND", "Requested entity was not found.", [
      { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" },
    ]);
    expect(fcmOutcome(404, unregistered)?.body.error).toBe("gone");
    const badToken = fcmError(400, "INVALID_ARGUMENT", "The registration token is not a valid FCM registration token", [
      { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "INVALID_ARGUMENT" },
    ]);
    expect(fcmOutcome(400, badToken)?.status).toBe(410);
    const badTtl = fcmError(400, "INVALID_ARGUMENT", "Invalid value at 'message.android.ttl'");
    expect(fcmOutcome(400, badTtl)).toEqual({
      status: 502,
      body: { error: "provider", message: "FCM answered 400 INVALID_ARGUMENT: Invalid value at 'message.android.ttl'" },
    });
    expect(fcmOutcome(429, fcmError(429, "RESOURCE_EXHAUSTED", "quota"))?.status).toBe(429);
    expect(fcmOutcome(503, "unavailable")?.body.error).toBe("provider");
  });

  test("needs a project, an email, and a key", () => {
    expect(serviceAccountOf(undefined)).toBeUndefined();
    expect(serviceAccountOf('{"project_id":"p"}')).toBeUndefined();
  });
});
