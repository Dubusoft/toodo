import { beforeAll, describe, expect, test } from "bun:test";
import { appJwt, installationAccount, redeliverFailed, repoInstallation, scopedToken, type GitHubAppConfig, type Send }
  from "./github-app.ts";
import { ApiError } from "./http.ts";

type Call = { readonly url: string; readonly init: RequestInit };

let keyPair: CryptoKeyPair;
let pkcs8: Uint8Array;

function pem(label: string, der: Uint8Array): string {
  const base64 = btoa(String.fromCharCode(...der)).match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
}

/** The PKCS#1 RSAPrivateKey inside a PKCS#8 PrivateKeyInfo: its last OCTET STRING, after a fixed 18 byte prefix. */
function pkcs1Of(info: Uint8Array): Uint8Array {
  const outerLengthBytes = info[1]! & 0x80 ? 1 + (info[1]! & 0x7f) : 1;
  let at = 1 + outerLengthBytes + 3 + 15;
  expect(info[at]).toBe(0x04);
  at += 1;
  const lengthBytes = info[at]! & 0x80 ? info[at]! & 0x7f : 0;
  let length = lengthBytes ? 0 : info[at]!;
  for (let i = 1; i <= lengthBytes; i += 1) length = length * 256 + info[at + i]!;
  return info.subarray(at + 1 + lengthBytes, at + 1 + lengthBytes + length);
}

function decode(part: string): Uint8Array {
  return Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

async function verifyJwt(jwt: string): Promise<{ header: unknown; claims: unknown; valid: boolean }> {
  const [header, claims, signature] = jwt.split(".");
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    keyPair.publicKey,
    decode(signature!),
    new TextEncoder().encode(`${header}.${claims}`),
  );
  return {
    header: JSON.parse(new TextDecoder().decode(decode(header!))),
    claims: JSON.parse(new TextDecoder().decode(decode(claims!))),
    valid,
  };
}

beforeAll(async () => {
  keyPair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer);
});

function appConfig(key: string): GitHubAppConfig {
  return { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: key, GITHUB_CLIENT_ID: "client-id", GITHUB_CLIENT_SECRET: "secret" };
}

describe("appJwt", () => {
  test("signs the exact claims with a PKCS#8 key", async () => {
    const jwt = await appJwt(appConfig(pem("PRIVATE KEY", pkcs8)), 1_000_000);
    expect(await verifyJwt(jwt)).toEqual({
      header: { alg: "RS256", typ: "JWT" },
      claims: { iat: 1_000_000 - 60, exp: 1_000_000 + 540, iss: "12345" },
      valid: true,
    });
  });

  test("signs with a PKCS#1 key as GitHub hands it out", async () => {
    const jwt = await appJwt(appConfig(pem("RSA PRIVATE KEY", pkcs1Of(pkcs8))), 2_000_000);
    const result = await verifyJwt(jwt);
    expect(result.valid).toBe(true);
    expect(result.claims).toEqual({ iat: 2_000_000 - 60, exp: 2_000_000 + 540, iss: "12345" });
  });

  test("refuses a key that is not a PEM private key", async () => {
    await expect(appJwt(appConfig("not a key"), 1)).rejects.toBeInstanceOf(ApiError);
  });
});

function fake(handler: (call: Call) => Response): { send: Send; calls: Call[] } {
  const calls: Call[] = [];
  const send: Send = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return handler(call);
  };
  return { send, calls };
}

const config = appConfig("");

describe("installationAccount", () => {
  const installations = (...entries: [number, string][]) => ({
    installations: entries.map(([id, login]) => ({ id, account: { login } })),
  });

  test("returns the login of a visible installation and sends the client credentials", async () => {
    const { send, calls } = fake(({ url }) =>
      url.startsWith("https://github.com/") ? Response.json({ access_token: "ghu_token" }) : Response.json(installations([7, "acme"], [8, "other"])));
    expect(await installationAccount(config, send, "the-code", 8)).toBe("other");
    const [exchange, listing] = calls;
    expect(exchange?.url).toBe("https://github.com/login/oauth/access_token");
    expect(exchange?.init.method).toBe("POST");
    expect(new Headers(exchange?.init.headers).get("Accept")).toBe("application/json");
    expect(Object.fromEntries(new URLSearchParams(exchange?.init.body as URLSearchParams))).toEqual({
      client_id: "client-id",
      client_secret: "secret",
      code: "the-code",
    });
    expect(listing?.url).toBe("https://api.github.com/user/installations?per_page=100");
    const headers = new Headers(listing?.init.headers);
    expect(headers.get("Authorization")).toBe("Bearer ghu_token");
    expect(headers.get("Accept")).toBe("application/vnd.github+json");
    expect(headers.get("X-GitHub-Api-Version")).toBe("2022-11-28");
    expect(headers.get("User-Agent")).toBe("toodo.dev");
  });

  test("returns null for an installation the user cannot see", async () => {
    const { send } = fake(({ url }) =>
      url.startsWith("https://github.com/") ? Response.json({ access_token: "t" }) : Response.json(installations([7, "acme"])));
    expect(await installationAccount(config, send, "c", 99)).toBeNull();
  });

  test("returns null for a bad verification code", async () => {
    const { send, calls } = fake(() => Response.json({ error: "bad_verification_code" }));
    expect(await installationAccount(config, send, "c", 7)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("follows the next page link", async () => {
    const second = "https://api.github.com/user/installations?per_page=100&page=2";
    const { send, calls } = fake(({ url }) => {
      if (url.startsWith("https://github.com/")) return Response.json({ access_token: "t" });
      if (url === second) return Response.json(installations([8, "second"]));
      return Response.json(installations([7, "first"]), { headers: { Link: `<${second}>; rel="next"` } });
    });
    expect(await installationAccount(config, send, "c", 8)).toBe("second");
    expect(calls.map((call) => call.url)).toContain(second);
  });

  test("does not send the token to a next link outside the GitHub API", async () => {
    const { send, calls } = fake(({ url }) =>
      url.startsWith("https://github.com/")
        ? Response.json({ access_token: "t" })
        : Response.json(installations([7, "first"]), { headers: { Link: '<https://evil.example/x>; rel="next"' } }));
    expect(await installationAccount(config, send, "c", 8)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  test("throws an upstream error when GitHub fails or sends no token", async () => {
    const failing = fake(() => new Response("no", { status: 500 }));
    await expect(installationAccount(config, failing.send, "c", 7)).rejects.toMatchObject({ code: "upstream" });
    const tokenless = fake(() => Response.json({ error: "incorrect_client_credentials" }));
    await expect(installationAccount(config, tokenless.send, "c", 7)).rejects.toMatchObject({ code: "upstream" });
  });
});

describe("repoInstallation and scopedToken", () => {
  const now = 1_800_000_000;
  let appKey: string;
  beforeAll(() => {
    appKey = pem("PRIVATE KEY", pkcs8);
  });

  test("asks for the repository's installation as the App and reads its id, or null when there is none", async () => {
    const found = fake(() => Response.json({ id: 31, account: { login: "acme" } }));
    expect(await repoInstallation(appConfig(appKey), found.send, "acme", "site.v2", now)).toBe(31);
    expect(found.calls[0]?.url).toBe("https://api.github.com/repos/acme/site.v2/installation");
    expect(new Headers(found.calls[0]?.init.headers).get("Authorization")).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(found.calls[0]?.init.redirect).toBe("manual");
    const missing = fake(() => Response.json({ message: "Not Found" }, { status: 404 }));
    expect(await repoInstallation(appConfig(appKey), missing.send, "acme", "site", now)).toBeNull();
    const odd = fake(() => Response.json({ id: "31" }));
    await expect(repoInstallation(appConfig(appKey), odd.send, "acme", "site", now)).rejects.toMatchObject({ code: "upstream" });
  });

  test("accepts a reply no broader than asked and naming the repository in any case", async () => {
    const { send, calls } = fake(() => Response.json({ token: "ghs_t", expires_at: "2027-01-15T09:00:00Z",
      permissions: { metadata: "read", contents: "read" }, repositories: [{ name: "Site" }] }, { status: 201 }));
    const permissions = { metadata: "read", contents: "write" } as const;
    expect(await scopedToken(appConfig(appKey), send, 31, "site", permissions, now))
      .toEqual({ token: "ghs_t", expiresAt: Date.parse("2027-01-15T09:00:00Z") });
    expect(calls[0]?.url).toBe("https://api.github.com/app/installations/31/access_tokens");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ repositories: ["site"], permissions });
  });
});

describe("redeliverFailed", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const attempt = (id: number, guid: string, status: number, hours: number) => ({
    id,
    guid,
    status_code: status,
    delivered_at: hoursAgo(hours),
  });

  function app(deliveries: object[], extra?: (call: Call) => Response | undefined) {
    return fake((call) => {
      const special = extra?.(call);
      if (special) return special;
      return call.init.method === "POST" ? new Response(null, { status: 202 }) : Response.json(deliveries);
    });
  }

  let appKey: string;
  beforeAll(() => {
    appKey = pem("PRIVATE KEY", pkcs8);
  });

  test("skips a guid with a 2xx attempt and redelivers a failed guid by its newest attempt", async () => {
    const { send, calls } = app([
      attempt(5, "done", 500, 1),
      attempt(4, "done", 200, 2),
      attempt(3, "failed", 502, 1),
      attempt(2, "failed", 500, 3),
    ]);
    expect(await redeliverFailed(appConfig(appKey), send, now)).toBe(1);
    const posts = calls.filter((call) => call.init.method === "POST");
    expect(posts.map((call) => call.url)).toEqual(["https://api.github.com/app/hook/deliveries/3/attempts"]);
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("Authorization")).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(headers.get("Accept")).toBe("application/vnd.github+json");
    expect(headers.get("X-GitHub-Api-Version")).toBe("2022-11-28");
    expect(headers.get("User-Agent")).toBe("toodo.dev");
    expect(calls[0]?.url).toBe("https://api.github.com/app/hook/deliveries?per_page=100");
  });

  test("gives up on a guid with three attempts", async () => {
    const { send, calls } = app([attempt(3, "stuck", 500, 1), attempt(2, "stuck", 500, 2), attempt(1, "stuck", 500, 3)]);
    expect(await redeliverFailed(appConfig(appKey), send, now)).toBe(0);
    expect(calls.filter((call) => call.init.method === "POST")).toHaveLength(0);
  });

  test("ignores deliveries older than 24 hours", async () => {
    const { send, calls } = app([attempt(2, "recent", 500, 23), attempt(1, "old", 500, 25)]);
    expect(await redeliverFailed(appConfig(appKey), send, now)).toBe(1);
    expect(calls.filter((call) => call.init.method === "POST").map((call) => call.url)).toEqual([
      "https://api.github.com/app/hook/deliveries/2/attempts",
    ]);
  });

  test("stops following pages once deliveries are older than 24 hours", async () => {
    const second = "https://api.github.com/app/hook/deliveries?per_page=100&cursor=x";
    const { send, calls } = app([attempt(2, "recent", 500, 1), attempt(1, "old", 500, 30)], () => undefined);
    const paged: Send = (url, init) => send(url, init).then((response) =>
      init.method === "POST" ? response : Response.json(response.status === 200 ? [attempt(2, "recent", 500, 1), attempt(1, "old", 500, 30)] : [], {
        headers: { Link: `<${second}>; rel="next"` },
      }));
    await redeliverFailed(appConfig(appKey), paged, now);
    expect(calls.filter((call) => call.url === second)).toHaveLength(0);
  });

  test("follows the next page while deliveries are recent", async () => {
    const second = "https://api.github.com/app/hook/deliveries?per_page=100&cursor=x";
    const { send, calls } = fake(({ url, init }) => {
      if (init.method === "POST") return new Response(null, { status: 202 });
      if (url === second) return Response.json([attempt(1, "b", 500, 2)]);
      return Response.json([attempt(2, "a", 500, 1)], { headers: { Link: `<${second}>; rel="next"` } });
    });
    expect(await redeliverFailed(appConfig(appKey), send, now)).toBe(2);
    expect(calls.some((call) => call.url === second)).toBe(true);
  });

  test("redelivers at most 30 guids per run", async () => {
    const { send } = app(Array.from({ length: 40 }, (_, index) => attempt(index + 1, `guid-${index}`, 500, 1)));
    expect(await redeliverFailed(appConfig(appKey), send, now)).toBe(30);
  });

  test("does nothing without the App configured", async () => {
    const { send, calls } = app([attempt(1, "failed", 500, 1)]);
    expect(await redeliverFailed({}, send, now)).toBe(0);
    expect(await redeliverFailed({ GITHUB_APP_ID: "1" }, send, now)).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
