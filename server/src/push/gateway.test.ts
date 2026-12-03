import { describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_PUSH_GATEWAY,
  SignatureHeader,
  fromBase64Url,
  signedRequest,
  toBase64Url,
} from "../../../src/lib/push-gateway/wire.ts";
import { GATEWAY_KEY_FILE, Gateway, GatewayKey, GatewayRefusal, parseGatewayUrl } from "./gateway.ts";
import { FakeGateway, NOW, testGateway } from "./testing.ts";

function keyPath(): string {
  return join(mkdtempSync(join(tmpdir(), "toodo-gateway-")), GATEWAY_KEY_FILE);
}

async function errorOf(action: Promise<unknown>): Promise<Error> {
  try {
    await action;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

describe("push gateway client", () => {
  test("every request is signed over the wire contract's bytes with the server's key", async () => {
    const fake = new FakeGateway();
    const gateway = await testGateway(fake);
    expect(await gateway.register({ platform: "apns", token: "ab".repeat(32), environment: "sandbox" })).toBe(
      "handle0".padEnd(22, "0"),
    );
    await gateway.unregister("handle0".padEnd(22, "0"));

    const nonces = new Set<string>();
    for (const request of fake.requests) {
      const header = (name: string) => request.headers.get(name)!;
      expect(fromBase64Url(header(SignatureHeader.key))).toEqual(Uint8Array.from(gateway.key.publicKey));
      expect(header(SignatureHeader.time)).toBe(String(NOW));
      nonces.add(header(SignatureHeader.nonce));
      const signed = await signedRequest(request.method, request.path, NOW, header(SignatureHeader.nonce), Uint8Array.from(request.body));
      expect(ed25519.verify(fromBase64Url(header(SignatureHeader.signature))!, signed, gateway.key.publicKey)).toBe(true);
      // The signature covers the body: another body does not verify.
      const other = await signedRequest(request.method, request.path, NOW, header(SignatureHeader.nonce), new Uint8Array([1]));
      expect(ed25519.verify(fromBase64Url(header(SignatureHeader.signature))!, other, gateway.key.publicKey)).toBe(false);
    }
    expect(nonces.size).toBe(2);
    expect(fake.requests.map((request) => [request.method, request.path])).toEqual([
      ["POST", "/v1/devices"],
      ["DELETE", `/v1/devices/${"handle0".padEnd(22, "0")}`],
    ]);
    expect(JSON.parse(new TextDecoder().decode(fake.requests[0]!.body))).toEqual({
      platform: "apns",
      token: "ab".repeat(32),
      environment: "sandbox",
    });
  });

  test("refusals, unknown handles, and bad answers", async () => {
    const fake = new FakeGateway();
    const gateway = await testGateway(fake);
    // Deleting a handle the gateway does not know is done already.
    await gateway.unregister("unknown".padEnd(22, "0"));
    fake.registerStatus = 400;
    const refused = await errorOf(gateway.register({ platform: "fcm", token: "t" }));
    expect(refused).toBeInstanceOf(GatewayRefusal);
    expect((refused as GatewayRefusal).status).toBe(400);
    expect(refused.message).toBe("the push gateway refused the request (400): invalid");

    const odd = new Gateway("https://push.example", gateway.key, { fetch: async () => Response.json({ handle: "../x" }) });
    expect((await errorOf(odd.register({ platform: "fcm", token: "t" }))).message).toBe(
      "the push gateway answered the registration without a valid handle",
    );
  });

  test("a gateway that does not answer in time is given up on", async () => {
    const stalled = new Gateway("https://push.example", (await testGateway(new FakeGateway())).key, {
      timeoutMs: 1,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    });
    expect(await errorOf(stalled.request("POST", "/v1/push", {}))).toBeInstanceOf(Error);
  });

  test("the key is made once with mode 0600 and kept", async () => {
    const path = keyPath();
    const made = await GatewayKey.loadOrCreate(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const loaded = await GatewayKey.loadOrCreate(path);
    expect(loaded.publicKey).toEqual(made.publicKey);
    // Collapse ids are stable per server and tag, differ between tags and servers, and hide the tag.
    expect(await loaded.collapse("completion-7")).toBe(await made.collapse("completion-7"));
    expect(await made.collapse("completion-7")).not.toBe(await made.collapse("completion-8"));
    expect(await (await GatewayKey.loadOrCreate(keyPath())).collapse("completion-7")).not.toBe(
      await made.collapse("completion-7"),
    );
    expect(await made.collapse("completion-7")).toMatch(/^[A-Za-z0-9_-]{32}$/);

    writeFileSync(path, "");
    expect((await GatewayKey.loadOrCreate(path)).publicKey).not.toEqual(made.publicKey);
    writeFileSync(path, JSON.stringify({ signSecret: toBase64Url(new Uint8Array(5)) }));
    expect((await errorOf(GatewayKey.loadOrCreate(path))).message).toBe(`${path} does not hold a push gateway key`);
  });

  test("TOODO_PUSH_GATEWAY is an https origin, http to this machine, or off", () => {
    expect(parseGatewayUrl(undefined)).toBe(DEFAULT_PUSH_GATEWAY);
    expect(parseGatewayUrl("off")).toBeNull();
    expect(parseGatewayUrl("https://push.example.com/")).toBe("https://push.example.com");
    expect(parseGatewayUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(parseGatewayUrl("http://localhost:8787")).toBe("http://localhost:8787");
    for (const value of ["http://push.example.com", "https://push.example.com/v1", "https://u:p@push.example.com", "https://push.example.com?x", "ftp://push.example.com", "push"]) {
      expect(() => parseGatewayUrl(value)).toThrow(/TOODO_PUSH_GATEWAY/);
    }
  });
});
