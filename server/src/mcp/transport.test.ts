import { expect, test } from "bun:test";
import { ErrorCode, Rejected, type Message } from "./jsonrpc.ts";
import { checkHost, checkMetaVersion, checkVersionHeader } from "./transport.ts";

const ALLOWED = ["localhost", "127.0.0.1", "::1"];

/** The response a check turns a request away with. */
function rejection(check: () => void): Rejected {
  try {
    check();
  } catch (error) {
    if (error instanceof Rejected) return error;
    throw error;
  }
  throw new Error("the check did not reject");
}

const hostRequest = (host: string) => new Request("http://placeholder.invalid/mcp", { headers: { host } });

test("checkHost accepts an allowed host, with or without a port", () => {
  expect(() => checkHost(hostRequest("localhost"), ALLOWED)).not.toThrow();
  expect(() => checkHost(hostRequest("LOCALHOST:47616"), ALLOWED)).not.toThrow();
  expect(() => checkHost(hostRequest("127.0.0.1:8080"), ALLOWED)).not.toThrow();
});

test("checkHost accepts a bracketed IPv6 host", () => {
  expect(() => checkHost(hostRequest("[::1]"), ALLOWED)).not.toThrow();
  expect(() => checkHost(hostRequest("[::1]:8080"), ALLOWED)).not.toThrow();
});

test("checkHost matches the port of an allowed entry that names one", () => {
  expect(() => checkHost(hostRequest("example.test:8080"), ["example.test:8080"])).not.toThrow();
  expect(rejection(() => checkHost(hostRequest("example.test:9090"), ["example.test:8080"])).response.status).toBe(403);
});

test("checkHost rejects a host that is not allowed with 403", async () => {
  const { response } = rejection(() => checkHost(hostRequest("evil.example"), ALLOWED));
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("Forbidden: Host header is not allowed");
});

test("checkHost rejects an invalid authority with 400", async () => {
  const { response } = rejection(() => checkHost(hostRequest("not a host"), ALLOWED));
  expect(response.status).toBe(400);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("Bad Request: Invalid Host header");
});

test("checkVersionHeader rejects an unknown version with 400", async () => {
  const { response } = rejection(() => checkVersionHeader(new Headers({ "mcp-protocol-version": "1999-01-01" }), false));
  expect(response.status).toBe(400);
  expect(await response.text()).toBe("Bad Request: Unsupported MCP-Protocol-Version: 1999-01-01");
});

test("checkVersionHeader accepts a known version, a missing header, and an unknown version when allowed", () => {
  expect(() => checkVersionHeader(new Headers({ "mcp-protocol-version": "2025-06-18" }), false)).not.toThrow();
  expect(() => checkVersionHeader(new Headers(), false)).not.toThrow();
  expect(() => checkVersionHeader(new Headers({ "mcp-protocol-version": "1999-01-01" }), true)).not.toThrow();
});

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

function listRequest(meta: Record<string, unknown>): Extract<Message, { kind: "request" }> {
  return { kind: "request", id: 7, method: "tools/list", params: { _meta: meta } };
}

test("checkMetaVersion rejects a header that differs from the _meta version with a header mismatch", async () => {
  const headers = new Headers({ "mcp-protocol-version": "2025-11-25" });
  const { response } = rejection(() =>
    checkMetaVersion(headers, listRequest({ [META_VERSION]: "2026-07-28", [META_CAPABILITIES]: {} })),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    jsonrpc: "2.0",
    id: 7,
    error: {
      code: ErrorCode.headerMismatch,
      message: "MCP-Protocol-Version header (2025-11-25) does not match request _meta protocolVersion (2026-07-28)",
    },
  });
});

test("checkMetaVersion accepts a header that matches the _meta version", () => {
  const headers = new Headers({ "mcp-protocol-version": "2026-07-28" });
  expect(() =>
    checkMetaVersion(headers, listRequest({ [META_VERSION]: "2026-07-28", [META_CAPABILITIES]: {} })),
  ).not.toThrow();
});

test("checkMetaVersion requires the header when _meta names a version", async () => {
  const { response } = rejection(() => checkMetaVersion(new Headers(), listRequest({ [META_VERSION]: "2026-07-28" })));
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: { message: string } }).error.message).toBe("request _meta protocolVersion requires MCP-Protocol-Version header");
});
