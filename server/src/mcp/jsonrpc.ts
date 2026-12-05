// The JSON-RPC layer of the MCP endpoint: message types, error codes, response builders,
// and the parsing of a request body into a message.

import { json, text } from "../surface/auth.ts";

export const ErrorCode = {
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  resourceNotFound: -32002,
  headerMismatch: -32020,
  unsupportedProtocolVersion: -32022,
} as const;

export type RequestId = number | string;
export type JsonObject = Record<string, unknown>;
export type ErrorData = { code: number; message: string; data?: unknown };

export type Message =
  | { kind: "request"; id: RequestId; method: string; params: unknown }
  | { kind: "notification"; method: string }
  | { kind: "response" };

export const JSON_TYPE = "application/json";
/** What Bun.serve sends for a string body with no content-type; MCP's plain refusals keep it. */
export const PLAIN = { "content-type": "text/plain;charset=utf-8" } as const;

export const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function errorResponse(status: number, id: RequestId | null, error: ErrorData): Response {
  return json(status, id === null ? { jsonrpc: "2.0", error } : { jsonrpc: "2.0", id, error });
}

export class Rejected {
  constructor(readonly response: Response) {}
}

/** Where JSON text stops being valid, as `serde_json` reports it. */
function jsonSyntaxError(source: string): string | null {
  let i = 0;
  const fail = (message: string, at = i): never => {
    const before = source.slice(0, at);
    const line = before.split("\n").length;
    const column = at - (before.lastIndexOf("\n") + 1) + (at < source.length ? 1 : 0);
    throw new Error(`${message} at line ${line} column ${column}`);
  };
  const space = () => {
    while (i < source.length && " \t\n\r".includes(source[i])) i++;
  };
  const string = () => {
    i++;
    for (;;) {
      if (i >= source.length) fail("EOF while parsing a string");
      const char = source[i];
      if (char === '"') {
        i++;
        return;
      }
      if (char.charCodeAt(0) < 0x20) fail("control character (\\u0000-\\u001F) found while parsing a string");
      if (char === "\\") {
        i++;
        if (i >= source.length) fail("EOF while parsing a string");
        const escape = source[i];
        if (escape === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(source.slice(i + 1, i + 5))) fail("invalid escape");
          i += 4;
        } else if (!'"\\/bfnrt'.includes(escape)) fail("invalid escape");
      }
      i++;
    }
  };
  const value = (): void => {
    space();
    if (i >= source.length) fail("EOF while parsing a value");
    const char = source[i];
    if (char === "{") {
      i++;
      space();
      if (source[i] === "}") {
        i++;
        return;
      }
      for (;;) {
        space();
        if (i >= source.length) fail("EOF while parsing an object");
        if (source[i] !== '"') fail("key must be a string");
        string();
        space();
        if (i >= source.length) fail("EOF while parsing an object");
        if (source[i] !== ":") fail("expected `:`");
        i++;
        value();
        space();
        if (i >= source.length) fail("EOF while parsing an object");
        if (source[i] === "}") {
          i++;
          return;
        }
        if (source[i] !== ",") fail("expected `,` or `}`");
        i++;
        space();
        if (source[i] === "}") fail("trailing comma");
      }
    }
    if (char === "[") {
      i++;
      space();
      if (source[i] === "]") {
        i++;
        return;
      }
      for (;;) {
        value();
        space();
        if (i >= source.length) fail("EOF while parsing a list");
        if (source[i] === "]") {
          i++;
          return;
        }
        if (source[i] !== ",") fail("expected `,` or `]`");
        i++;
        space();
        if (source[i] === "]") fail("trailing comma");
      }
    }
    if (char === '"') return string();
    for (const word of ["true", "false", "null"]) {
      if (char === word[0]) {
        for (let k = 0; k < word.length; k++, i++) {
          if (i >= source.length) fail("EOF while parsing a value");
          if (source[i] !== word[k]) fail("expected ident");
        }
        return;
      }
    }
    const number = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(source.slice(i));
    if (char === "-" || (char >= "0" && char <= "9")) {
      if (number === null || number[0] === "-") fail("invalid number", i + 1);
      i += (number as RegExpExecArray)[0].length;
      return;
    }
    fail("expected value");
  };
  try {
    value();
    space();
    if (i < source.length) fail("trailing characters");
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** The message a body holds, or the `415` that tells why it holds none. */
export function parseMessage(body: string): Message {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    const reason = jsonSyntaxError(body) ?? "expected value at line 1 column 1";
    throw new Rejected(text(415, `fail to deserialize request body ${reason}`, PLAIN));
  }
  const unrecognized = () => new Rejected(text(415, "fail to deserialize request body unrecognized JSON-RPC message", PLAIN));
  if (!isObject(value) || value.jsonrpc !== "2.0") throw unrecognized();
  const id = value.id;
  const validId = typeof id === "string" || (typeof id === "number" && Number.isInteger(id));
  if (typeof value.method === "string") {
    if ("id" in value) {
      if (!validId) throw unrecognized();
      return { kind: "request", id: id as RequestId, method: value.method, params: value.params };
    }
    return { kind: "notification", method: value.method };
  }
  if (validId && ("result" in value || "error" in value)) return { kind: "response" };
  throw unrecognized();
}

/**
 * Whether `params` read as the request `method` names. A request whose params do not is not
 * one the server knows: `rmcp` reads it as a custom request, which no handler answers, and
 * none of the checks for its method apply to it.
 */
export function readsAs(method: string, params: unknown): boolean {
  const absent = params === undefined || params === null;
  if (!absent && !isObject(params)) return false;
  const body = isObject(params) ? params : null;
  switch (method) {
    case "initialize": {
      const client = body?.clientInfo;
      return (
        typeof body?.protocolVersion === "string" &&
        isObject(body.capabilities) &&
        isObject(client) &&
        typeof client.name === "string" &&
        typeof client.version === "string"
      );
    }
    case "server/discover":
      return body !== null;
    case "tools/call":
      return typeof body?.name === "string" && (body.arguments === undefined || body.arguments === null || isObject(body.arguments));
    case "resources/read":
    case "resources/subscribe":
    case "resources/unsubscribe":
      return typeof body?.uri === "string";
    case "subscriptions/listen":
      return isObject(body?.notifications);
    default:
      return true;
  }
}

export const methodNotFound = (method: string): ErrorData => ({ code: ErrorCode.methodNotFound, message: method });

