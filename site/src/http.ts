import type { OkReply, ServiceError } from "../../src/lib/remote-access.ts";

const statusByError = {
  bad_request: 400, unauthorized: 401, forbidden: 403, suspended: 403,
  not_found: 404, conflict: 409, rate_limited: 429, upstream: 502,
} satisfies Record<ServiceError["error"], number>;

export class ApiError extends Error {
  constructor(readonly code: ServiceError["error"], message: string) {
    super(message);
  }

  response(): Response {
    return json({ error: this.code, message: this.message } satisfies ServiceError, statusByError[this.code]);
  }
}

export function json(value: object, status = 200, headers = new Headers()): Response {
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return Response.json(value, { status, headers });
}

export const ok = { ok: true } satisfies OkReply;

const bodyLimit = 4096;

export async function body(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new ApiError("bad_request", "Send a JSON object.");
  }
  if (Number(request.headers.get("Content-Length")) > bodyLimit || !request.body) {
    throw new ApiError("bad_request", "Missing or oversized body.");
  }
  const reader = request.body.getReader();
  const bytes = new Uint8Array(bodyLimit);
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (length + next.value.byteLength > bodyLimit) {
        await reader.cancel();
        throw new ApiError("bad_request", "The body is too large.");
      }
      bytes.set(next.value, length);
      length += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, length)));
    if (isObject(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
  throw new ApiError("bad_request", "Send a valid JSON object.");
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(input: Record<string, unknown>, key: string, max: number): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ApiError("bad_request", `Invalid ${key}.`);
  }
  return value.trim();
}

export function origin(request: Request, expected: string): void {
  if (request.headers.get("Origin") !== expected) {
    throw new ApiError("forbidden", "The request must come from the service origin.");
  }
}

export async function emptyBody(request: Request): Promise<void> {
  if (!request.body) return;
  if (!request.headers.has("Content-Type")) {
    // Workers can expose a zero-length stream even when the client did not send a body.
    const reader = request.body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        if (next.value.byteLength > 0) {
          await reader.cancel();
          throw new ApiError("bad_request", "This action does not take input.");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (Object.keys(await body(request)).length !== 0) {
    throw new ApiError("bad_request", "This action does not take input.");
  }
}

export function bearer(request: Request): string {
  return /^Bearer ([^\s]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
}
