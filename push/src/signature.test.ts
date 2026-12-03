import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  MAX_CLOCK_SKEW_SECONDS,
  serverIdOf,
  SignatureHeader,
  signedRequest,
  toBase64Url,
} from "../../src/lib/push-gateway/wire.ts";
import { verifySignature } from "./signature.ts";
import { MAX_DEVICES, type Sql, Store } from "./store.ts";

const NOW = 1_800_000_000;
const PATH = "/v1/push";
const body = new TextEncoder().encode('{"handle":"x"}');

const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));

async function signedHeaders(time: number, nonce = toBase64Url(new Uint8Array(16).fill(7)), signed = body): Promise<Headers> {
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, await signedRequest("POST", PATH, time, nonce, signed));
  return new Headers({
    [SignatureHeader.key]: toBase64Url(publicKey),
    [SignatureHeader.time]: String(time),
    [SignatureHeader.nonce]: nonce,
    [SignatureHeader.signature]: toBase64Url(new Uint8Array(signature)),
  });
}

function memoryStore(): Store {
  const db = new Database(":memory:");
  // Like a Durable Object's `sql.exec`, each statement runs when it is called, not when its rows are read.
  const sql: Sql = {
    exec: (query, ...bindings) => {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  return new Store(sql);
}

describe("verifySignature", () => {
  test("accepts a fresh signature and names the server by its key", async () => {
    const outcome = await verifySignature(await signedHeaders(NOW), "POST", PATH, body, NOW);
    expect(outcome).toEqual({ ok: true, value: { serverId: await serverIdOf(publicKey), nonce: toBase64Url(new Uint8Array(16).fill(7)) } });
  });

  test("accepts a time at the edge of the skew", async () => {
    const outcome = await verifySignature(await signedHeaders(NOW - MAX_CLOCK_SKEW_SECONDS), "POST", PATH, body, NOW);
    expect(outcome.ok).toBe(true);
  });

  test("refuses a signature over another body", async () => {
    const headers = await signedHeaders(NOW, undefined, new TextEncoder().encode("{}"));
    const outcome = await verifySignature(headers, "POST", PATH, body, NOW);
    expect(outcome).toEqual({ ok: false, failure: { status: 401, body: { error: "unauthorized", message: "bad signature" } } });
  });

  test("refuses a signature over another path", async () => {
    const outcome = await verifySignature(await signedHeaders(NOW), "POST", "/v1/devices", body, NOW);
    expect(outcome.ok).toBe(false);
  });

  test("refuses a stale time", async () => {
    const outcome = await verifySignature(await signedHeaders(NOW - MAX_CLOCK_SKEW_SECONDS - 1), "POST", PATH, body, NOW);
    expect(outcome).toEqual({
      ok: false,
      failure: { status: 401, body: { error: "unauthorized", message: "time is outside the allowed skew" } },
    });
  });

  test("refuses a malformed nonce", async () => {
    const outcome = await verifySignature(await signedHeaders(NOW, "short"), "POST", PATH, body, NOW);
    expect(outcome.ok).toBe(false);
  });
});

describe("Store", () => {
  test("admits a nonce once within the window and again after it", () => {
    const store = memoryStore();
    const at = NOW * 1000;
    expect(store.admit("n1", at)).toBe(true);
    expect(store.admit("n1", at + 1000)).toBe(false);
    expect(store.admit("n1", at + 2 * MAX_CLOCK_SKEW_SECONDS * 1000 + 1)).toBe(true);
  });

  test("registers a token once and caps a server's devices", () => {
    const store = memoryStore();
    const first = store.register("fcm", "token-0", "production", 0);
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(store.register("fcm", "token-0", "production", 1)).toBe(first);
    for (let i = 1; i < MAX_DEVICES; i += 1) expect(store.register("fcm", `token-${i}`, "production", 0)).toBeDefined();
    expect(store.register("fcm", "one-too-many", "production", 0)).toBeUndefined();
    expect(store.remove(first ?? "")).toBe(true);
    expect(store.remove(first ?? "")).toBe(false);
  });

  test("drops a repeated message id for ten minutes", () => {
    const store = memoryStore();
    const handle = store.register("apns", "ab".repeat(32), "sandbox", 0) ?? "";
    expect(store.device(handle)).toEqual({ handle, platform: "apns", token: "ab".repeat(32), environment: "sandbox" });
    expect(store.delivered("m1", 0)).toBe(false);
    store.settle(handle, "m1", 0);
    expect(store.delivered("m1", 10 * 60 * 1000 - 1)).toBe(true);
    expect(store.delivered("m1", 10 * 60 * 1000)).toBe(false);
  });
});
