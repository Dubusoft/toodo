import { describe, expect, test } from "bun:test";

import { deviceId } from "../domain/device.ts";
import { isPrivateNetwork, mainPortClient, peerAddress, readOnlyAllows } from "./auth.ts";
import { ATTEMPT_WINDOW_MS, bearer, FailedAttempts, MAX_FAILURES, sameSecret, tokenHash, tooMany } from "../surface/auth.ts";
import { READ_COMMANDS } from "./rpc.ts";

const PHONE = "192.168.1.2";
const LAPTOP = "192.168.1.3";

describe("failed attempts", () => {
  test("an address is locked out after too many wrong tokens until its window ends", () => {
    let now = 1000;
    const attempts = new FailedAttempts(MAX_FAILURES, () => now);
    for (let i = 0; i < MAX_FAILURES - 1; i += 1) attempts.record(PHONE);
    expect(attempts.lockedOut(PHONE)).toBeNull();
    now += 10_000;
    attempts.record(PHONE);
    expect(attempts.lockedOut(PHONE)).toBe(ATTEMPT_WINDOW_MS - 10_000);
    expect(attempts.lockedOut(LAPTOP)).toBeNull();

    now = 1000 + ATTEMPT_WINDOW_MS;
    expect(attempts.lockedOut(PHONE)).toBeNull();
    // A failure after the window starts counting anew.
    attempts.record(PHONE);
    expect(attempts.lockedOut(PHONE)).toBeNull();
  });

  test("addresses whose window ended are forgotten once many are tracked", () => {
    let now = 0;
    const attempts = new FailedAttempts(MAX_FAILURES, () => now);
    for (let host = 0; host < 1024; host += 1) attempts.record(`10.0.${host >> 8}.${host & 255}`);
    now = ATTEMPT_WINDOW_MS;
    attempts.record(PHONE);
    expect(attempts.size).toBe(1);
  });

  test("the oldest address makes room when every window is still open", () => {
    let now = 0;
    const attempts = new FailedAttempts(MAX_FAILURES, () => now);
    for (let host = 0; host < 1034; host += 1) {
      now = host;
      attempts.record(`10.0.${host >> 8}.${host & 255}`);
    }
    expect(attempts.size).toBe(1024);
    expect(attempts.lockedOut("10.0.0.0")).toBeNull();
  });

  test("the answer says how long to wait", async () => {
    const response = tooMany("API", 1500);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await response.text()).toContain("too many requests");
  });
});

describe("main port client", () => {
  test("a loopback peer with a proxy header is the remote client the header names", () => {
    for (const name of ["x-forwarded-for", "cf-connecting-ip"]) {
      expect(mainPortClient("127.0.0.1", new Headers({ [name]: "203.0.113.9" }))).toEqual({ peer: "203.0.113.9", local: false, secure: false, privateNetwork: false });
    expect(mainPortClient("127.0.0.1", new Headers({ "x-forwarded-for": "192.168.0.20" })).privateNetwork).toBe(true);
    }
    expect(mainPortClient("::1", new Headers({ forwarded: "for=203.0.113.9" })).local).toBe(false);
  });

  test("a proxied request is secure only when the nearest proxy says it came over HTTPS", () => {
    const secure = (headers: Record<string, string>) => mainPortClient("127.0.0.1", new Headers({ "x-forwarded-for": "203.0.113.9", ...headers })).secure;
    expect(secure({ "x-forwarded-proto": "https" })).toBe(true);
    expect(secure({ "x-forwarded-proto": "https, http" })).toBe(false);
    expect(secure({ "x-forwarded-proto": "http" })).toBe(false);
    expect(secure({ forwarded: "for=203.0.113.9;proto=https" })).toBe(true);
    expect(secure({ forwarded: "for=198.51.100.1;proto=https, for=203.0.113.9;proto=http" })).toBe(false);
    expect(secure({})).toBe(false);
  });

  test("a direct loopback request stays local and secure", () => {
    expect(mainPortClient("::ffff:127.0.0.1", new Headers())).toEqual({ peer: "127.0.0.1", local: true, secure: true, privateNetwork: false });
  });

  test("a non-loopback peer keeps its address and ignores the headers", () => {
    expect(mainPortClient("192.168.1.2", new Headers({ "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "https" }))).toEqual({
      peer: "192.168.1.2",
      local: false,
      secure: false,
      privateNetwork: true,
    });
    expect(mainPortClient("203.0.113.9", new Headers()).privateNetwork).toBe(false);
  });

  test("private networks are the LAN, link-local, shared, and unique local ranges", () => {
    for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.10", "169.254.1.1", "100.64.0.1", "100.127.255.255", "::ffff:192.168.1.2", "fd12:3456::1", "fc00::1", "fe80::1", "FEBF::1"]) {
      expect([ip, isPrivateNetwork(ip)]).toEqual([ip, true]);
    }
    for (const ip of ["127.0.0.1", "::1", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.0.1", "100.128.0.1", "100.63.0.1", "2001:db8::1", "fec0::1", "fc::1", "remote", "0.0.0.0"]) {
      expect([ip, isPrivateNetwork(ip)]).toEqual([ip, false]);
    }
  });
});

describe("tokens", () => {
  test("tokens are stored as their sha256", () => {
    expect(tokenHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("the bearer scheme is matched without regard to case", () => {
    const headers = (value: string) => new Headers({ authorization: value });
    expect(bearer(headers("Bearer abc"))).toBe("abc");
    expect(bearer(headers("  bearer   abc  "))).toBe("abc");
    expect(bearer(headers("Basic abc"))).toBe("not_bearer");
    expect(bearer(headers("Bearer "))).toBe("not_bearer");
    expect(bearer(new Headers())).toBe("no_header");
  });

  test("secrets compare equal only when they are the same", () => {
    expect(sameSecret("web", "web")).toBe(true);
    expect(sameSecret("web", "wec")).toBe(false);
    expect(sameSecret("web", "webs")).toBe(false);
  });

  test("an IPv4-mapped address counts as its IPv4 address", () => {
    expect(peerAddress("::ffff:192.168.1.2")).toBe(PHONE);
    expect(peerAddress("::1")).toBe("::1");
    expect(peerAddress(null)).toBe("0.0.0.0");
  });
});

test("a read-only device may read, keep its notifications, and revoke itself", () => {
  const me = deviceId(3);
  const allows = (method: string, path: string) => readOnlyAllows(method, path, me, READ_COMMANDS);
  expect(allows("GET", "/api/events")).toBe(true);
  expect(allows("GET", "/api/backups/export")).toBe(true);
  expect(allows("POST", "/api/rpc/list_tasks")).toBe(true);
  expect(allows("PUT", "/api/push/subscription")).toBe(true);
  expect(allows("POST", "/api/devices/3/revoke")).toBe(true);
  expect(allows("POST", "/api/devices/4/revoke")).toBe(false);
  expect(allows("POST", "/api/rpc/create_task")).toBe(false);
  expect(allows("POST", "/api/rpc/mcp_server_info")).toBe(false);
  expect(allows("POST", "/api/rpc/list%5Ftasks")).toBe(false);
  expect(allows("POST", "/api/backups/restore")).toBe(false);
  expect(allows("POST", "/api/stream-tickets")).toBe(false);
  expect(allows("GET", "/api/machines")).toBe(true);
  expect(allows("POST", "/api/machines")).toBe(false);
});
