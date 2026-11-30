import { redactSecrets } from "../redact.ts";

export type HttpRequest = {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | FormData | Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
};
export type HttpResponse = { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string };
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

export const HTTP_TIMEOUT_MS = 30_000;

export const fetchHttp: Http = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: req.signal ?? AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  return { status: res.status, headers, body: await res.text() };
};

export class UnsafeMessageError extends Error {}

const FENCE = /^\s*(```+|~~~+)/;
/** A literal backslash-n (or backslash-r-backslash-n) that is not itself escaped. */
const LITERAL_NEWLINE = /(?<!\\)(?:\\r)?\\n/g;
/** An inline code span of one or two backticks on a single line; triple backticks are fences, handled per line. */
const INLINE_CODE = /(`{1,2})(?!`)[^`]*?(?<!`)\1(?!`)/g;

/**
 * `text` with each literal backslash-n typed as two characters (a shell string such as `--text "a\nb"`) turned into a
 * real line break, so it reads as one in the chat. Fenced code blocks and inline code spans keep their text as written.
 */
export const realNewlines = (text: string): string => {
  if (!text.includes("\\n")) return text;
  const prose = (part: string) => part.replace(LITERAL_NEWLINE, "\n");
  const outsideCode = (line: string) => {
    let out = "";
    let last = 0;
    for (const span of line.matchAll(INLINE_CODE)) {
      out += prose(line.slice(last, span.index)) + span[0];
      last = span.index + span[0].length;
    }
    return out + prose(line.slice(last));
  };
  let fence: string | undefined;
  return text.split("\n").map((line) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence.slice(0, 3))) fence = undefined;
      return line;
    }
    if (marker && !line.includes("\\n")) { fence = marker; return line; }
    return outsideCode(line);
  }).join("\n");
};

/**
 * Outbound message text: refused when it carries `$(`, secrets masked, literal backslash-n turned into line breaks.
 * Masking runs before and after the line breaks: a known secret holding a literal backslash-n (a JSON-escaped key)
 * matches only before, a multiline secret typed with literal backslash-n only after.
 */
export const guardText = (text: string): string => {
  if (text.includes("$(")) throw new UnsafeMessageError("message text contains $( ; build messages as data, never through a shell string");
  return redactSecrets(realNewlines(redactSecrets(text)));
};
