// The HTTP transport checks of the MCP endpoint: the `Accept` and `Host` headers, and the
// protocol version and standard headers a request carries against its body.

import { text } from "../surface/auth.ts";
import {
  ErrorCode,
  type JsonObject,
  type Message,
  PLAIN,
  type RequestId,
  Rejected,
  errorResponse,
  isObject,
  readsAs,
} from "./jsonrpc.ts";

/** The protocol versions this server knows, oldest first. */
export const KNOWN_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"];
/** The first version that replaced `initialize` with per-request `_meta` and requires the
 * standard headers. */
export const NO_INITIALIZE = "2026-07-28";
/** The newest version an `initialize` handshake agrees to. */
export const LATEST_WITH_INITIALIZE = "2025-11-25";
/** The version of a request that names none. */
export const DEFAULT_VERSION = "2025-03-26";

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const EVENT_STREAM = "text/event-stream";

/** The media types `Accept` lists, without those whose weight is zero. */
export function acceptedTypes(headers: Headers): string[] {
  const value = headers.get("accept");
  if (value === null) return [];
  const split = (input: string, delimiter: string) => {
    const parts: string[] = [];
    let quoted = false;
    let escaped = false;
    let start = 0;
    for (let i = 0; i < input.length; i++) {
      const char = input[i];
      if (escaped) escaped = false;
      else if (quoted && char === "\\") escaped = true;
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === delimiter) {
        parts.push(input.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(input.slice(start));
    return parts;
  };
  const acceptable = (quality: string) => {
    const [whole, fraction = ""] = quality.split(/\.(.*)/s);
    if (fraction.length > 3 || !/^[0-9]*$/.test(fraction)) return true;
    return whole !== "0" || /[1-9]/.test(fraction);
  };
  return split(value, ",").flatMap((entry) => {
    const [essence, ...parameters] = split(entry, ";");
    const keep = parameters.every((parameter) => {
      const equals = parameter.indexOf("=");
      if (equals < 0) return true;
      return parameter.slice(0, equals).trim().toLowerCase() !== "q" || acceptable(parameter.slice(equals + 1).trim());
    });
    return keep ? [essence.trim()] : [];
  });
}

/** Host and port of an authority such as `127.0.0.1:47616` or `[::1]:8080`, lowercased and
 * without brackets; `null` when it is not an authority. */
function authority(value: string): { host: string; port: number | null } | null {
  const match = /^(\[[0-9A-Fa-f:.]+\]|[^\s:/?#[\]@]*)(?::([0-9]*))?$/.exec(value);
  if (match === null || match[1] === "") return null;
  const port = match[2] === undefined || match[2] === "" ? null : Number(match[2]);
  if (port !== null && port > 65535) return null;
  return { host: match[1].replace(/^\[|\]$/g, "").toLowerCase(), port };
}

/** Turns away a request whose `Host` this server does not answer to, against DNS rebinding. */
export function checkHost(request: Request, allowedHosts: readonly string[]): void {
  const header = request.headers.get("host") ?? new URL(request.url).host;
  const host = authority(header);
  if (host === null) {
    throw new Rejected(text(400, "Bad Request: Invalid Host header"));
  }
  const allowed = allowedHosts.some((entry) => {
    const parsed = authority(entry.trim()) ?? { host: entry.trim().toLowerCase(), port: null };
    return parsed.host === host.host && (parsed.port === null || parsed.port === host.port);
  });
  if (!allowed) throw new Rejected(text(403, "Forbidden: Host header is not allowed", PLAIN));
}

/** The `_meta` of a request's params. */
export function metaOf(params: unknown): JsonObject {
  return isObject(params) && isObject(params._meta) ? params._meta : {};
}

export function metaVersion(meta: JsonObject): string | null {
  const version = meta[META_PROTOCOL_VERSION];
  return typeof version === "string" ? version : null;
}

/** The `_meta` keys the 2026-07-28 lifecycle requires that `meta` lacks. */
export function missingMetaKeys(meta: JsonObject): string[] {
  const missing: string[] = [];
  if (metaVersion(meta) === null) missing.push(META_PROTOCOL_VERSION);
  if (!isObject(meta[META_CLIENT_CAPABILITIES])) missing.push(META_CLIENT_CAPABILITIES);
  return missing;
}

/** The `Mcp-Name` value a request must carry, if its method has one. */
function nameOf(method: string, params: unknown): string | null {
  if (!isObject(params)) return null;
  const key = ["tools/call", "prompts/get"].includes(method)
    ? "name"
    : ["resources/read", "resources/subscribe", "resources/unsubscribe"].includes(method)
      ? "uri"
      : ["tasks/get", "tasks/update", "tasks/cancel"].includes(method)
        ? "taskId"
        : null;
  const value = key === null ? undefined : params[key];
  return typeof value === "string" ? value : null;
}

/** A header value with the `=?base64?...?=` wrapping undone; `null` when it wraps invalid
 * Base64. */
function decodeHeader(value: string): string | null {
  const match = /^=\?base64\?(.*)\?=$/s.exec(value);
  if (match === null) return value;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(match[1]) || match[1].length % 4 !== 0) return null;
  const decoded = new TextDecoder("utf-8", { fatal: true });
  try {
    return decoded.decode(Buffer.from(match[1], "base64"));
  } catch {
    return null;
  }
}

/** The protocol version header, which must name a known version unless the request names
 * its own version in `_meta`. */
export function checkVersionHeader(headers: Headers, allowUnknown: boolean): void {
  const version = headers.get("mcp-protocol-version");
  if (version !== null && !allowUnknown && !KNOWN_VERSIONS.includes(version)) {
    throw new Rejected(text(400, `Bad Request: Unsupported MCP-Protocol-Version: ${version}`, PLAIN));
  }
}

const headerMismatch = (id: RequestId | null, message: string) =>
  new Rejected(errorResponse(400, id, { code: ErrorCode.headerMismatch, message }));

/** The SEP-2243 headers, which requests of the 2026-07-28 protocol carry and which must match
 * the body. */
export function checkStandardHeaders(headers: Headers, message: Message): void {
  const version = headers.get("mcp-protocol-version");
  if (version === null || version < NO_INITIALIZE || message.kind === "response") return;
  const id = message.kind === "request" ? message.id : null;
  const method = headers.get("mcp-method");
  if (message.kind === "request" && message.method === "initialize" && readsAs("initialize", message.params)) {
    if (method !== null && method !== "initialize") {
      throw headerMismatch(id, `Mcp-Method header \`${method}\` does not match body method \`initialize\``);
    }
    return;
  }
  if (method === null) throw headerMismatch(id, "missing required Mcp-Method header");
  if (method !== message.method) {
    throw headerMismatch(id, `Mcp-Method header \`${method}\` does not match body method \`${message.method}\``);
  }
  const expected = message.kind === "request" ? nameOf(message.method, message.params) : null;
  if (expected === null) return;
  const raw = headers.get("mcp-name");
  if (raw === null) throw headerMismatch(id, `missing required Mcp-Name header for \`${message.method}\``);
  const decoded = decodeHeader(raw);
  if (decoded === null) throw headerMismatch(id, "Mcp-Name header is not valid Base64");
  if (decoded !== expected) {
    throw headerMismatch(id, `Mcp-Name header \`${decoded}\` does not match body value \`${expected}\``);
  }
}

/** The `_meta` of a request against its version header: a version in `_meta` needs the same
 * one in the header, and a 2026-07-28 header or `server/discover` needs the `_meta` keys. */
export function checkMetaVersion(headers: Headers, message: Extract<Message, { kind: "request" }>): void {
  if (message.method === "initialize" && readsAs("initialize", message.params)) return;
  const meta = metaOf(message.params);
  const header = headers.get("mcp-protocol-version");
  const version = metaVersion(meta);
  if (version === null) {
    const discover = message.method === "server/discover" && readsAs(message.method, message.params);
    if (discover || (header !== null && header >= NO_INITIALIZE)) {
      throw new Rejected(
        errorResponse(400, message.id, {
          code: ErrorCode.invalidParams,
          message: `Invalid params: request _meta is missing or has malformed required fields: ${missingMetaKeys(meta).join(", ")}`,
        }),
      );
    }
    return;
  }
  if (header === null) throw headerMismatch(message.id, "request _meta protocolVersion requires MCP-Protocol-Version header");
  if (header !== version) {
    throw headerMismatch(message.id, `MCP-Protocol-Version header (${header}) does not match request _meta protocolVersion (${version})`);
  }
}

