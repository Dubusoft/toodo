// The MCP endpoint behind the token guard, as the Rust server's `rmcp` streamable HTTP
// service answers it (`StreamableHttpService` in stateless mode with JSON responses): one
// JSON-RPC message per POST, answered with one JSON response, or a server-sent event stream
// for `subscriptions/listen`. Clients either `initialize` (protocol versions up to
// 2025-11-25) or name the 2026-07-28 protocol in each request's `_meta` with matching
// `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` headers. Status codes, messages, and
// the order of the checks are those of `rmcp` 3.11.

import type * as B from "../../../src/lib/api.ts";
import { CommandError, commandError, panicked } from "../commands/errors.ts";
import type { Notifier } from "../commands/events.ts";
import { json, text } from "../surface/auth.ts";
import { VERSION } from "../surface/version.ts";
import type { Grant } from "../storage/oauth.ts";
import type { Storage } from "../storage/storage.ts";
import { canWrite, type Scopes } from "../domain/scopes.ts";
import { ArgumentError, numbersFromStrings } from "./args.ts";
import { CHAT_INSTRUCTIONS, INSTRUCTIONS } from "./instructions.ts";
import { rustJson } from "../commands/review.ts";
import { sortedKeys } from "./json.ts";
import * as resources from "./resources.ts";
import TOOL_LIST from "./tools.json" with { type: "json" };
import { TOOLS, Text } from "./tools/index.ts";
import {
  ErrorCode,
  type ErrorData,
  JSON_TYPE,
  type JsonObject,
  type Message,
  PLAIN,
  type RequestId,
  Rejected,
  errorResponse,
  isObject,
  methodNotFound,
  parseMessage,
  readsAs,
} from "./jsonrpc.ts";
import {
  DEFAULT_VERSION,
  EVENT_STREAM,
  KNOWN_VERSIONS,
  LATEST_WITH_INITIALIZE,
  NO_INITIALIZE,
  acceptedTypes,
  checkHost,
  checkMetaVersion,
  checkStandardHeaders,
  checkVersionHeader,
  metaOf,
  metaVersion,
  missingMetaKeys,
} from "./transport.ts";

/** What the endpoint serves from, and where it announces what the tools change. */
export interface Backend extends Notifier {
  /** The writer connection. */
  readonly storage: Storage;
  /** The read-only connection. */
  readonly reader: Storage;
  /** How agents reach the server; its `instance` tells this server apart from others. */
  readonly mcp: B.McpServerInfo;
  /** The public origin of public mode, where chat apps connect over OAuth. */
  readonly publicUrl?: string | null;
  /** Calls `listener` on every change announced to clients, until the returned function is
   * called. */
  onChange(listener: () => void): () => void;
}

/** How a request reached `/mcp`: with the MCP token, or as a chat app over OAuth. */
export type Access = { readonly kind: "static" } | { readonly kind: "oauth"; readonly grant: Grant };

const READ_TOOLS = new Set([
  "read_toodo_skill",
  "list_workspaces",
  "list_tasks",
  "search_tasks",
  "get_task",
  "get_task_context",
  "get_task_document",
  "review_report",
  "get_review_summary",
]);
const WRITE_TOOLS = new Set([
  "create_workspace",
  "create_task",
  "create_plan",
  "update_task",
  "move_task",
  "add_dependency",
  "remove_dependency",
  "add_related",
  "remove_related",
  "add_criterion",
  "remove_criterion",
  "check_criterion",
  "add_progress_note",
  "put_task_document",
  "report_blocker",
  "close_note",
  "pause_task",
  "wait_task",
  "save_review_summary",
]);

/** Why a chat app whose grant has `scopes` may not call tool `name`, or `null` when it may.
 * The tools that start, finish, or delete work stay with local agents. */
function oauthRefusal(name: string, scopes: Scopes): string | null {
  if (READ_TOOLS.has(name)) return null;
  if (!WRITE_TOOLS.has(name)) {
    return `${name} is local-only; use the Toodo app or a local agent with the MCP token.`;
  }
  return canWrite(scopes) ? null : `${name} requires toodo.write; reconnect from the app and approve that scope.`;
}

const META_SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** How big a request body may be. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** How often a listen stream sends a comment to keep the connection open. */
const KEEP_ALIVE_MS = 15_000;

/** How a request is answered: its JSON-RPC result or error, or the messages of a stream. */
type Answer =
  | { result: unknown }
  | { error: ErrorData }
  | { stream: (send: (message: unknown) => Promise<boolean>, signal: AbortSignal) => Promise<void> };

/** A tool reply: its value as compact JSON, or its text as it is. */
function toolSuccess(value: unknown): JsonObject {
  const body = value instanceof Text ? value.text : rustJson(value);
  return { content: [{ type: "text", text: body }], isError: false };
}

/** A failed tool call: the kind and message as text for the agent to read, and the error
 * with its code (the codes of the RPC endpoint) as structured content `{"error": ...}`. */
function toolError(error: CommandError): JsonObject {
  const kind = error.kind.charAt(0).toUpperCase() + error.kind.slice(1);
  return {
    content: [{ type: "text", text: `${kind}: ${error.message}` }],
    structuredContent: { error: { code: error.code, kind: error.kind, message: error.message } },
    isError: true,
  };
}

const TOOL_SCHEMAS = new Map(
  (TOOL_LIST as Array<{ name: string; inputSchema: JsonObject }>).map((entry) => [entry.name, entry.inputSchema]),
);

/** A failure of a tool's own logic as the tool error it reports; a bug that is no command
 * error reports as a panicked command, as the Rust server reports a panic. */
function failure(error: unknown): CommandError {
  try {
    return commandError(error);
  } catch {
    return panicked(error);
  }
}

/** The MCP endpoint: answers one request to `/mcp`, which the guard let through. */
export class McpService {
  readonly #backend: Backend;
  /** The `Host` values answered now: public mode can start while the server runs. */
  readonly #allowedHosts: () => readonly string[];

  constructor(backend: Backend, allowedHosts: () => readonly string[] = () => ["localhost", "127.0.0.1", "::1"]) {
    this.#backend = backend;
    this.#allowedHosts = allowedHosts;
  }

  async handle(request: Request, access: Access): Promise<Response> {
    try {
      checkHost(request, this.#allowedHosts());
      if (request.method !== "POST") {
        return text(405, "Method Not Allowed", { ...PLAIN, allow: "POST" });
      }
      return await this.#post(request, access);
    } catch (error) {
      if (error instanceof Rejected) return error.response;
      throw error;
    }
  }

  async #post(request: Request, access: Access): Promise<Response> {
    const types = acceptedTypes(request.headers).map((type) => type.toLowerCase());
    if (!types.includes(JSON_TYPE) || !types.includes(EVENT_STREAM)) {
      return text(406, "Not Acceptable: Client must accept both application/json and text/event-stream", PLAIN);
    }
    const contentType = request.headers.get("content-type");
    if (contentType === null || contentType.split(";")[0].trim().toLowerCase() !== JSON_TYPE) {
      return text(415, "Unsupported Media Type: Content-Type must be application/json", PLAIN);
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > MAX_BODY_BYTES) {
      return text(413, `Payload Too Large: request body exceeds ${MAX_BODY_BYTES} bytes`, PLAIN);
    }
    const message = parseMessage(new TextDecoder().decode(bytes));
    const { headers } = request;
    const perRequest = message.kind === "request" && metaVersion(metaOf(message.params)) !== null;
    const typed = message.kind === "request" && readsAs(message.method, message.params);
    if (message.kind === "request" && message.method === "initialize" && typed) {
      const header = headers.get("mcp-protocol-version");
      const body = isObject(message.params) ? message.params.protocolVersion : undefined;
      if (header !== null && typeof body === "string" && header !== body) {
        return errorResponse(400, message.id, {
          code: ErrorCode.invalidRequest,
          message: `Invalid Request: MCP-Protocol-Version header (${header}) does not match initialize params.protocolVersion (${body})`,
        });
      }
    } else {
      checkVersionHeader(headers, perRequest);
    }
    checkStandardHeaders(headers, message);
    if (message.kind === "request") checkMetaVersion(headers, message);
    if (message.kind === "notification") return new Response(null, { status: 202 });
    if (message.kind === "response") {
      return errorResponse(400, null, {
        code: ErrorCode.invalidRequest,
        message: "stateless server does not accept JSON-RPC responses",
      });
    }
    const negotiated = perRequest || (message.method === "server/discover" && typed);
    const answer = await this.#answer(message, headers, request.signal, access);
    if ("stream" in answer) return this.#stream(message.id, answer.stream, request.signal);
    if ("result" in answer) return json(200, { jsonrpc: "2.0", id: message.id, result: answer.result });
    let status = 200;
    if (negotiated) {
      const malformed = missingMetaKeys(metaOf(message.params)).length > 0;
      const code = answer.error.code;
      if (code === ErrorCode.unsupportedProtocolVersion || code === ErrorCode.headerMismatch || code === -32021) status = 400;
      else if (code === ErrorCode.invalidParams && malformed) status = 400;
      else if (code === ErrorCode.methodNotFound) status = 404;
    }
    return errorResponse(status, message.id, answer.error);
  }

  /** Answers a request as the Rust server's handler does. Chat apps connected over OAuth get
   * their own instructions and only the tools their grant allows. Every grant may read
   * (its scopes are never empty), so the resources need no check. */
  async #answer(
    message: Extract<Message, { kind: "request" }>,
    headers: Headers,
    signal: AbortSignal,
    access: Access,
  ): Promise<Answer> {
    const { method, params } = message;
    if (!readsAs(method, params)) return { error: methodNotFound(method) };
    const body = isObject(params) ? params : {};
    const initialize = method === "initialize";
    const header = headers.get("mcp-protocol-version");
    const meta = metaOf(params);
    const requested = metaVersion(meta);
    const version = initialize ? (body.protocolVersion as string) : header ?? DEFAULT_VERSION;
    if (!initialize && requested !== null && !KNOWN_VERSIONS.includes(requested)) {
      return {
        error: {
          code: ErrorCode.unsupportedProtocolVersion,
          message: "Unsupported protocol version",
          data: { requested, supported: KNOWN_VERSIONS },
        },
      };
    }
    const requiresMeta = !initialize && (method === "server/discover" || (requested !== null && requested >= NO_INITIALIZE));
    if (requiresMeta) {
      const missing = missingMetaKeys(meta);
      if (missing.length > 0) {
        return {
          error: {
            code: ErrorCode.invalidParams,
            message: `request _meta is missing or has malformed required fields: ${missing.join(", ")}`,
          },
        };
      }
    }
    const legacy = !requiresMeta && version < NO_INITIALIZE;
    /** A list, read, or call result as the 2026-07-28 protocol shapes it. */
    const shaped = (fields: JsonObject, cached: boolean): JsonObject =>
      legacy ? fields : { resultType: "complete", ...(cached ? { ttlMs: 0, cacheScope: "private" } : {}), ...fields };
    switch (method) {
        case "initialize": {
          const agreed = KNOWN_VERSIONS.includes(version) && version < NO_INITIALIZE ? version : LATEST_WITH_INITIALIZE;
          return {
            result: {
              protocolVersion: agreed,
              capabilities: { resources: {}, tools: {} },
              serverInfo: this.#serverInfo(),
              instructions: access.kind === "oauth" ? CHAT_INSTRUCTIONS : INSTRUCTIONS,
            },
          };
        }
        case "server/discover":
          return {
            result: {
              resultType: "complete",
              supportedVersions: KNOWN_VERSIONS,
              capabilities: { resources: { subscribe: true, listChanged: true }, tools: {} },
              instructions: access.kind === "oauth" ? CHAT_INSTRUCTIONS : INSTRUCTIONS,
              ttlMs: 0,
              cacheScope: "private",
              _meta: { [META_SERVER_INFO]: this.#serverInfo() },
            },
          };
        case "ping":
          return legacy ? { result: {} } : { error: methodNotFound(method) };
        case "tools/list": {
          const tools =
            access.kind === "oauth"
              ? TOOL_LIST.filter((tool) => oauthRefusal(tool.name, access.grant.scopes) === null)
              : TOOL_LIST;
          return { result: shaped({ tools }, true) };
        }
        case "resources/list":
          return { result: shaped({ resources: resources.list(this.#backend.reader) }, true) };
        case "resources/templates/list":
          return { result: shaped({ resourceTemplates: resources.templates() }, true) };
        case "resources/read": {
          const uri = body.uri as string;
          const notFound: ErrorData = {
            code: legacy ? ErrorCode.resourceNotFound : ErrorCode.invalidParams,
            message: resources.unknown(uri),
          };
          const id = resources.parseUri(uri);
          if (id === null) return { error: notFound };
          let content: string;
          try {
            content = resources.read(this.#backend.reader, id);
          } catch (error) {
            const reported = failure(error);
            if (reported.code === "taskNotFound") return { error: notFound };
            return { error: { code: ErrorCode.internal, message: reported.message } };
          }
          return { result: shaped({ contents: [{ uri, mimeType: JSON_TYPE, text: content }] }, true) };
        }
        case "tools/call": {
          const name = body.name as string;
          if (access.kind === "oauth") {
            const refused = oauthRefusal(name, access.grant.scopes);
            if (refused !== null) return { result: shaped(toolError(new CommandError("notPermitted", refused)), false) };
            if (name === "read_toodo_skill") return { result: shaped(toolSuccess(new Text(CHAT_INSTRUCTIONS)), false) };
          }
          const args = body.arguments;
          const called = await this.#call(body.name as string, isObject(args) ? args : null);
          if (called === null) return { error: { code: ErrorCode.invalidParams, message: "tool not found" } };
          return { result: shaped(called, false) };
        }
        case "subscriptions/listen":
          if (legacy) return { error: methodNotFound(method) };
          return { stream: this.#listen(message.id, body.notifications as JsonObject, signal) };
        default:
          return { error: methodNotFound(method) };
    }
  }

  #serverInfo(): JsonObject {
    return { name: "toodo", title: `Toodo (server instance ${this.#backend.mcp.instance})`, version: VERSION };
  }

  /** Calls tool `name` with `args`; digit strings where its schema takes integers become
   * numbers first, as agents often send IDs as strings. `null` when there is no such tool. */
  async #call(name: string, args: JsonObject | null): Promise<JsonObject | null> {
    const tool = TOOLS[name];
    const schema = TOOL_SCHEMAS.get(name);
    if (tool === undefined || schema === undefined) return null;
    let converted: JsonObject = args ?? {};
    if (args !== null) {
      try {
        converted = numbersFromStrings(schema, args);
      } catch (error) {
        if (error instanceof ArgumentError) return toolError(new CommandError("invalidArguments", error.message));
        throw error;
      }
    }
    const backend = this.#backend;
    try {
      return toolSuccess(await tool({ storage: backend.storage, reader: backend.reader, notifier: backend }, converted));
    } catch (error) {
      if (error instanceof ArgumentError) {
        return { content: [{ type: "text", text: `failed to deserialize parameters: ${error.message}` }], isError: true };
      }
      return toolError(failure(error));
    }
  }

  /** The stream of a `subscriptions/listen` request: the acknowledgment of what the server
   * accepted, then a notification whenever a watched task or the list of open tasks changes,
   * read again on every announced change and every `POLL_MS`, until the client closes it. */
  #listen(id: RequestId, requested: JsonObject, signal: AbortSignal): Extract<Answer, { stream: unknown }>["stream"] {
    const uris = Array.isArray(requested.resourceSubscriptions)
      ? requested.resourceSubscriptions.filter((uri): uri is string => typeof uri === "string" && resources.parseUri(uri) !== null)
      : [];
    const accepted: resources.SubscriptionFilter = {};
    if (requested.resourcesListChanged === true) accepted.resourcesListChanged = true;
    if (uris.length > 0) accepted.resourceSubscriptions = uris;
    const meta = { [META_SUBSCRIPTION_ID]: id };
    const notification = (method: string, params: JsonObject) => ({ jsonrpc: "2.0", method, params: sortedKeys({ _meta: meta, ...params }) });
    return async (send) => {
      let changed: () => void = () => {};
      const unsubscribe = this.#backend.onChange(() => changed());
      try {
        const watch = new resources.Watch(this.#backend.reader, accepted);
        if (!(await send(notification("notifications/subscriptions/acknowledged", { notifications: accepted })))) return;
        while (!signal.aborted) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, resources.POLL_MS);
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", done);
              resolve();
            };
            changed = done;
            signal.addEventListener("abort", done);
          });
          if (signal.aborted) return;
          const { updated, listChanged } = watch.next(this.#backend.reader);
          for (const uri of updated) {
            if (!(await send(notification("notifications/resources/updated", { uri })))) return;
          }
          if (listChanged && !(await send(notification("notifications/resources/list_changed", {})))) return;
        }
      } finally {
        unsubscribe();
      }
    };
  }

  /** A server-sent event stream of the messages `produce` sends, with a keep-alive comment
   * every `KEEP_ALIVE_MS`. */
  #stream(
    id: RequestId,
    produce: (send: (message: unknown) => Promise<boolean>, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Response {
    const encoder = new TextEncoder();
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let open = true;
        const close = () => {
          if (!open) return;
          open = false;
          clearInterval(keepAlive);
          try {
            controller.close();
          } catch {
            // The client already closed the stream.
          }
        };
        const write = (chunk: string) => {
          if (!open) return false;
          try {
            controller.enqueue(encoder.encode(chunk));
            return true;
          } catch {
            open = false;
            return false;
          }
        };
        keepAlive = setInterval(() => write(":\n\n"), KEEP_ALIVE_MS);
        signal.addEventListener("abort", close);
        produce(async (message) => write(`data: ${JSON.stringify(message)}\n\n`), signal)
          .catch((error: unknown) => {
            write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: ErrorCode.internal, message: failure(error).message } })}\n\n`);
          })
          .finally(close);
      },
      cancel: () => clearInterval(keepAlive),
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": EVENT_STREAM, "cache-control": "no-cache", "x-accel-buffering": "no" },
    });
  }
}

