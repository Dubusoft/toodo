import { afterEach, describe, expect, test } from "bun:test";
import { addKnownSecrets, fileSecretKind, redactSecrets, replaceKnownSecrets, secretKind } from "../src/redact.ts";
import { ACCOUNT, PEM, readable, SHAPES, STORED } from "./fixtures/fake-service-account.ts";

afterEach(() => replaceKnownSecrets([]));

describe("known secret-store values", () => {
  test("masks values registered by the supervisor or local runner", () => {
    addKnownSecrets(["dori-test-throwaway-123"]);
    expect(redactSecrets("x dori-test-throwaway-123 y")).toBe("x [REDACTED] y");
  });

  test("a superseded value stays masked once its replacement is registered", () => {
    addKnownSecrets(["dori-test-old-value-1"]);
    addKnownSecrets(["dori-test-new-value-2"]);
    expect(redactSecrets("a dori-test-old-value-1 b dori-test-new-value-2 c")).toBe("a [REDACTED] b [REDACTED] c");
  });

  test("does not register values shorter than eight characters", () => {
    addKnownSecrets(["short"]);
    expect(redactSecrets("x short y")).toBe("x short y");
  });

  test("replacement removes previously registered values", () => {
    addKnownSecrets(["throwawayvalue"]);
    expect(redactSecrets("x throwawayvalue y")).toBe("x [REDACTED] y");
    replaceKnownSecrets([]);
    expect(redactSecrets("x throwawayvalue y")).toBe("x throwawayvalue y");
  });
});

describe("a stored private key", () => {
  const stored = { "in its JSON file": STORED, "as a PEM file": PEM, "on one line": PEM.replaceAll("\n", "\\n") };

  describe.each(Object.entries(stored))("%s", (_how, value) => {
    test.each(Object.entries(SHAPES))("shows no key when printed as %s", (_shape, text) => {
      addKnownSecrets([value]);
      expect(readable(text)).not.toEqual([]);
      expect(readable(redactSecrets(text))).toEqual([]);
      expect(secretKind(text)).toBe("stored");
    });
  });

  test("leaves ordinary text as it is, the public words of its JSON file included", () => {
    addKnownSecrets([STORED]);
    const text = `${ACCOUNT.type} ${ACCOUNT.client_email}\r\n\tC:\\new\\users /srv/app/src/main.ts 3dc2f10f0fc948e935f37d4cbf83cb1f60890eed "\\u00e9" 한국어 🟢`;
    expect(redactSecrets(text)).toBe(text);
    expect(secretKind(text)).toBeUndefined();
  });
});

test("a stored file path is masked whole, not wherever one of its folders is named", () => {
  addKnownSecrets(["/srv/example/services/worker/credentials/current"]);
  expect(redactSecrets("/srv/example/services/worker/credentials/current")).toBe("[REDACTED]");
  expect(redactSecrets("/srv/example/services/worker/logs")).toBe("/srv/example/services/worker/logs");
});

describe("secretKind and fileSecretKind", () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

  test("a registered store value is stored", () => {
    addKnownSecrets(["dori-test-throwaway-123"]);
    expect(secretKind("here is dori-test-throwaway-123")).toBe("stored");
  });

  test("a credential shape is a credential", () => {
    expect(secretKind("token ghp_" + "a".repeat(30))).toBe("credential");
    expect(secretKind("password=hunter2abc")).toBe("credential");
  });

  test("plain prose holds no secret", () => {
    expect(secretKind("The search order is fixed for every list.")).toBeUndefined();
  });

  test("text already masked upstream is a credential", () => {
    expect(secretKind("the key is [REDACTED] now")).toBe("credential");
  });

  test("a text file with a stored value is stored", () => {
    addKnownSecrets(["dori-test-throwaway-123"]);
    expect(fileSecretKind({ data: bytes("a dori-test-throwaway-123 b"), contentType: "text/plain" })).toBe("stored");
  });

  test("a binary file holding the stored value bytes is stored", () => {
    addKnownSecrets(["dori-test-throwaway-123"]);
    const data = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from("dori-test-throwaway-123"), Buffer.from([0, 255])]);
    expect(fileSecretKind({ data, contentType: "image/png" })).toBe("stored");
  });

  test("a binary file that only looks like a base64url run is clean", () => {
    const data = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("A".repeat(43)), Buffer.from([0])]);
    expect(fileSecretKind({ data, contentType: "image/png" })).toBeUndefined();
  });

  test("a text file with the mask marker is clean", () => {
    expect(fileSecretKind({ data: bytes("the key is [REDACTED]"), contentType: "text/plain" })).toBeUndefined();
  });
});
